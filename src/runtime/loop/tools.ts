/**
 * ⑦ 工具批处理与审批（从 `runTask` 抽出，行为不变）。
 *
 * 这是主循环里最长的一段，也是最不该留在编排函数里的一段：它要处理并行只读组、
 * 审批暂停、累计拒绝上限、进度守卫、变更范围守卫、`file.changed` 播报与计划回传。
 *
 * 不变的硬约束（改这里之前先读）：
 * - assistant 消息**一次写入全部 tool_use**，任何提前退出都要把未执行的补成失败结果，
 *   否则这一批历史永久损坏（N 个 tool_use 必须对应 N 个 tool_result）；
 * - 审批是"存下请求就退出"，不是阻塞等待；恢复由调度器从同一检查点继续；
 * - 拒绝上限是唯一的"不许再试"信号，必须在组结束点收口，不能只回喂给模型。
 */

import type {
  CommandOutputChunk,
  ExecutionPlan,
  FileChangeDetail,
  TaskEvent,
  TaskEventPayload,
} from '../../shared/contracts'
import type { ContentBlock } from '../../model/types'
import type { ExecutionOutcome } from '../../tools/executor'
import { ToolRegistry } from '../../tools/registry'
import { parameterHash, sha256, stableStringify } from '../../shared/hash'
import { normalizeCommandRequest } from '../../shared/contracts'
import { ExecutionPlanSchema } from '../../shared/contracts'
import { isRecord, numberField, stringField } from '../../shared/guards'
import { AppError, toAppError } from '../../shared/errors'
import { fingerprintResult } from '../progress'
import { buildToolContext, saveCheckpoint } from './plumbing'
import { diffText, formatUnifiedDiffBounded } from '../../patch/diff'
import { redactSecrets } from '../../shared/sanitize'
import { renderToolResultForModel, toolCallStatusFor } from './messages'
import { inspectChangeScope } from './delivery'
import { progressTick, takeProgress } from './stream'
import type { LoopRuntime, StageResult } from './state'

/** 本轮要执行的一次工具调用（已补齐 id、已通过字段校验）。 */
export interface PreparedCall {
  callId: string
  toolName: string
  args: Record<string, unknown>
  /** 模型给的参数不是合法 JSON 时的原因；有值则不执行。 */
  argsParseError?: string
}

