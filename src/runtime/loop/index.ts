/**
 * Agent 主循环（agent-loop.md §2 / development-guide.md §4）。
 *
 * 系统只有一个主循环（ADR-1）。再开第二个循环会绕过暂停、取消、预算开关。
 *
 * 循环是异步生成器（agent-loop.md §2.2）：消费端没处理完，生产端就不继续产生
 * 事件；分支用普通的 `continue` / `break` 表达；中断靠贯穿全程的
 * AbortController，abort 后在检查点退出。
 *
 * 几条约定：
 * 1. tool_use 与 tool_result 必须配对，格式按后端分别维护；
 * 2. 工具错误转成 `is_error` 的结果回喂，不抛异常，循环不断；
 * 3. 需要审批时存下请求就退出，批准后由调度器从同一检查点恢复；
 * 4. 每轮结束落检查点，任何一轮都可恢复。
 */

import type {
  CommandRequestInput,
  CommandResult,
  Decision,
  PermissionMode,
  TaskEvent,
  CommandOutputChunk,
  ExecutionPlan,
  TaskEnvironmentPayload,
  TaskMode,
  TransientUiEvent,
  ValidationReport,
} from '../../shared/contracts'
import {
  DecisionSchema,
  ToolUseDecisionSchema,
  isTerminalStatus,
  type TaskStatus,
} from '../../shared/contracts'
import { AppError, toAppError } from '../../shared/errors'
import { newCallId } from '../../shared/ids'
import { parameterHash } from '../../shared/hash'
import type { ModelMessage } from '../../model/types'
import { messageToText } from '../../model/types'
import { clipByTokens, createTokenCalibrator } from '../../shared/tokens'
import { resolveContextWindowTokens } from '../../model/catalog'
import type { ModelGateway } from '../../model/gateway'
import type { Store } from '../../store/types'
import type { SandboxIsolationFacts } from '../../sandbox/types'
import { transitionWithRetry } from '../task-write'
import type { ToolExecutor } from '../../tools/executor'
import type { ToolRegistry } from '../../tools/registry'
import type { PolicyEngine } from '../../policy/engine'
import type { PathGuard } from '../../policy/pathguard'
import type { EditEngine } from '../../patch/edit'
import type { Settings } from '../../config/settings'
import type { Logger, Metrics } from '../../observability/logger'
import { assertWithinBudget, budgetPressure } from '../budget'
import { ProgressGuard } from '../progress'
import type { ValidationCheck } from '../../validation/runner'
import { EventSink, nextEventSeq, type EventReserveInput } from './events'
import { MAX_TRUNCATION_RECOVERIES, OUTPUT_TRUNCATED_CONTINUE } from './stream'
import { closeDanglingToolUses, seedMessages } from './messages'
import { assertSafeTransition, saveCheckpoint } from './plumbing'
import type { LoopRuntime, LoopState, StageResult } from './state'
import { assembleTurn } from './context'
import { callModel } from './model-call'
import { validateAndDeliver } from './verify'
import { runToolBatch, type PreparedCall } from './tools'

export interface LoopDeps {
  store: Store
  registry: ToolRegistry
  executor: ToolExecutor
  gateway: ModelGateway
  policy: PolicyEngine
  pathGuard: PathGuard
  editEngine: EditEngine
  settings: Settings
  logger: Logger
  metrics: Metrics
  /**
   * 本次任务生效的隔离事实（镜像 / 挂载 / 网络 / 容器用户 / 限额）。
   *
   * 由 runtime 在装配 deps 时取一次，交付报告据此写明命令实际跑在哪。
   * 取不到就是 `undefined`，报告里写"未报告"。
   */
  sandboxFacts?: SandboxIsolationFacts
  /** 命令运行器（沙箱注入）。第二个参数用于把长命令的增量输出透传出去。 */
  runCommand: (
    req: CommandRequestInput,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ) => Promise<CommandResult>
  /**
   * 计划模式是否处于激活状态。激活期间装配工具按 `taskMode: "plan"` 过滤，
   * 写工具与命令工具不会出现在下发的 schema 里，策略判定也按 plan 档再兜一层。
   */
  isPlanModeActive?: () => boolean
  /**
   * 本任务已被 `tool_search` 激活的延迟工具。每轮装配都要读，
   * 否则模型只知道工具名，拿不到完整 schema。
   */
  activatedDeferred?: () => ReadonlySet<string>
  now?: () => Date
}

