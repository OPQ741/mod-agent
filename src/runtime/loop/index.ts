/**
 * Agent 主循环（agent-loop.md §2 / development-guide.md §4）。
 *
 * 整个系统**只有一个主循环**（ADR-1）：它是唯一的动力来源。第二个循环一旦绕过它，
 * 暂停、取消、预算三个开关就有半边失效，表现为"用户按了停止，还有命令在跑"。
 *
 * 循环形状是**异步生成器**（agent-loop.md §2.2）：
 * - 天然背压：消费端没处理完，生产端就不继续产生事件；
 * - 所有分支都能用普通的 `continue` / `break` 表达，不必手写状态机；
 * - 中断用一个贯穿全程的 AbortController，abort 后在检查点退出。
 *
 * 四条最容易写错、也最该在这里钉死的纪律：
 * 1. tool_use 与 tool_result 必须配对，格式按后端分别维护；
 * 2. **工具错误是数据不是异常**：转成 `is_error` 的结果回喂，循环不断；
 * 3. 需要审批时**存下请求就退出**，不阻塞线程；批准后由调度器从同一检查点恢复；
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
  TaskMode,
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
import { clipByTokens } from '../../shared/tokens'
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
import { EventSink, nextEventSeq } from './events'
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
   * 由 runtime 在装配 deps 时取一次：交付报告要如实写出"命令到底跑在哪"，
   * 而不是让读者以为一定在容器里。取不到就是 `undefined`，报告里明写"未报告"。
   */
  sandboxFacts?: SandboxIsolationFacts
  /** 命令运行器（沙箱注入）。第二个参数用于把长命令的增量输出透传出去。 */
  runCommand: (
    req: CommandRequestInput,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ) => Promise<CommandResult>
  /**
   * 计划模式是否处于激活状态。
   *
   * 计划模式**不是一个 flag 摆设**：激活期间本轮装配工具时按 `taskMode: "plan"`
   * 过滤，写工具与命令工具根本不会出现在下发的 schema 里（模型请求不到的工具，
   * 才真的请求不到），策略判定也按 plan 档兜一层。
   * 之前这里只留了一个 `planFilePath`，`enter()` 记个路径就算"进入了"，
   * 写工具照样可用、文件照样被写 —— 而工具描述在告诉模型"写工具已不可用"。
   */
  isPlanModeActive?: () => boolean
  /**
   * 本任务已被 `tool_search` 激活的延迟工具。
   *
   * 每轮装配都必须读这个集合：否则 `tool_search` 只在系统提示词里报了个名字，
   * 下一轮请求里仍然没有完整 schema —— 模型知道工具存在，却拿不到参数格式。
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
   * 动态上下文（每轮重新生成）。
   *
   * 第二个参数是**当前生效的计划**：计划提交后，后续每一轮的上下文都要带上
   * 未完成步骤。之前这个签名只有 `round`，于是计划提交完成只发了一条事件，
   * 下一轮模型拿到的环境里完全没有"我刚刚承诺要做哪几步" —— 计划不驱动执行。
   */
  dynamicContext: (round: number, plan?: ExecutionPlan) => string
  signal?: AbortSignal
  /** 验收条件，用于交付报告的 acceptance 映射。 */
  acceptanceCriteria?: ReadonlyArray<{ id: string; description: string }>
  /** 交付前的验证命令（省略则跳过验证，并在报告里明确标注）。 */
  validationChecks?: readonly ValidationCheck[]
  /** 是否开启压缩。 */
  compactionEnabled?: boolean
  /**
   * 仓库规则（AGENTS.md / CLAUDE.md 等）的合并文本。
   *
   * 必须由这里在**种子消息**里拼进去，而不是调用方先往 store 里写一条 ——
   * 后者会让 `isFreshTask`（按 `state.messages.length === 0` 判断）变成 false，
   * 于是用户请求永远不会被 seed，模型只看到规则、不知道要做什么。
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
   * 仓库地图（`<repo-map>` 块）。
   *
   * 由 runtime 在任务启动时构建一次并传入：地图是**快照**，任务中途新增/修改的
   * 文件不会出现在里面（那会每轮改变动态块、击穿前缀缓存）。需要看正文时模型
   * 仍然走 `repo.read_file`。
   */
  repoMap?: string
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