export async function* runToolBatch(
  rt: LoopRuntime,
  batch: readonly PreparedCall[],
  availableToolNames: ReadonlySet<string>,
): AsyncGenerator<TaskEvent, StageResult, void> {
  const messages = rt.s.messages
  const changedFiles = rt.s.changedFiles
  /* ---- ⑦ 工具执行：本轮所有 tool_use 按序执行 ---- */
  /**
   * assistant 消息**一次写入全部 tool_use**，再逐条执行。
   *
   * 配对是硬约束：N 个 `tool_use` 必须对应 N 个 `tool_result`，缺一个后端就报错。
   * 所以"提前退出"的每一条路径（审批、进度守卫、拒绝上限）都必须先把
   * 未执行的那几条补成失败结果，否则这一批历史就永久损坏了。
   */
  messages.push({
    role: 'assistant',
    content: batch.map((call) => ({
      type: 'tool_use' as const,
      id: call.callId,
      name: call.toolName,
      input: call.args,
    })),
  })

  const batchResults: ContentBlock[] = []
  /**
   * 本批要额外对模型说的话（进度守卫的诊断、参数格式提示……）。
   *
   * 必须单独攒着、**在结果之后**追加成 text 块，不能塞成 `tool_result`：
   * 一个 `tool_use` 只能有一个 `tool_result`，多补一条会让配对关系失效
   * （后端按 id 找结果，看到两条会直接报错）。
   */
  const batchNotes: string[] = []

  /** 把 `from` 之后（含）尚未执行的调用补成失败结果，保证配对完整。 */
  const closeBatch = (from: number, reason: string): void => {
    for (let j = from; j < batch.length; j += 1) {
      const rest = batch[j]
      if (!rest) continue
      batchResults.push({
        type: 'tool_result',
        toolUseId: rest.callId,
        content: reason,
        isError: true,
      })
    }
  }

  /** 一次性写回整批结果：同一条 user 消息里的 N 个 tool_result 才是合法形状。 */
  const flushBatch = async (): Promise<void> => {
    if (batchResults.length === 0 && batchNotes.length === 0) return
    messages.push({
      role: 'user',
      content: [
        ...batchResults.splice(0, batchResults.length),
        ...batchNotes.splice(0, batchNotes.length).map((text) => ({
          type: 'text' as const,
          text,
        })),
      ],
    })
    await rt.flushMessages()
  }

  /**
   * 只读工具并发执行的边界。
   *
   * 只并行**连续、只读、`risk:"read"`、`isConcurrencySafe(args)` 为真、不产流**的调用：
   * - 写操作 / 命令是屏障，前后所有调用都退回串行；
   * - `auto` 档与显式 ask 规则下不并行：这些配置可能让只读调用也进入审批，
   *   而"先执行再弹审批"会让模型看到已经发生的副作用，边界就破了；
   * - deny 规则不阻止并行：被拒的只读调用会作为失败结果回灌，累计拒绝上限仍由组结束点收口；
   * - 上限 6 条，避免一次模型返回几十个调用把所有文件描述符和事件表同时压满。
   */
  const parallelAllowed =
    rt.options.permissionMode !== 'auto' && (rt.deps.settings.permissions.ask?.length ?? 0) === 0
  const maxParallelReads = 6
  const collectParallelReads = (
    start: number,
  ): Array<{
    call: PreparedCall
    tool: NonNullable<ReturnType<ToolRegistry['get']>>
    index: number
  }> => {
    const group: Array<{
      call: PreparedCall
      tool: NonNullable<ReturnType<ToolRegistry['get']>>
      index: number
    }> = []
    for (let j = start; j < batch.length && group.length < maxParallelReads; j += 1) {
      const call = batch[j]
      if (!call || call.argsParseError || !availableToolNames.has(call.toolName)) break
      const tool = rt.deps.registry.get(call.toolName)
      if (!tool) break
      if (tool.risk !== 'read' || !ToolRegistry.isReadOnly(tool)) break
      if (tool.streamsOutput) break
      if (!ToolRegistry.isConcurrencySafe(tool, call.args)) break
      group.push({ call, tool, index: j })
    }
    return group
  }

  for (let index = 0; index < batch.length; index += 1) {
    const parallelGroup = parallelAllowed ? collectParallelReads(index) : []
    if (parallelGroup.length > 1) {
      /* ---------------- 并行只读组 ---------------- */
      const startedAtByCall = new Map<string, Date>()
      for (const item of parallelGroup) {
        const callId = item.call.callId
        yield await rt.sink.emit('tool.started', {
          callId,
          tool: item.call.toolName,
          risk: item.tool.risk,
        })
        const startedAt = rt.now()
        startedAtByCall.set(callId, startedAt)
        rt.deps.metrics.increment('tool.invoked')
        rt.deps.metrics.increment(`tool.${item.call.toolName}.invoked`)
        await rt.deps.store.startToolCall({
          id: callId,
          taskId: rt.options.taskId,
          toolName: item.call.toolName,
          inputHash: sha256(stableStringify(item.call.args)),
          idempotencyKey: parameterHash({ tool: item.call.toolName, args: item.call.args }),
          idempotency: item.tool.idempotency ?? 'non_idempotent',
          status: 'started',
          startedAt: startedAt.toISOString(),
          retryCount: 0,
        })
      }

      const settled = await Promise.allSettled(
        parallelGroup.map((item) =>
          rt.deps.executor.execute({
            toolName: item.call.toolName,
            args: item.call.args,
            ctx: buildToolContext(
              rt.deps,
              rt.options,
              item.call.callId,
              () => {},
              rt.task.workspaceRoot,
              undefined,
            ),
            decide: async (args) => {
              const command = item.tool.policyCommand?.(args)
              return rt.deps.policy.evaluate({
                toolName: item.call.toolName,
                risk: item.tool.risk ?? 'read',
                args,
                ...(command ? { command: normalizeCommandRequest(command) } : {}),
                ...(item.tool.policyPaths ? { paths: item.tool.policyPaths(args) } : {}),
                ...(item.tool.policyDomains ? { domains: item.tool.policyDomains(args) } : {}),
                permissionMode: rt.options.permissionMode,
                taskMode: rt.effectiveTaskMode(),
              })
            },
            taskMode: rt.effectiveTaskMode(),
            permissionMode: rt.options.permissionMode,
          }),
        ),
      )

      type GroupControl =
        | {
            kind: 'approval'
            index: number
            callId: string
            startedAt: Date
            outcome: Extract<ExecutionOutcome, { kind: 'approval' }>
          }
        | { kind: 'denial'; index: number; message: string }
        | {
            kind: 'no-progress'
            index: number
            message: string
            diagnosis: string
          }
      let control: GroupControl | undefined
      const lastItem = parallelGroup[parallelGroup.length - 1]
      if (!lastItem) {
        throw new AppError('INVALID_INPUT', 'parallel tool group is empty')
      }
      const groupEnd = lastItem.index

      for (let g = 0; g < parallelGroup.length; g += 1) {
        const item = parallelGroup[g]
        // 下标来自同一数组的 length，理论上不会缺；显式守卫是为了不写 `!`，
        // 也让"数组被并发改动"这种未来改动立刻暴露成错误而不是崩溃在 later 行。
        if (!item) throw new AppError('INVALID_INPUT', 'parallel tool group index out of range')
        const callId = item.call.callId
        const settledItem = settled[g]
        if (!settledItem || settledItem.status === 'rejected') {
          throw settledItem?.reason ?? new Error('parallel tool execution failed')
        }
        const outcome = settledItem.value
        rt.s.usage.toolCalls += 1

        // 已经决定停止后，后续 executor 若返回 approval，说明它并没有真的执行：
        // 补一条"未执行"，不能谎报成成功，也不能留下一个假的 started 记录。
        if (control && control.index < g) {
          if (outcome.kind === 'approval') {
            batchResults.push({
              type: 'tool_result',
              toolUseId: callId,
              content:
                control.kind === 'approval'
                  ? 'Not executed: an earlier tool call in this batch is awaiting approval. Re-issue it after the decision.'
                  : 'Not executed: the task stopped earlier in this batch.',
              isError: true,
            })
            await rt.deps.store.finishToolCall(callId, {
              status: 'failed',
              finishedAt: rt.now().toISOString(),
              durationMs: 0,
              errorCode: 'NOT_EXECUTED',
            })
            yield await rt.sink.emit('tool.completed', {
              callId,
              tool: item.call.toolName,
              status: 'failed',
              durationMs: 0,
              errorCode: 'NOT_EXECUTED',
              truncated: false,
            })
            continue
          }
        }

        if (outcome.kind === 'approval') {
          /* 只读调用只有在显式规则下才会走到这里；防御性保留，语义与串行路径一致。 */
          const startedAt = startedAtByCall.get(callId) ?? rt.now()
          if (!control) {
            control = {
              kind: 'approval',
              index: g,
              callId,
              startedAt,
              outcome,
            }
          }
          batchResults.push({
            type: 'tool_result',
            toolUseId: callId,
            content: `Approval required: ${outcome.approval.reason}. The task is paused pending a decision.`,
            isError: true,
          })
          continue
        }

        const result = outcome.result
        yield await rt.sink.emit('tool.completed', {
          callId,
          tool: result.toolName,
          status: result.status,
          durationMs: result.durationMs,
          ...(result.error ? { errorCode: result.error.code } : {}),
          truncated: result.truncated,
        })
        rt.deps.metrics.recordTiming('tool.duration_ms', result.durationMs)
        await rt.deps.store.finishToolCall(callId, {
          status: toolCallStatusFor(result.status),
          finishedAt: rt.now().toISOString(),
          durationMs: result.durationMs,
          ...(result.error ? { errorCode: result.error.code } : {}),
        })
        if (result.status === 'succeeded') rt.deps.metrics.increment('tool.succeeded')
        else rt.deps.metrics.increment('tool.failed')

        if (
          result.error?.code === 'TOOL_PERMISSION_DENIED' ||
          result.error?.code === 'DENIAL_LIMIT_REACHED'
        ) {
          rt.s.permissionDenials.push({ toolName: result.toolName, reason: result.error.message })
          rt.deps.metrics.increment('policy.decision.deny')
        } else {
          rt.deps.metrics.increment('policy.decision.allow')
        }

        batchResults.push({
          type: 'tool_result',
          toolUseId: callId,
          content: renderToolResultForModel(result),
          isError: result.status !== 'succeeded',
        })

        if (result.error?.code === 'DENIAL_LIMIT_REACHED' && !control) {
          control = { kind: 'denial', index: g, message: result.error.message }
        }

        if (control && control.index < g) continue

        try {
          rt.s.progressGuard.assertProgress({
            toolName: result.toolName,
            argsFingerprint: sha256(stableStringify(item.call.args)),
            resultFingerprint: fingerprintResult(result.output ?? result.error),
            ok: result.status === 'succeeded',
            changedFiles: [],
            ...(result.error ? { errorCode: result.error.code } : {}),
          })
        } catch (err) {
          const appError = toAppError(err, 'NO_PROGRESS')
          const diagnosis = rt.s.progressGuard.buildDiagnosis()
          if (appError.details?.action === 'stop-and-escalate') {
            if (!control) {
              control = {
                kind: 'no-progress',
                index: g,
                message: appError.message,
                diagnosis,
              }
            }
            continue
          }
          batchNotes.push(
            `[progress-guard] ${appError.message}\n\n${diagnosis}\n\nForm a new hypothesis and change your approach.`,
          )
          rt.s.progressGuard.reset()
          rt.deps.metrics.increment('loop.no_progress')
          yield await rt.sink.emit('task.warning', { reason: 'no_progress_compressed', diagnosis })
        }
      }

      if (control) {
        closeBatch(
          groupEnd + 1,
          control.kind === 'approval'
            ? 'Not executed: an earlier tool call in this batch is awaiting approval. Re-issue it after the decision.'
            : 'Not executed: the task stopped earlier in this batch.',
        )
        await flushBatch()

        if (control.kind === 'approval') {
          const approvalId = `apr_${sha256(`${rt.options.taskId}:${control.callId}`).slice(0, 12)}`
          await rt.deps.store.createApproval({
            id: approvalId,
            taskId: rt.options.taskId,
            toolCallId: control.callId,
            toolName: control.outcome.approval.toolName,
            requestSummary: control.outcome.approval.reason,
            parameterHash: control.outcome.approval.parameterHash,
            policyVersion: control.outcome.approval.policyVersion,
            status: 'pending',
            requestedAt: control.startedAt.toISOString(),
            expiresAt: new Date(control.startedAt.getTime() + 30 * 60_000).toISOString(),
          })
          const awaiting = await saveCheckpoint(
            rt.deps,
            rt.options,
            'awaiting_approval',
            messages,
            changedFiles,
            rt.sink,
            rt.s.activePlan,
          )
          yield awaiting
          yield await rt.sink.emit('approval.required', {
            approvalId,
            tool: control.outcome.approval.toolName,
            parameterHash: control.outcome.approval.parameterHash,
            reason: control.outcome.approval.reason,
          })
          rt.deps.metrics.increment('policy.decision.ask')
          /**
           * 不再这里单独写 `awaiting_approval`。那次写入不带事件，随后 `finish`
           * 又因为"已经是目标状态"而拒绝转换 —— 结果是状态变了、事件流里却没记录。
           * 统一交给 `finish`：状态与事件同事务落地，一条不少。
           */
          const settledTask = await rt.finish(
            'awaiting_approval',
            'approval_required',
            control.outcome.approval.reason,
          )
          if (settledTask.event) yield settledTask.event
          return { kind: 'finished', outcome: settledTask.outcome }
        }

        if (control.kind === 'denial') {
          yield await rt.sink.emit('task.warning', {
            reason: 'denial_limit_reached',
            message: control.message,
            denials: rt.s.permissionDenials.length,
          })
          const settledTask = await rt.finish('failed', 'error_during_execution', control.message)
          if (settledTask.event) yield settledTask.event
          return { kind: 'finished', outcome: settledTask.outcome }
        }

        yield await rt.sink.emit('task.warning', {
          reason: 'no_progress',
          diagnosis: control.diagnosis,
        })
        yield await rt.sink.emit('task.failed', {
          code: 'NO_PROGRESS',
          message: control.message,
          diagnosis: control.diagnosis,
        })
        const settledTask = await rt.finish(
          'failed',
          'error_no_progress',
          `${control.message}\n\n${control.diagnosis}`,
        )
        if (settledTask.event) yield settledTask.event
        return { kind: 'finished', outcome: settledTask.outcome }
      }

      index = groupEnd
      continue
    }

    const call = batch[index]
    if (!call) continue
    const callId = call.callId
    const tool = rt.deps.registry.get(call.toolName)

    /**
     * 参数 JSON 解析失败：**不执行**，回一条可读的错误。
     *
     * 之前这里是一句 `...(call.argsParseError ? {} : {})` —— 恒等空展开，
     * 解析错误被完全丢弃，于是"参数是坏 JSON"的调用会拿着空对象去执行。
     */
    if (call.argsParseError) {
      batchResults.push({
        type: 'tool_result',
        toolUseId: callId,
        content:
          `Your tool call arguments were not valid JSON: ${call.argsParseError}. ` +
          'Nothing was executed. Re-issue the call with valid JSON.',
        isError: true,
      })
      rt.deps.metrics.increment('tool.invalid_args')
      continue
    }

    /**
     * 工具**已注册但不在本轮工具表里** → 不执行，回一条可读的错误。
     *
     * 注意判据是 `tool` 存在：完全不存在的工具名交给执行器回 "Unknown tool"，
     * 那条路径要保留 `tool.completed` 事件与 failed 计数（模型自编名字是可观测的）。
     *
     * 两种过滤来源要分开说，因为补救动作不同：
     * - 延迟工具未激活 → 让模型先 `tool_search`；
     * - 被任务模式/策略过滤 → 让模型换个做法，并计入 rt.s.permissionDenials。
     *
     * 放在 `tool.started` 之前：没有真正开始执行，就不该留下一条 started 记录，
     * 否则崩溃恢复时会把它当成"可能已执行过的非幂等调用"。
     */
    if (tool && !availableToolNames.has(call.toolName)) {
      const deferredNotActivated = tool?.deferred === true
      batchResults.push({
        type: 'tool_result',
        toolUseId: callId,
        content: deferredNotActivated
          ? `Tool "${call.toolName}" is deferred and has not been activated for this task. ` +
            'Call tool_search with a keyword to activate it, then re-issue this call on your next turn.'
          : `Tool "${call.toolName}" is not available in the current task mode (write/command tools are filtered out). ` +
            'Nothing was executed. Choose a read-only approach.',
        isError: true,
      })
      rt.deps.metrics.increment('tool.unavailable')
      /**
       * 只有"被模式过滤"才算一次权限拒绝；延迟工具未激活是流程问题，
       * 混进 rt.s.permissionDenials 会让交付报告多出一条并不存在的策略拒绝。
       */
      if (!deferredNotActivated) {
        rt.deps.metrics.increment('policy.decision.deny')
        rt.s.permissionDenials.push({
          toolName: call.toolName,
          reason: 'Tool is filtered out by the current mode',
        })
      }
      continue
    }

    const argsRecord = call.args

    yield await rt.sink.emit('tool.started', {
      callId,
      tool: call.toolName,
      risk: tool?.risk ?? 'read',
    })
    const startedAt = rt.now()
    rt.deps.metrics.increment(`tool.invoked`)
    rt.deps.metrics.increment(`tool.${call.toolName}.invoked`)

    /**
     * 调用开始前先落一条 `started` 记录（ADR-2）。
     *
     * 这条记录是**崩溃恢复**唯一的判据：进程被杀时它仍是 started，恢复方据此
     * 决定"重跑 / 查证 / 标记未知"（development-guide.md §5 第四件）。
     * 不写它，`openToolCalls()` 永远为空，`outcome_unknown` 那条分支就是死代码 ——
     * 恢复时会把一个"可能已经执行过、也可能没有"的非幂等动作当成没发生过。
     */
    await rt.deps.store.startToolCall({
      id: callId,
      taskId: rt.options.taskId,
      toolName: call.toolName,
      inputHash: sha256(stableStringify(argsRecord)),
      idempotencyKey: parameterHash({ tool: call.toolName, args: argsRecord }),
      idempotency: tool?.idempotency ?? 'non_idempotent',
      status: 'started',
      startedAt: startedAt.toISOString(),
      retryCount: 0,
    })

    /**
     * 本次调用**自己**改了哪些文件。
     *
     * 必须与累计集合分开：进度守卫按"每次观测改了哪些文件"判断是否在反复churn，
     * 若传累计集合，改过一次文件之后每个只读调用都会被算成"又改了一次"，
     * 四次调用后就会误报"这个文件已被重写 4 次"，把模型推进无意义的重新规划。
     */
    const callChangedFiles = new Set<string>()
    /**
     * 本次调用改动的**前后内容**，用于给 `file.changed` 生成 diff。
     *
     * 只放在调用作用域里：diff 只在"这次调用刚改完"那一刻有意义，
     * 任务级保留会让 800 行文件的内容在内存里留到任务结束。
     */
    const callChangeDetails = new Map<string, FileChangeDetail>()
    /**
     * 本次命令调用的增量输出缓冲。
     *
     * 沙箱每来一块数据就往这里塞，主循环每 `PROGRESS_TICK_MS` 合并发出一次。
     * 不做逐块 emit 的理由和 `agent.message_delta` 一样：事件要落库，
     * `npm test` 一秒能吐几十块，逐块写会把事件表撑成日志流水。
     */
    const progressQueue: CommandOutputChunk[] = []
    const execPromise = rt.deps.executor.execute({
      toolName: call.toolName,
      args: argsRecord,
      ctx: buildToolContext(
        rt.deps,
        rt.options,
        callId,
        (file) => {
          callChangedFiles.add(file)
          changedFiles.add(file)
        },
        rt.task.workspaceRoot,
        tool?.streamsOutput ? (chunk) => progressQueue.push(chunk) : undefined,
        (change) => callChangeDetails.set(change.path, change),
      ),
      /**
       * 策略判定的输入**必须在工具校验之后**再求值。
       *
       * `policyCommand` / `policyPaths` 读的是工具入参，而有些工具会在 `validate`
       * 阶段把入参补全（例如 `test.run` 省略 command 时从 package.json 自动发现）。
       * 若在 `execute` 之前用原始 args 先算一遍，策略批准的是"猜出来的那条命令"、
       * 真正执行的却是"发现出来的那条"，审批与执行就对不上了 ——
       * 这正是 ADR-8 要求"判定只认结构化请求"要防的那类偏差。
       *
       * 另外执行器会把 PreToolUse 钩子放在判定**之前**跑，
       * 所以这里拿到的 `args` 已经是钩子改过、并重新校验过的最终入参。
       */
      decide: async (args) => {
        const command = tool?.policyCommand?.(args)
        return rt.deps.policy.evaluate({
          toolName: call.toolName,
          risk: tool?.risk ?? 'read',
          args,
          ...(command ? { command: normalizeCommandRequest(command) } : {}),
          ...(tool?.policyPaths ? { paths: tool.policyPaths(args) } : {}),
          ...(tool?.policyDomains ? { domains: tool.policyDomains(args) } : {}),
          permissionMode: rt.options.permissionMode,
          taskMode: rt.effectiveTaskMode(),
        })
      },
      taskMode: rt.effectiveTaskMode(),
      permissionMode: rt.options.permissionMode,
    })

    /**
     * 边执行边把长命令的输出抖出去（`tool.progress`）。
     *
     * 生成器在 `await` 期间无法 yield，所以不能直接 `await execute()`：
     * 那样进度只能在命令**结束后**一次性补发，等于没有实时性。
     * 这里让执行 Promise 自己跑，主循环最多等一个 tick 就醒一次 flush ——
     * `Promise.race` 保证命令结束时立刻返回，短命令不会白等 200ms。
     *
     * 只有声明了 `streamsOutput` 的工具走这条路径：给每个只读调用都挂定时器，
     * 会让它们在测试与交互里都多一份无意义的调度开销。
     */
    let outcome: ExecutionOutcome | undefined
    let execError: unknown
    if (tool?.streamsOutput) {
      void execPromise.then(
        (value) => {
          outcome = value
        },
        (error) => {
          execError = error
        },
      )
      while (outcome === undefined && execError === undefined) {
        await Promise.race([execPromise.catch(() => undefined), progressTick()])
        for (const chunk of takeProgress(progressQueue)) {
          yield await rt.sink.emit('tool.progress', { callId, tool: call.toolName, ...chunk })
        }
      }
    } else {
      try {
        outcome = await execPromise
      } catch (error) {
        execError = error
      }
    }

    // 结束前最后 200ms 的输出不能被丢掉
    for (const chunk of takeProgress(progressQueue)) {
      yield await rt.sink.emit('tool.progress', { callId, tool: call.toolName, ...chunk })
    }
    // 上游可能抛任意值；这里统一成 AppError，主循环的 `instanceof AppError` 分流才有意义
    if (execError !== undefined) throw toAppError(execError)
    if (outcome === undefined) {
      throw new AppError('TOOL_FAILED', 'Tool execution finished without returning a result')
    }

    rt.s.usage.toolCalls += 1

    /* ---- ⑦-a 需要审批：存下请求就退出，不阻塞 ---- */
    if (outcome.kind === 'approval') {
      const approvalId = `apr_${sha256(`${rt.options.taskId}:${callId}`).slice(0, 12)}`
      await rt.deps.store.createApproval({
        id: approvalId,
        taskId: rt.options.taskId,
        toolCallId: callId,
        toolName: outcome.approval.toolName,
        requestSummary: outcome.approval.reason,
        parameterHash: outcome.approval.parameterHash,
        policyVersion: outcome.approval.policyVersion,
        status: 'pending',
        requestedAt: startedAt.toISOString(),
        expiresAt: new Date(startedAt.getTime() + 30 * 60_000).toISOString(),
      })
      batchResults.push({
        type: 'tool_result',
        toolUseId: callId,
        content: `Approval required: ${outcome.approval.reason}. The task is paused pending a decision.`,
        isError: true,
      })
      closeBatch(
        index + 1,
        'Not executed: an earlier tool call in this batch is awaiting approval. Re-issue it after the decision.',
      )
      await flushBatch()
      const awaiting = await saveCheckpoint(
        rt.deps,
        rt.options,
        'awaiting_approval',
        messages,
        changedFiles,
        rt.sink,
        rt.s.activePlan,
      )
      yield awaiting
      yield await rt.sink.emit('approval.required', {
        approvalId,
        tool: outcome.approval.toolName,
        parameterHash: outcome.approval.parameterHash,
        reason: outcome.approval.reason,
      })
      rt.deps.metrics.increment('policy.decision.ask')

      // 状态转换交给 `finish` 原子完成（状态 + 事件同事务），这里不预写。
      const settled = await rt.finish(
        'awaiting_approval',
        'approval_required',
        outcome.approval.reason,
      )
      if (settled.event) yield settled.event
      return { kind: 'finished', outcome: settled.outcome }
    }

    const result = outcome.result
    yield await rt.sink.emit('tool.completed', {
      callId,
      tool: result.toolName,
      status: result.status,
      durationMs: result.durationMs,
      ...(result.error ? { errorCode: result.error.code } : {}),
      truncated: result.truncated,
    })
    rt.deps.metrics.recordTiming('tool.duration_ms', result.durationMs)

    // 闭合调用记录：未闭合 = 恢复时要按 outcome_unknown 处理
    await rt.deps.store.finishToolCall(callId, {
      status: toolCallStatusFor(result.status),
      finishedAt: rt.now().toISOString(),
      durationMs: result.durationMs,
      ...(result.error ? { errorCode: result.error.code } : {}),
    })

    // file.changed：事件流里必须能看到"改了哪个文件"，否则消费端只能等到最后
    // 从 outcome.changedFiles 里一次性知道，中途无法做任何增量展示或拦截。
    // 带上增删行数与有界 diff：终端要显示改了什么，但事件表不能装完整 diff。
    for (const file of changedFiles) {
      if (rt.s.emittedChangedFiles.has(file)) continue
      rt.s.emittedChangedFiles.add(file)
      yield await rt.sink.emit('file.changed', fileChangePayload(file, callChangeDetails), callId)
    }

    /**
     * 变更范围守卫：故意放在工具执行之后、下一轮之前。
     * 如果等到交付才检查，模型已经把整个仓库改完了；这里一越界就停，
     * 用户还能从检查点回退。
     */
    const scopeViolation = await inspectChangeScope(
      rt.deps,
      rt.task.workspaceRoot,
      changedFiles.size,
    )
    if (scopeViolation) {
      yield await rt.sink.emit('task.failed', {
        code: 'CHANGE_SCOPE_EXCEEDED',
        message: scopeViolation,
      })
      const settled = await rt.finish('failed', 'error_during_execution', scopeViolation)
      if (settled.event) yield settled.event
      return { kind: 'finished', outcome: settled.outcome }
    }

    if (result.status === 'succeeded') rt.deps.metrics.increment('tool.succeeded')
    else rt.deps.metrics.increment('tool.failed')

    if (
      result.error?.code === 'TOOL_PERMISSION_DENIED' ||
      result.error?.code === 'DENIAL_LIMIT_REACHED'
    ) {
      rt.s.permissionDenials.push({ toolName: result.toolName, reason: result.error.message })
      rt.deps.metrics.increment('policy.decision.deny')
    } else {
      rt.deps.metrics.increment('policy.decision.allow')
    }

    // 计划提交/修订成功 → 对外发一条可审计事件
    if (call.toolName === 'plan.exit_plan_mode' && result.status === 'succeeded') {
      const submitted = planSubmissionOf(result.output)
      // 计划必须交回主循环：它要进检查点、进下一轮锚点与动态上下文。
      if (submitted.plan) rt.s.activePlan = submitted.plan
      /**
       * 首次提交与后续修订走两种事件：消费端（CLI、审计、看板）关心的是
       * "计划范围变了" 还是 "同一份计划在推进"，混成一个类型就把这两件事抹平了。
       *
       * 两个 `sink.emit` 各写一个字面量，而不是 `emit(cond ? a : b)`：
       * `tests/event-contract.test.ts` 靠扫描字面量确认"声明的事件真有人发"，
       * 动态拼接会让新事件绕过这道守卫。
       */
      const payload = {
        revision: submitted.revision ?? submitted.plan?.revision ?? 0,
        steps: submitted.steps ?? 0,
        done: submitted.done ?? 0,
        blocked: submitted.blocked ?? 0,
        plan: submitted.plan ?? null,
        // 计划文件是给人看的落点；事件里带上它，CLI 才能直接指路。
        planFilePath: submitted.planFilePath ?? null,
      }
      if (submitted.revised) {
        yield await rt.sink.emit('task.plan_updated', payload)
      } else {
        yield await rt.sink.emit('task.plan_ready', payload)
      }
    }

    /* ---- ⑧ 结果回灌（错误也是数据） ---- */
    batchResults.push({
      type: 'tool_result',
      toolUseId: callId,
      content: renderToolResultForModel(result),
      isError: result.status !== 'succeeded',
    })

    /**
     * 累计拒绝到上限：**这是唯一一条"不许再试"的终止信号**。
     *
     * 它必须在这里收口，不能只把结果回喂给模型 —— 模型的合理反应是"换个做法
     * 再试"，于是拒绝数继续涨，任务无限空转。也不能像之前那样从策略层抛异常：
     * 那会抛穿生成器，任务死在 `executing`，库里状态再也不会更新。
     */
    if (result.error?.code === 'DENIAL_LIMIT_REACHED') {
      closeBatch(index + 1, 'Not executed: the cumulative denial limit was reached.')
      await flushBatch()
      yield await rt.sink.emit('task.warning', {
        reason: 'denial_limit_reached',
        message: result.error.message,
        denials: rt.s.permissionDenials.length,
      })
      const settled = await rt.finish('failed', 'error_during_execution', result.error.message)
      if (settled.event) yield settled.event
      return { kind: 'finished', outcome: settled.outcome }
    }

    /* ---- ⑨ 进度守卫 ---- */
    try {
      rt.s.progressGuard.assertProgress({
        toolName: result.toolName,
        argsFingerprint: sha256(stableStringify(argsRecord)),
        resultFingerprint: fingerprintResult(result.output ?? result.error),
        ok: result.status === 'succeeded',
        changedFiles: [...callChangedFiles],
        ...(result.error ? { errorCode: result.error.code } : {}),
      })
    } catch (err) {
      const appError = toAppError(err, 'NO_PROGRESS')
      const diagnosis = rt.s.progressGuard.buildDiagnosis()
      if (appError.details?.action === 'stop-and-escalate') {
        closeBatch(index + 1, 'Not executed: the task stopped because it made no progress.')
        await flushBatch()
        yield await rt.sink.emit('task.warning', { reason: 'no_progress', diagnosis })
        yield await rt.sink.emit('task.failed', {
          code: appError.code,
          message: appError.message,
          diagnosis,
        })
        const settled = await rt.finish(
          'failed',
          'error_no_progress',
          `${appError.message}\n\n${diagnosis}`,
        )
        if (settled.event) yield settled.event
        return { kind: 'finished', outcome: settled.outcome }
      }
      // 压成诊断重新规划，而不是放任它原地空转
      batchNotes.push(
        `[progress-guard] ${appError.message}\n\n${diagnosis}\n\nForm a new hypothesis and change your approach.`,
      )
      rt.s.progressGuard.reset()
      rt.deps.metrics.increment('loop.no_progress')
      yield await rt.sink.emit('task.warning', { reason: 'no_progress_compressed', diagnosis })
    }
  }

  await flushBatch()

  return { kind: 'continue' }
}