export interface LoopOptions {
  taskId: string
  mode: TaskMode
  permissionMode: PermissionMode
  systemPrompt: string
  /**
   * 动态上下文（每轮重新生成）。第二个参数是当前生效的计划，
   * 计划提交后每一轮的上下文都要带上未完成步骤。
   */
  dynamicContext: (round: number, plan?: ExecutionPlan) => string
  signal?: AbortSignal
  /** 验收条件，用于交付报告的 acceptance 映射。 */
  acceptanceCriteria?: ReadonlyArray<{ id: string; description: string }>
  /** 交付前的验证命令（省略则跳过验证，并在报告里明确标注）。 */
  validationChecks?: readonly ValidationCheck[]
  /** 是否开启压缩。 */
  compactionEnabled?: boolean
  /** 仅内存的临时 UI 事件出口：不落库，用于逐块显示流式正文。 */
  onTransientEvent?: (event: TransientUiEvent) => void
  /**
   * 仓库规则（AGENTS.md / CLAUDE.md 等）的合并文本。由循环拼进种子消息，
   * 调用方不要先写进 store，否则 `isFreshTask`（`messages.length === 0`）
   * 变成 false，用户请求不会被 seed。
   */
  projectRules?: string
  /** User-managed project knowledge, explicitly labeled as potentially stale. */
  projectMemory?: string
  /**
   * 每轮请求前按本任务已读取文件刷新就近规则。
   * 只注入新增或发生变化的规则，避免重复堆叠初始规则与历史快照。
   */
  dynamicProjectRules?: () => Promise<string>
  /**
   * 仓库地图（`<repo-map>` 块）。任务启动时构建一次，是快照：中途改动的文件
   * 不会出现，否则每轮都会改变动态块、击穿前缀缓存。看正文走 `repo.read_file`。
   */
  repoMap?: string
  /**
   * 本段 run 的运行指纹（`task.environment` 的载荷，由 `turn.ts` 装配后传入）。
   * 提供时与 `task.started` 同事务落库；直接构造 LoopOptions 的调用方可以省略。
   */
  environment?: TaskEnvironmentPayload
}

export interface LoopOutcome {
  status: TaskStatus
  /** 终止原因枚举（data-and-events.md §1.2 第 3 条：终止原因是枚举，不是布尔）。 */
  subtype:
    | 'success'
    | 'error_max_turns'
    | 'error_during_execution'
    | 'error_max_budget_usd'
    | 'error_no_progress'
    | 'approval_required'
    | 'cancelled'
  summary?: string
  turns: number
  /** 本轮被拒清单（data-and-events.md §1.3 ③）。 */
  permissionDenials: Array<{ toolName: string; reason: string }>
  validation?: ValidationReport
  changedFiles: string[]
}

/**
 * 压缩摘要器的系统提示词。只保留接着干活所需的最小事实：目标与约束、已做的
 * 决定、碰过的文件、失败位置、下一步。
 */
const COMPACTION_SUMMARY_PROMPT = [
  "You compress an AI coding agent's earlier conversation turns into a continuation note.",
  'The agent will keep working from this note alone, so keep only what it needs:',
  '- the objective and hard constraints (do not restate the full user request);',
  '- decisions made and why, including approaches that were rejected;',
  '- files read or edited (write paths as they appear in the conversation) and what changed;',
  '- failures: error codes, failing commands, and where the full output was persisted;',
  '- immediate next steps and open questions.',
  'Drop chit-chat, tool-call mechanics, and repeated content. Never invent facts.',
  'Write in the language of the conversation, at most ~300 words.',
].join('\n')

/**
 * 推进一次任务，逐条产出事件。调用方不消费生成器就不会继续跑，这是背压的来源。
 */