/** 本轮要执行的一次工具调用（已补齐 id、已通过字段校验）。 */

/* ------------------------------------------------------------------ *
 * 主循环
 * ------------------------------------------------------------------ */

/**
 * 推进一次任务。返回 async generator，逐条产出事件。
 *
 * 调用方（CLI / SDK / TUI）消费这个生成器；不消费就不会继续跑，这是背压的来源。
 */
/**
 * 压缩摘要器的系统提示词。
 *
 * 目标不是"总结得漂亮"，而是**接着干活所需的最小事实**：目标与硬约束、已做的决定、
 * 碰过哪些文件、哪次失败在哪、下一步是什么。这些写丢了，压缩就等于丢历史。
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
  /**
   * 已改动文件集合。
   *
   * 恢复时要从**上一个检查点**继承：否则 `--resume` 续跑完成后，交付报告里的
   * changedFiles 只剩这一段新改的文件，审批前那几轮的改动凭空消失 ——
   * 而"改了哪些文件"正是人判断是否接受这次交付的第一依据。
   */
  const resumedCheckpoint = await deps.store.latestCheckpoint(options.taskId)
  const messages: ModelMessage[] = isFreshTask
    ? await seedMessages(deps, options, state.userRequest)
    : [...state.messages]

  /**
   * 一轮循环里所有会被改写的东西。
   *
   * 拆分前它们散在这个函数顶部、靠闭包共享；现在阶段的输入是 `rt.s`，
   * 谁读写哪一项由类型写明。字段级注释见 `state.ts`。
   */
  const s: LoopState = {
    usage: { ...state.usage, startedAt: state.usage.startedAt || now().getTime() },
    messages,
    persisted: isFreshTask ? 0 : messages.length,
    changedFiles: new Set<string>(resumedCheckpoint?.changedFiles ?? []),
    /** 已发过 file.changed 的文件，避免恢复后重复播报。 */
    emittedChangedFiles: new Set<string>(resumedCheckpoint?.changedFiles ?? []),
    permissionDenials: [],
    /**
     * 轮次从**库里已用的轮次**接着数，不是从 0 开始：`maxRounds` 是最基本的
     * 成本护栏，每次 `--resume` 清零就等于它可以被无限绕过。
     */
    turns: state.usage.rounds,
    truncationRecoveries: 0,
    streamRecoveries: 0,
    /**
     * 计划从检查点继承：计划在审批点之前提交、恢复发生在审批之后，
     * 不继承的话续跑的每一轮上下文都没有 pending-steps，等于恢复即丢失计划。
     */
    activePlan: resumedCheckpoint?.plan,
    lastFailure: undefined,
    currentStatus: 'executing',
    progressGuard: new ProgressGuard({ maxNoProgressRounds: state.budget.maxNoProgressRounds }),
    isFreshTask,
  }
  const usage = s.usage
  const changedFiles = s.changedFiles
  const permissionDenials = s.permissionDenials

  /**
   * 修补"只有 tool_use、没有 tool_result"的历史。
   *
   * 进程在"assistant 已落库、结果还没落库"之间被杀时会留下这种历史，
   * 而两家后端都要求 tool_use 必须配对 —— 不修的话恢复后第一次请求就 400，
   * 任务永远续不起来。这里补的是**失败结果**，不是假装执行过：
   * 模型看到"这次调用没有拿到结果"，会自己决定重试还是换路。
   *
   * 修补可能改动已落库的那条消息，所以下面用 `replaceMessages` 整体回写，
   * 而不是走增量 append。
   */
  const repairedDangling = !isFreshTask && closeDanglingToolUses(messages)
  if (repairedDangling) {
    deps.logger.warn('loop.dangling_tool_use_repaired', { taskId: options.taskId })
  }

  /**
   * 消息落库水位线：只把**新增**的消息 append 进 store。
   *
   * 之前是按 `slice(-1)` / `slice(-2)` 追加，两个后果：
   * ① final 分支会把上一轮的 tool_result 再写一遍（历史里出现重复消息）；
   * ② 首轮 seed 出来的用户请求从未落库 —— 恢复时上下文里没有"用户要什么"，
   *    这是最要命的一种丢数据，因为它只在恢复路径上暴露。
   *
   * 用"已落库条数"做水位线，增量部分才写。关键是初始值：
   * 新任务的水位线必须是 0（种子消息还没进库），恢复时才是 messages.length。
   * 两者都写成 messages.length 的话，首轮那次 flush 会被 `<=` 判空跳过，
   * 于是"用户到底要什么"永远只存在于内存里 —— 审批后 --resume 就丢了。
   */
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
    /**
     * 版本号必须**现读**：`state` 是循环开始时的快照，中途"queued → executing"
     * 那次转换已经把 stateVersion 加过一了。拿旧版本号去写终态必然撞乐观锁，
     * 表现为任务其实跑完了、库里状态还停在 executing（恢复时会再跑一遍）。
     */
    const latest = await deps.store.getTask(options.taskId)
    const from = latest?.status ?? state.status
    let event: TaskEvent | undefined
    if (latest && assertSafeTransition(from, status)) {
      /**
       * 状态与事件必须**同事务**落库（ADR-2）。之前是先 `updateTask` 再 `emit`，
       * 两步之间进程被杀，就会留下"库里已完成、事件流里没有这次转换"的半条事实，
       * 回放与审计看到的是另一个故事。
       *
       * 重试仍然必要：从上面 `getTask` 到这里之间，「取消/暂停」可能刚好落库，
       * 裸 CAS 会抛 `VersionConflictError`，而它是普通 Error，`toAppError` 兜不住 ——
       * 直接把生成器掀翻。
       *
       * 守卫同样关键：重读时若当前状态已不允许转到目标（典型是别人先写了
       * `cancelling`，而这里想写 `completed`），就**放弃写入**。
       * 用户取消优先于收尾：把取消覆盖成"成功交付"比冲突本身更糟。
       */
      const written = await transitionWithRetry(
        deps.store,
        options.taskId,
        status,
        (observedFrom) =>
          sink.reserve('task.status_changed', { from: observedFrom, to: status, subtype }),
        { stopIf: (current) => !assertSafeTransition(current.status, status), patch: { usage } },
      )
      if (written.applied) {
        event = sink.commit(written.event)
      } else {
        deps.logger.warn('task.finish_write_abandoned', {
          taskId: options.taskId,
          attempted: status,
          actual: written.state.status,
          reason: written.reason,
          conflicts: written.conflicts,
        })
        /**
         * 库已经被外部推进到 `cancelling`：以**库**为准，把终态也收成 `cancelled`。
         *
         * 否则会出现"内存返回 completed、库里停在 cancelling"的双重真相：
         * CLI 报成功、`--continue` 却认为任务还没结束。`cancelling → cancelled`
         * 是合法转换，再走一次 `finish` 就能收敛，且只递归一层。
         */
        if (written.state.status === 'cancelling') {
          return finish('cancelled', 'cancelled', 'Cancelled while finishing the task', validation)
        }
      }
    } else if (latest && from !== status) {
      /**
       * 拒绝转换必须留下痕迹。
       *
       * 之前这里是静默跳过：`executing → cancelled` 不在迁移表里（要经 `cancelling`），
       * 于是内存里的 outcome 说 cancelled、库里却永远停在 executing ——
       * 任务看起来"还在跑"，`--continue` 还会把它当成可恢复任务重新跑一遍。
       * 静默的失败比崩溃更难查，所以这里至少留下一条可诊断的告警。
       */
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
    /**
     * `state` 是循环开始时的快照，版本号可能已经旧了（创建与开跑之间还有一次写入）。
     * 用重试写入，避免"刚开跑就撞乐观锁"表现为任务卡在 queued。
     *
     * 守卫只看**终态与 cancelling**，不套用完整迁移表：`queued → executing`
     * 这条真实路径本来就不在表里（任务创建后直接开跑，不经过 initializing），
     * 用迁移表做守卫会把每个任务都挡在 queued。
     *
     * 事件与状态同事务：先发"已开跑"再写库，中间崩溃会让事件流声称任务在跑、
     * 库里却还停在 queued。
     */
    const started = await transitionWithRetry(
      deps.store,
      options.taskId,
      'executing',
      (observedFrom) =>
        sink.reserve('task.status_changed', { from: observedFrom, to: 'executing' }),
      {
        stopIf: (current) => isTerminalStatus(current.status) || current.status === 'cancelling',
        patch: { usage },
      },
    )
    if (started.applied) {
      yield sink.commit(started.event)
    } else {
      deps.logger.warn('task.start_write_abandoned', {
        taskId: options.taskId,
        actual: started.state.status,
        reason: started.reason,
        conflicts: started.conflicts,
      })
    }
  }

  /**
   * 显式状态迁移。
   *
   * 迁移必须走这里而不是直接 `updateTask`：版本号要**现读**，非法转换要**静默跳过**
   * 而不是把循环掀翻（状态机的作用是兜住乱跑的任务，不是给循环加一个新的崩溃点）。
   */
  // 返回事件由调用方 yield：异步闭包里不能 yield，否则控制权根本交不出去
  const moveTo = async (to: TaskStatus): Promise<TaskEvent | undefined> => {
    const latest = await deps.store.getTask(options.taskId)
    if (!latest || latest.status === to) return undefined
    if (!assertSafeTransition(latest.status, to)) return undefined
    const written = await transitionWithRetry(
      deps.store,
      options.taskId,
      to,
      (observedFrom) => sink.reserve('task.status_changed', { from: observedFrom, to }),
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
    return written.event ? sink.commit(written.event) : undefined
  }

  /**
   * 本轮生效的任务模式。
   *
   * 计划模式**不是任务创建时的一个静态属性**：模型可以在任务中途
   * `plan.enter_plan_mode`，那一刻起本轮的装配就必须按只读档过滤。
   * 之前计划模式只往 map 里存了个文件路径，装配照旧按 `options.mode`，
   * 于是写工具一直可用 —— 而工具描述在告诉模型"写工具已不可用"。
   */
  const effectiveTaskMode = (): TaskMode =>
    options.mode === 'plan' || deps.isPlanModeActive?.() === true ? 'plan' : options.mode

  /**
   * 压缩的兜底摘要器（规则折叠后仍超窗口 60% 时才会被调用）。
   *
   * 三条纪律：
   * 1. 输入先 `clipByTokens`：中段本身可能比窗口还大，把整段塞给模型，等于用一次
   *    超限请求去修上下文超限；
   * 2. 失败返回空串而不是抛出：压缩是恢复手段，摘要失败不能把任务挂掉 ——
   *    `compact()` 见空串会回落规则折叠，历史不会丢；
   * 3. 用量记进本任务 budget：摘要请求是真实花费，不记就是预算统计在说谎。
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

  /** 阶段的运行时：显式传进去，而不是让每个阶段自己闭包捕获。 */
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
    /**
     * 一轮响应里可能带**多个** tool_use（并行工具调用）。
     *
     * 之前这里只取 `toolCalls[0]`，其余既不执行也不告知 —— 更糟的是
     * assistant 历史里也只写入了第一个 `tool_use`，模型自己的操作记录被改写：
     * 它下一轮看到的历史里"自己只请求了一个文件"，于是会以为另一个文件
     * 已经处理过（或者根本没意识到自己请求过）。这不是性能问题，
     * 是"模型对世界的认知被系统篡改"的正确性问题。
     */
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

    /**
     * **停止原因必须先于决策解析处理。**
     *
     * `stopReason` 在模型契约里定义了很久、两家 provider 也都正确映射了它，
     * 但主循环此前从未读过 —— 于是"文本被 `max_tokens` 砍断"与"正常收尾"
     * 走同一条 final 分支：任务被判成成功交付、退出码 0、流水线继续往下。
     * 实测（ScriptedProvider 回放 `stopReason: "max_tokens"` + 半截文本）
     * 拿到的就是 `completed / success`。
     */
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
      /**
       * 续写而不是重来：把半截 assistant 文本留在历史里，模型从断点接着写。
       * 丢掉它等于让模型重新生成一遍，既贵又可能得到另一份不同内容。
       * 空文本（纯思考被截断）不落空消息 —— 后端会拒绝空 content。
       */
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
    /**
     * 执行器抛出的异常**不能穿出生成器**。
     *
     * 工具自身的失败是数据（`ExecutionOutcome.result.status`），但执行器内部 bug、
     * 沙箱崩溃这类异常会抛穿 `runToolBatch`。以前它会一路抛给 driver，任务停在
     * `executing`，事后只能靠 `resume` 猜发生了什么；这里统一收口成终态：
     * 取消类异常 → `cancelled`，其余 → `failed` + `task.failed` 事件。
     */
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