/**
 * 组装 `file.changed` 的载荷。
 *
 * 只有拿到前后内容时才带 diff；拿不到（老路径、非本工具写入、跨任务恢复）就
 * 只报路径 —— 宁可少显示，也不能在事件里写一条"看起来完整、实则缺失"的 diff。
 *
 * diff 文本在离开内核前先脱敏：改一个 `.env` 也会走到这条路径，
 * 而事件表会被 `--resume` 与审计再次打印，事后擦已经晚了。
 */
function fileChangePayload(
  file: string,
  details: ReadonlyMap<string, FileChangeDetail>,
): TaskEventPayload<'file.changed'> {
  const detail = details.get(file)
  if (!detail) return { path: file }
  const diff = diffText(detail.before, detail.after, file)
  const bounded = formatUnifiedDiffBounded(diff)
  const text = redactSecrets(bounded).text
  return {
    path: file,
    additions: diff.additions,
    deletions: diff.deletions,
    ...(text.length > 0 ? { diff: text } : {}),
  }
}

/**
 * 计划工具的返回体。
 *
 * `result.output` 是工具自报的结构（`unknown`）。逐个字段读取、嵌套计划交给
 * `ExecutionPlanSchema` 校验，而不是整块 `as`：工具改了字段名时这里会退回默认值，
 * 而不是把半份计划塞进检查点和下一轮上下文。
 */
function planSubmissionOf(output: unknown): {
  revised: boolean
  revision: number | undefined
  steps: number | undefined
  done: number | undefined
  blocked: number | undefined
  plan: ExecutionPlan | undefined
  planFilePath: string | undefined
} {
  const parsedPlan = ExecutionPlanSchema.safeParse(isRecord(output) ? output.plan : undefined)
  return {
    revised: isRecord(output) && output.status === 'revised',
    revision: numberField(output, 'revision'),
    steps: numberField(output, 'steps'),
    done: numberField(output, 'done'),
    blocked: numberField(output, 'blocked'),
    plan: parsedPlan.success ? parsedPlan.data : undefined,
    planFilePath: stringField(output, 'planFilePath'),
  }
}