export async function* runTask(
  deps: LoopDeps,
  options: LoopOptions,
): AsyncGenerator<TaskEvent, LoopOutcome, void> {
  const now = deps.now ?? (() => new Date())
  const state = await deps.store.getTask(options.taskId)
  if (!state) throw new AppError('INVALID_INPUT', `Task not found: ${options.taskId}`)

  const events = await deps.store.readAllEvents(options.taskId)
  const sink = new EventSink(deps.store, options.taskId, nextEventSeq(events))

  const contextWindowTokens = resolveContextWindowTokens(
    deps.settings.limits.contextWindowTokens,
    deps.settings.model,
  )

  const isFreshTask = state.messages.length === 0
  // 已改动文件集合从上一个检查点继承，否则 `--resume` 后交付报告的
  // changedFiles 会丢掉审批前的改动。
  const resumedCheckpoint = await deps.store.latestCheckpoint(options.taskId)
  const messages: ModelMessage[] = isFreshTask
    ? await seedMessages(deps, options, state.userRequest)
    : [...state.messages]

  // 一轮循环里会被改写的状态，字段注释见 `state.ts`。
  const s: LoopState = {
    usage: { ...state.usage, startedAt: state.usage.startedAt || now().getTime() },
    messages,
    persisted: isFreshTask ? 0 : messages.length,
    changedFiles: new Set<string>(resumedCheckpoint?.changedFiles ?? []),
    /** 已发过 file.changed 的文件，避免恢复后重复播报。 */
    emittedChangedFiles: new Set<string>(resumedCheckpoint?.changedFiles ?? []),
    permissionDenials: [],
    // 轮次从库里已用的轮次接着数，否则每次 `--resume` 都能绕过 `maxRounds`。
    turns: state.usage.rounds,
    truncationRecoveries: 0,
    streamRecoveries: 0,
    // 计划从检查点继承：计划可能在审批前提交，不继承则续跑的上下文没有 pending-steps。
    activePlan: resumedCheckpoint?.plan,
    lastFailure: undefined,
    currentStatus: 'executing',
    progressGuard: new ProgressGuard({ maxNoProgressRounds: state.budget.maxNoProgressRounds }),
    repositoryCheckRuns: new Map(),
    isFreshTask,
    tokenCalibrator: createTokenCalibrator(),
  }
  const usage = s.usage
  const changedFiles = s.changedFiles
  const permissionDenials = s.permissionDenials

  // 修补"只有 tool_use、没有 tool_result"的历史。进程在 assistant 已落库、结果
  // 未落库之间被杀会留下这种历史，而后端要求 tool_use 必须配对，不修恢复后首个
  // 请求就 400。补的是失败结果，模型自己决定重试还是换路。修补会改动已落库的
  // 消息，所以下面用 `replaceMessages` 整体回写，不走增量 append。
  const repairedDangling = !isFreshTask && closeDanglingToolUses(messages)
  if (repairedDangling) {
    deps.logger.warn('loop.dangling_tool_use_repaired', { taskId: options.taskId })
  }

  // 消息落库水位线，只 append 新增的消息。新任务初始值必须是 0（种子消息还没
  // 进库），恢复时才是 messages.length；否则首轮 flush 会被判空跳过，用户请求
  // 只存在于内存里，`--resume` 后丢失。
  const flushMessages = async (): Promise<void> => {
    if (s.messages.length <= s.persisted) return
    const pending = s.messages.slice(s.persisted)
    await deps.store.appendMessages(options.taskId, pending)
    s.persisted = s.messages.length
  }
  if (repairedDangling) {
    // 修补动的是已落库的那条消息，append 补不上，必须整体回写
    await deps.store.replaceMessages(options.taskId, messages)
  }
  // 恢复场景下 store 里已有历史；全新任务要把种子消息也补写进去
  await flushMessages()

  const finish = async (
    status: TaskStatus,
    subtype: LoopOutcome['subtype'],
    summary?: string,
    validation?: ValidationReport,
  ): Promise<{ outcome: LoopOutcome; event?: TaskEvent }> => {
    // 任何离开循环的路径都要先把消息落库，否则最后一步的思考在恢复时丢失
    await flushMessages()
    // 版本号要现读：`state` 是开局快照，queued → executing 已经加过 stateVersion，
    // 拿旧版本号写终态会撞乐观锁，库里状态停在 executing。
    const latest = await deps.store.getTask(options.taskId)
    const from = latest?.status ?? state.status
    let event: TaskEvent | undefined
    if (latest && assertSafeTransition(from, status)) {
      // 状态与事件同事务落库（ADR-2），避免进程在两步之间被杀，留下库里已完成
      // 而事件流里没有这次转换的半条事实。重试仍然需要：getTask 到这里之间取消
      // 或暂停可能刚好落库，裸 CAS 抛的 `VersionConflictError` 是普通 Error，
      // `toAppError` 兜不住。重读后若当前状态已不允许转到目标（例如别人先写了
      // `cancelling`），放弃写入，用户取消优先于收尾。
      const written = await transitionWithRetry(
        deps.store,
        options.taskId,
        status,
        (observedFrom) => [
          sink.reserve('task.status_changed', { from: observedFrom, to: status, subtype }),
        ],
        { stopIf: (current) => !assertSafeTransition(current.status, status), patch: { usage } },
      )
      if (written.applied) {
        event = written.events[0] ? sink.commit(written.events[0]) : undefined
      } else {
        deps.logger.warn('task.finish_write_abandoned', {
          taskId: options.taskId,
          attempted: status,
          actual: written.state.status,
          reason: written.reason,
          conflicts: written.conflicts,
        })
        // 库已被外部推进到 `cancelling`：以库为准，把终态收成 `cancelled`，
        // 避免内存返回 completed、库里停在 cancelling。`cancelling → cancelled`
        // 是合法转换，再走一次 `finish` 即可，只递归一层。
        if (written.state.status === 'cancelling') {
          return finish('cancelled', 'cancelled', 'Cancelled while finishing the task', validation)
        }
      }
    } else if (latest && from !== status) {
      // 拒绝转换要留痕。`executing → cancelled` 不在迁移表里（要经 `cancelling`），
      // 静默跳过会让 outcome 说 cancelled、库里停在 executing，`--continue` 还会
      // 把它当成可恢复任务重跑。
      deps.logger.warn('task.status_transition_refused', {
        taskId: options.taskId,
        from,
        to: status,
      })
    }
    const outcome: LoopOutcome = {
      status,
      subtype,
      ...(summary ? { summary } : {}),
      turns: s.turns,
      permissionDenials,
      ...(validation ? { validation } : {}),
      changedFiles: [...changedFiles],
    }
    return event ? { outcome, event } : { outcome }
  }

  // 进入执行态
  if (!isTerminalStatus(state.status) && state.status !== 'executing') {
    // `state` 是开局快照，版本号可能已旧（创建与开跑之间还有一次写入），
    // 用重试写入避免任务卡在 queued。守卫只看终态与 cancelling，不套迁移表：
    // `queued → executing` 本来就不在表里。事件与状态同事务，避免事件流声称在跑
    // 而库里还是 queued。
    const started = await transitionWithRetry(
      deps.store,
      options.taskId,
      'executing',
      (observedFrom) => {
        const entries: EventReserveInput[] = [
          { type: 'task.status_changed', payload: { from: observedFrom, to: 'executing' } },
          { type: 'task.started', payload: { from: observedFrom } },
        ]
        // 运行指纹与 task.started 同事务：有 started 就有对应的 environment，不会只落一半。
        if (options.environment !== undefined) {
          entries.push({ type: 'task.environment', payload: options.environment })
        }
        return sink.reserveMany(entries)
      },
      {
        stopIf: (current) => isTerminalStatus(current.status) || current.status === 'cancelling',
        patch: { usage },
      },
    )
    if (started.applied) {
      for (const event of started.events) yield sink.commit(event)
    } else {
      deps.logger.warn('task.start_write_abandoned', {
        taskId: options.taskId,
        actual: started.state.status,
        reason: started.reason,
        conflicts: started.conflicts,
      })
    }
  }

  // 显式状态迁移：版本号现读，非法转换静默跳过，不让状态机成为循环的新崩溃点。
  // 返回事件由调用方 yield，异步闭包里不能 yield。
  const moveTo = async (to: TaskStatus): Promise<TaskEvent | undefined> => {
    const latest = await deps.store.getTask(options.taskId)
    if (!latest || latest.status === to) return undefined
    if (!assertSafeTransition(latest.status, to)) return undefined
    const written = await transitionWithRetry(
      deps.store,
      options.taskId,
      to,
      (observedFrom) => [sink.reserve('task.status_changed', { from: observedFrom, to })],
      // 重读后若已不允许转到 `to`（例如中途被取消），放弃而不是硬写
      { stopIf: (current) => !assertSafeTransition(current.status, to), patch: { usage } },
    )
    if (!written.applied) {
      // 竞态下别人已经写成了目标状态：不算失败，也不必刷一条误导性的告警
      if (written.state.status !== to) {
        deps.logger.warn('task.transition_abandoned', {
          taskId: options.taskId,
          attempted: to,
          actual: written.state.status,
          reason: written.reason,
          conflicts: written.conflicts,
        })
      }
      return undefined
    }
    s.currentStatus = to
    return written.events[0] ? sink.commit(written.events[0]) : undefined
  }

  // 本轮生效的任务模式。plan 模式是动态状态：创建时是 plan 或模型中途
  // `plan.enter_plan_mode` 后进入只读；`plan.exit_plan_mode` 提交计划后退出，
  // 有效模式回落到 edit（而不是被创建时的 mode 永久锁死）。
  const effectiveTaskMode = (): TaskMode => {
    if (deps.isPlanModeActive?.() === true) return 'plan'
    return options.mode === 'plan' ? 'edit' : options.mode
  }

  /**
   * 压缩的兜底摘要器（规则折叠后仍超窗口 60% 时才会被调用）。
   * 输入先 `clipByTokens`，中段可能比窗口还大；失败返回空串，`compact()`
   * 见空串会回落规则折叠；用量记进本任务 budget。
   */
  const summarizeMiddle = async (middle: readonly ModelMessage[]): Promise<string> => {
    const digest = clipByTokens(
      middle.map((message) => messageToText(message)).join('\n\n'),
      Math.min(8_000, Math.floor(contextWindowTokens * 0.25)),
    ).text
    try {
      const response = await deps.gateway.generate(
        {
          model: deps.settings.model ?? 'default',
          system: COMPACTION_SUMMARY_PROMPT,
          messages: [{ role: 'user', content: digest }],
          tools: [],
          maxTokens: 1_500,
          temperature: 0,
        },
        options.signal,
      )
      usage.inputTokens += response.usage.inputTokens
      usage.outputTokens += response.usage.outputTokens
      usage.costUsd = Number((usage.costUsd + (response.costUsd ?? 0)).toFixed(6))
      deps.metrics.increment('context.summarized')
      return response.text
    } catch (err) {
      deps.logger.warn('compaction.summary_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return ''
    }
  }

  /** 阶段的运行时，显式传入各阶段。 */
  const rt: LoopRuntime = {
    deps,
    options,
    store: deps.store,
    sink,
    task: state,
    s,
    now,
    effectiveTaskMode,
    flushMessages,
    moveTo,
    finish,
  }

  while (!isTerminalStatus(s.currentStatus)) {
    /* ---- ① 取消与预算 ---- */
    if (options.signal?.aborted) {
      yield await sink.emit('task.warning', {
        reason: 'cancelled',
        message: 'Abort signal received',
      })
      // 状态机里 `executing` 等运行态只能经 `cancelling` 到 `cancelled`；
      // 跳过中间态会让终态写不进库（见 finish 里的告警）。
      const toCancelling = await moveTo('cancelling')
      if (toCancelling) yield toCancelling
      const settled = await finish('cancelled', 'cancelled', 'Cancelled by user or caller')
      if (settled.event) yield settled.event
      return settled.outcome
    }
    const latest = await deps.store.getTask(options.taskId)
    if (latest?.cancelRequestedAt) {
      const toCancelling = await moveTo('cancelling')
      if (toCancelling) yield toCancelling
      const settled = await finish('cancelled', 'cancelled', 'Cancel was requested')
      if (settled.event) yield settled.event
      return settled.outcome
    }

    try {
      assertWithinBudget(state.budget, usage, now().getTime())
    } catch (err) {
      const appError = toAppError(err, 'BUDGET_EXCEEDED')
      yield await sink.emit('task.failed', { code: appError.code, message: appError.message })
      const settled = await finish(
        appError.code === 'BUDGET_EXCEEDED' && usage.costUsd >= state.budget.maxCostUsd
          ? 'failed'
          : 'expired',
        usage.costUsd >= state.budget.maxCostUsd ? 'error_max_budget_usd' : 'error_max_turns',
        appError.message,
      )
      if (settled.event) yield settled.event
      return settled.outcome
    }

    /* ---- ② 上下文装配（含压缩） ---- */
    const turn = yield* assembleTurn(rt, summarizeMiddle)

    /* ---- ③ 模型决策 ---- */
    const step = yield* callModel(rt, turn)
    if (step.kind === 'finished') return step.outcome
    if (step.kind === 'continue') continue
    const response = step.response

    /* ---- ④ 解析决策 ---- */
    // 一轮响应可能带多个 tool_use（并行工具调用），全部放进 batch 按序执行。
    // assistant 历史也要完整记录，不能只留第一个。
    const batch: PreparedCall[] = []
    let invalidCall: string | undefined
    if (response.toolCalls.length > 0) {
      for (const call of response.toolCalls) {
        const callId = call.id || newCallId()
        const check = ToolUseDecisionSchema.safeParse({
          type: 'tool_use',
          callId,
          toolName: call.name,
          args: call.args,
        })
        if (!check.success) {
          invalidCall = check.error.message
          break
        }
        batch.push({
          callId,
          toolName: call.name,
          args: call.args,
          ...(call.argsParseError ? { argsParseError: call.argsParseError } : {}),
        })
      }
    }

    let decided: Decision | undefined

    // 停止原因先于决策解析处理：max_tokens 截断的文本不能走 final 分支，
    // 否则会被判成 completed / success。
    if (response.stopReason === 'error') {
      const message =
        'The model reported an error stop reason; this response carries no usable decision.'
      yield await sink.emit('task.failed', { code: 'MODEL_INVALID_OUTPUT', message })
      const settled = await finish('failed', 'error_during_execution', message)
      if (settled.event) yield settled.event
      return settled.outcome
    }

    if (response.stopReason === 'max_tokens' && batch.length === 0) {
      s.truncationRecoveries += 1
      deps.metrics.increment('model.output_truncated')
      if (s.truncationRecoveries > MAX_TRUNCATION_RECOVERIES) {
        const message =
          `Model output was truncated by the token limit ${s.truncationRecoveries} time(s) in a row. ` +
          'This task cannot be delivered: the last response was cut off mid-thought. ' +
          'Reduce the requested output size (split the work into smaller steps) and rerun.'
        yield await sink.emit('task.failed', { code: 'MODEL_INVALID_OUTPUT', message })
        const settled = await finish('failed', 'error_during_execution', message)
        if (settled.event) yield settled.event
        return settled.outcome
      }
      // 续写：半截 assistant 文本留在历史里，模型从断点接着写。
      // 空文本（纯思考被截断）不落空消息，后端会拒绝空 content。
      if (response.text.trim().length > 0) {
        messages.push({ role: 'assistant', content: response.text })
      }
      messages.push({ role: 'user', content: OUTPUT_TRUNCATED_CONTINUE })
      await flushMessages()
      yield await sink.emit('task.warning', {
        reason: 'output_truncated',
        attempt: s.truncationRecoveries,
        limit: MAX_TRUNCATION_RECOVERIES,
      })
      continue
    }

    if (response.stopReason === 'unknown') {
      // 原因不明时不猜：留一条可诊断的记录，仍按常规路径推进（文本通常是完整的）
      deps.logger.warn('model.stop_reason_unknown', { taskId: options.taskId, turn: s.turns })
    }

    if (response.toolCalls.length === 0) {
      const single: Decision =
        response.decisionHint === 'ask'
          ? // 只有后端显式标注"这是提问"才走 ask 分支；猜文本里有没有问号是靠不住的
            { type: 'ask' as const, question: response.text }
          : { type: 'final' as const, summary: response.text }
      const parsed = DecisionSchema.safeParse(single)
      if (!parsed.success) {
        // 格式错误是模型自己能纠的，不该终止：回喂一条纠错消息，并把重试计入步数
        messages.push({
          role: 'user',
          content: `Your last output could not be parsed: ${parsed.error.message}. Reply with a single tool call or a final summary.`,
        })
        deps.metrics.increment('model.format_error')
        continue
      }
      decided = parsed.data
    } else if (invalidCall !== undefined) {
      messages.push({
        role: 'user',
        content:
          `Your last output contained a malformed tool call: ${invalidCall}. ` +
          'Nothing was executed. Reply with well-formed tool calls or a final summary.',
      })
      deps.metrics.increment('model.format_error')
      continue
    }

    /* ---- ⑤ final：验证并交付 ---- */
    if (decided?.type === 'final') {
      const delivered = yield* validateAndDeliver(rt, decided)
      if (delivered.kind === 'finished') return delivered.outcome
      continue
    }

    /* ---- ⑥ ask：暂等人 ---- */
    if (decided?.type === 'ask') {
      messages.push({ role: 'assistant', content: decided.question })
      await flushMessages()
      yield await sink.emit('task.warning', {
        reason: 'clarification_required',
        question: decided.question,
      })
      const settled = await finish('paused', 'approval_required', decided.question)
      if (settled.event) yield settled.event
      return settled.outcome
    }

    /* ---- ⑦ 工具执行：本轮所有 tool_use 按序执行 ---- */
    // 执行器内部 bug、沙箱崩溃等异常不穿出生成器，统一收口成终态：
    // 取消类 → cancelled，其余 → failed + task.failed。工具自身的失败是数据
    // （ExecutionOutcome.result.status），不走这里。
    let tools: StageResult
    try {
      tools = yield* runToolBatch(rt, batch, turn.availableToolNames)
    } catch (error) {
      const appError = toAppError(error, 'TOOL_FAILED')
      if (appError.code === 'TOOL_CANCELLED' || appError.code === 'CANCELLED') {
        const settled = await finish('cancelled', 'cancelled', appError.message)
        if (settled.event) yield settled.event
        return settled.outcome
      }
      yield await sink.emit('task.failed', {
        code: appError.code,
        message: appError.message,
      })
      const settled = await finish('failed', 'error_during_execution', appError.message)
      if (settled.event) yield settled.event
      return settled.outcome
    }
    if (tools.kind === 'finished') return tools.outcome

    /* ---- ⑩ 检查点 ---- */
    s.currentStatus = (await deps.store.getTask(options.taskId))?.status ?? s.currentStatus
    const check = await saveCheckpoint(
      deps,
      options,
      s.currentStatus,
      messages,
      changedFiles,
      sink,
      s.activePlan,
    )
    yield check

    const pressure = budgetPressure(state.budget, usage, now().getTime())
    if (pressure >= 1) {
      yield await sink.emit('task.failed', { code: 'BUDGET_EXCEEDED', message: 'Budget exhausted' })
      const settled = await finish(
        'expired',
        'error_max_turns',
        'Budget exhausted before completion',
      )
      if (settled.event) yield settled.event
      return settled.outcome
    }
  }

  const settled = await finish(s.currentStatus, 'error_max_turns', 'Loop exited')
  if (settled.event) yield settled.event
  return settled.outcome
}

/* ------------------------------------------------------------------ *
 * 对外再导出
 *
 * 拆分后真正的实现在 `loop/` 下的同级模块里；这几个名字是既有导出面
 * （测试与外部深路径导入都在用），所以从 `loop/index.ts` 继续转出去。
 * ------------------------------------------------------------------ */

export { nextEventSeq } from './events'
export { closeDanglingToolUses, renderToolResultForModel } from './messages'
export { computeDiff } from './delivery'

export { parameterHash }
