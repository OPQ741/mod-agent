/**
 * ⑦ 工具批处理与审批（从 `runTask` 抽出）。
 *
 * 覆盖并行只读组、审批暂停、累计拒绝上限、进度守卫、变更范围守卫、
 * `file.changed` 播报与计划回传。
 *
 * 约束：
 * - assistant 消息一次写入全部 tool_use，任何提前退出都要把未执行的补成失败结果
 *   （N 个 tool_use 必须对应 N 个 tool_result）；
 * - 审批是“存下请求就退出”，恢复由调度器从同一检查点继续；
 * - 拒绝上限必须在组结束点收口，不能只回喂给模型。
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
import { parameterHash, sha256, shortHash, stableStringify } from '../../shared/hash'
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

const TOOL_DETAIL_MAX_CHARS = 80

/**
 * 工具调用摘要：只取命令/路径/搜索词这类能说清“在做什么”的字段，
 * 不回显文件内容、替换文本、提交信息等可能敏感的正文。
 */
function toolCallDetail(args: Record<string, unknown>, workspaceRoot: string): string | undefined {
  const shorten = (raw: string): string => {
    const clean = redactSecrets(raw).text.replace(/\s+/gu, ' ').trim()
    return clean.length > TOOL_DETAIL_MAX_CHARS
      ? `${clean.slice(0, TOOL_DETAIL_MAX_CHARS - 1)}…`
      : clean
  }
  const relativePath = (raw: string): string => {
    const root = workspaceRoot.replace(/[\\/]+$/u, '')
    if (raw === root) return '.'
    if (raw.startsWith(`${root}/`) || raw.startsWith(`${root}\\`)) {
      return raw.slice(root.length + 1).replace(/\\/gu, '/')
    }
    return raw
  }

  const executable = stringField(args, 'executable')
  if (executable) {
    const rawArgs = args.args
    const parts = Array.isArray(rawArgs)
      ? rawArgs.filter((part): part is string => typeof part === 'string')
      : []
    return shorten([executable, ...parts].join(' '))
  }
  const rawCommand = args.command
  if (Array.isArray(rawCommand)) {
    const parts = rawCommand.filter((part): part is string => typeof part === 'string')
    if (parts.length > 0) return shorten(parts.join(' '))
  } else if (typeof rawCommand === 'string' && rawCommand.trim().length > 0) {
    return shorten(rawCommand)
  }

  const parts: string[] = []
  const rawPath = stringField(args, 'path')
  if (rawPath) parts.push(relativePath(rawPath))
  const pattern = stringField(args, 'pattern')
  if (pattern) parts.push(pattern)
  const query = stringField(args, 'query')
  if (query) parts.push(query)
  const symbol = stringField(args, 'symbol')
  if (symbol) parts.push(symbol)
  if (parts.length === 0) return undefined
  const detail = shorten(parts.join(' '))
  return detail.length > 0 ? detail : undefined
}

/** 工具失败的人话摘要：脱敏、折叠空白并截断，随 tool.completed 事件供终端显示。 */
function toolErrorFields(error: { code: string; message: string } | undefined): {
  errorCode?: string
  errorMessage?: string
} {
  if (!error) return {}
  const clean = redactSecrets(error.message).text.replace(/\s+/gu, ' ').trim()
  const message = clean.length > 300 ? `${clean.slice(0, 299)}…` : clean
  return message.length > 0
    ? { errorCode: error.code, errorMessage: message }
    : { errorCode: error.code }
}

const COMMAND_OUTPUT_MAX_CHARS = 80

function truncateCommandText(raw: string): string | undefined {
  const clean = redactSecrets(raw).text.replace(/\s+/gu, ' ').trim()
  if (clean.length === 0) return undefined
  return clean.length > COMMAND_OUTPUT_MAX_CHARS
    ? `${clean.slice(0, COMMAND_OUTPUT_MAX_CHARS - 1)}…`
    : clean
}

/** 从 command.run / test.run 的结果里取实际执行的命令（含自动发现的 test.run 命令）。 */
function commandFromResult(output: unknown): string | undefined {
  if (!isRecord(output)) return undefined
  const command = output['command']
  if (Array.isArray(command)) {
    const parts = command.filter((part): part is string => typeof part === 'string')
    if (parts.length > 0) return truncateCommandText(parts.join(' '))
  } else if (typeof command === 'string' && command.trim().length > 0) {
    return truncateCommandText(command)
  }
  const executable = stringField(output, 'executable')
  if (!executable) return undefined
  const rawArgs = output['args']
  const args = Array.isArray(rawArgs)
    ? rawArgs.filter((part): part is string => typeof part === 'string')
    : []
  return truncateCommandText([executable, ...args].join(' '))
}

/**
 * 仓库级全量校验分类。定向命令（带具体文件或目录参数的 vitest / eslint / prettier）
 * 返回 undefined，不参与“反复全量校验”的计数。
 */
export type RepositoryCheckKind = 'lint' | 'test' | 'format' | 'eval' | 'verify'

function repoWideTargets(args: readonly string[]): boolean {
  const targets = args.filter((arg) => !arg.startsWith('-'))
  return targets.length === 0 || targets.some((target) => target === '.' || target === './')
}

function checkKindFromBinary(
  bin: string | undefined,
  args: readonly string[],
): RepositoryCheckKind | undefined {
  const name = bin?.replace(/\\/gu, '/').split('/').pop()
  if (name === 'eslint') return repoWideTargets(args) ? 'lint' : undefined
  if (name === 'prettier') return repoWideTargets(args) ? 'format' : undefined
  if (name === 'vitest' && args[0] === 'run') {
    return args.slice(1).every((arg) => arg.startsWith('-')) ? 'test' : undefined
  }
  return undefined
}

export function repositoryCheckKind(command: string | undefined): RepositoryCheckKind | undefined {
  if (!command) return undefined
  const tokens = command.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  const [executable, ...rest] = tokens
  if (!executable) return undefined
  if (executable === 'pnpm') {
    if (rest[0] === 'exec') return checkKindFromBinary(rest[1], rest.slice(2))
    if (rest[0] === 'test') return 'test'
    if (rest[0] === 'run') {
      const script = rest[1]
      if (!script) return undefined
      switch (script) {
        case 'lint':
        case 'lint:fix':
          return 'lint'
        case 'test':
        case 'test:coverage':
        case 'test:coverage:log':
          return 'test'
        case 'format':
          return 'format'
        case 'eval':
          return 'eval'
        case 'verify':
        case 'test:all':
          return 'verify'
        default:
          return undefined
      }
    }
    return undefined
  }
  if (executable === 'npx') return checkKindFromBinary(rest[0], rest.slice(1))
  return checkKindFromBinary(executable, rest)
}

/**
 * 命令成功时的简短结果摘要（如 `42 tests passed`）。
 * 只读工具结果末尾文本里的常见测试统计行，不把完整输出塞进事件。
 */
function commandResultSummary(output: unknown): string | undefined {
  if (!isRecord(output)) return undefined
  if (output['passed'] === false || output['exitCode'] !== 0) return undefined
  const rawText = stringField(output, 'output')
  if (!rawText) return undefined
  /* eslint-disable-next-line no-control-regex */
  const text = rawText.replace(/\u001b\[[0-9;]*m/gu, '')
  const testsLine = /(?:^|\n)\s*Tests?\s*:?\s*(\d+)\s+passed\b/i.exec(text)
  if (testsLine?.[1]) return `${testsLine[1]} tests passed`
  const nodePassLine = /(?:^|\n)\s*#\s*pass\s+(\d+)\b/i.exec(text)
  if (nodePassLine?.[1]) return `${nodePassLine[1]} tests passed`
  const passingLine = /(?:^|\n)\s*(\d+)\s+passing\b/i.exec(text)
  if (passingLine?.[1]) return `${passingLine[1]} tests passed`
  const filesLine = /(?:^|\n)\s*Test Files\s+(\d+)\s+passed\b/i.exec(text)
  if (filesLine?.[1]) return `${filesLine[1]} test files passed`
  return undefined
}

export async function* runToolBatch(
  rt: LoopRuntime,
  batch: readonly PreparedCall[],
  availableToolNames: ReadonlySet<string>,
): AsyncGenerator<TaskEvent, StageResult, void> {
  const messages = rt.s.messages
  const changedFiles = rt.s.changedFiles
  /* ---- ⑦ 工具执行：本轮所有 tool_use 按序执行 ---- */
  // assistant 消息一次写入全部 tool_use，再逐条执行。提前退出的路径
  // （审批、进度守卫、拒绝上限）要先把未执行的调用补成失败结果，保证配对完整。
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
  // 本批要额外对模型说的话（进度守卫诊断、参数格式提示等）。在结果之后追加成
  // text 块，不能做成 tool_result：一个 tool_use 只能对应一个 tool_result。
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

  // 只读工具并发的边界：只并行连续、risk:"read"、isConcurrencySafe(args) 为真、不产流的调用。
  // - 写操作和命令是屏障，前后都退回串行；
  // - auto 档与显式 ask 规则下不并行，只读调用也可能进审批，先执行再审批会让副作用先发生；
  // - deny 规则不阻止并行，被拒调用作为失败结果回灌，拒绝上限仍在组结束点收口；
  // - 上限 6 条，避免几十个调用同时占满文件描述符和事件表。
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
        const detail = toolCallDetail(item.call.args, rt.task.workspaceRoot)
        yield await rt.sink.emit('tool.started', {
          callId,
          tool: item.call.toolName,
          risk: item.tool.risk,
          ...(detail ? { detail } : {}),
          argsHash: shortHash(stableStringify(item.call.args), 16),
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

      // 每个只读调用各自落定；谁先完成就先发谁的 tool.completed，
      // 不再等整组最慢的那个结束后才一起报完成。
      type ParallelSettlement = {
        index: number
        settled: PromiseSettledResult<ExecutionOutcome>
      }
      const pending = new Map<number, Promise<ParallelSettlement>>()
      parallelGroup.forEach((item, groupIndex) => {
        const execution = rt.deps.executor.execute({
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
        })
        pending.set(
          groupIndex,
          execution.then(
            (value): ParallelSettlement => ({
              index: groupIndex,
              settled: { status: 'fulfilled', value },
            }),
            (reason: unknown): ParallelSettlement => ({
              index: groupIndex,
              settled: { status: 'rejected', reason },
            }),
          ),
        )
      })
      const settled = new Array<PromiseSettledResult<ExecutionOutcome> | undefined>(
        parallelGroup.length,
      )
      const completedEarly = new Set<number>()
      while (pending.size > 0) {
        const finished = await Promise.race(pending.values())
        pending.delete(finished.index)
        settled[finished.index] = finished.settled
        const item = parallelGroup[finished.index]
        if (!item) continue
        if (finished.settled.status === 'fulfilled' && finished.settled.value.kind === 'result') {
          const result = finished.settled.value.result
          yield await rt.sink.emit('tool.completed', {
            callId: item.call.callId,
            tool: result.toolName,
            status: result.status,
            durationMs: result.durationMs,
            ...toolErrorFields(result.error),
            truncated: result.truncated,
          })
          rt.deps.metrics.recordTiming('tool.duration_ms', result.durationMs)
          await rt.deps.store.finishToolCall(item.call.callId, {
            status: toolCallStatusFor(result.status),
            finishedAt: rt.now().toISOString(),
            durationMs: result.durationMs,
            ...(result.error ? { errorCode: result.error.code } : {}),
          })
          completedEarly.add(finished.index)
        }
      }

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
        // 下标来自同一数组的 length，理论上不会缺；显式守卫是为了不写 `!`。
        if (!item) throw new AppError('INVALID_INPUT', 'parallel tool group index out of range')
        const callId = item.call.callId
        const settledItem = settled[g]
        if (!settledItem || settledItem.status === 'rejected') {
          throw settledItem?.reason ?? new Error('parallel tool execution failed')
        }
        const outcome = settledItem.value
        rt.s.usage.toolCalls += 1

        // 已决定停止后，后续 executor 若返回 approval，说明它没有真正执行：
        // 补一条“未执行”，不谎报成功，也不留假的 started 记录。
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
              errorMessage: '前一个工具调用正在等待审批，本次调用未执行',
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
        if (!completedEarly.has(g)) {
          yield await rt.sink.emit('tool.completed', {
            callId,
            tool: result.toolName,
            status: result.status,
            durationMs: result.durationMs,
            ...toolErrorFields(result.error),
            truncated: result.truncated,
          })
          rt.deps.metrics.recordTiming('tool.duration_ms', result.durationMs)
          await rt.deps.store.finishToolCall(callId, {
            status: toolCallStatusFor(result.status),
            finishedAt: rt.now().toISOString(),
            durationMs: result.durationMs,
            ...(result.error ? { errorCode: result.error.code } : {}),
          })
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
          const expiresAt = new Date(control.startedAt.getTime() + 30 * 60_000).toISOString()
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
            expiresAt,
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
          const approvalDetail = toolCallDetail(
            control.outcome.approval.args,
            rt.task.workspaceRoot,
          )
          yield await rt.sink.emit('approval.required', {
            approvalId,
            tool: control.outcome.approval.toolName,
            parameterHash: control.outcome.approval.parameterHash,
            reason: control.outcome.approval.reason,
            ...(approvalDetail ? { detail: approvalDetail } : {}),
            expiresAt,
          })
          rt.deps.metrics.increment('policy.decision.ask')
          // 状态与事件统一交给 finish 在同一事务里落地；这里单独写一次
          // awaiting_approval 会让 finish 因“已是目标状态”拒绝转换，事件就丢了。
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

    // 参数 JSON 解析失败：不执行，回一条可读的错误。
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

    // 工具已注册但不在本轮工具表里：不执行，回一条可读的错误。
    // 完全不存在的工具名交给执行器回 "Unknown tool"，保留 tool.completed 事件与 failed 计数。
    // 两种过滤来源补救动作不同：延迟工具未激活，让模型先 tool_search；
    // 被任务模式或策略过滤，让模型换做法，并计入 rt.s.permissionDenials。
    // 放在 tool.started 之前：没开始执行就不留 started 记录，崩溃恢复时不会把它当成已执行的非幂等调用。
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
      // 只有被模式过滤才算权限拒绝；延迟工具未激活算进去会让交付报告多出不存在的策略拒绝。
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

    const detail = toolCallDetail(call.args, rt.task.workspaceRoot)
    yield await rt.sink.emit('tool.started', {
      callId,
      tool: call.toolName,
      risk: tool?.risk ?? 'read',
      ...(detail ? { detail } : {}),
      argsHash: shortHash(stableStringify(argsRecord), 16),
    })
    const startedAt = rt.now()
    rt.deps.metrics.increment(`tool.invoked`)
    rt.deps.metrics.increment(`tool.${call.toolName}.invoked`)

    // 调用开始前先落一条 started 记录（ADR-2），崩溃恢复靠它判断：
    // 进程被杀时它仍是 started，恢复方据此决定重跑、查证或标记未知（development-guide.md §5）。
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

    // 本次调用自己改了哪些文件，与累计集合分开：进度守卫按每次观测改了哪些文件判断是否反复改动，
    // 传累计集合会让后续只读调用都被算成又改了一次，造成误报。
    const callChangedFiles = new Set<string>()
    // 本次调用改动的前后内容，用于生成 file.changed 的 diff。只放在调用作用域里，
    // 任务级保留会让大文件内容一直留在内存。
    const callChangeDetails = new Map<string, FileChangeDetail>()
    // 命令调用的增量输出缓冲，主循环每 PROGRESS_TICK_MS 合并发出一次。
    // 不逐块 emit：事件要落库，`npm test` 一秒能吐几十块。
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
      // 策略判定的输入要在工具校验之后求值：有些工具在 validate 阶段补全入参
      // （如 test.run 省略 command 时自动发现），用原始 args 判定会让审批与执行对不上（ADR-8）。
      // 执行器把 PreToolUse 钩子放在判定之前，这里的 args 已是钩子改写并重新校验过的。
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

    // 长命令边执行边输出进度（tool.progress）。生成器在 await 期间无法 yield，
    // 所以不直接 await execute()：让执行 Promise 自己跑，主循环最多等一个 tick 就 flush 一次，
    // Promise.race 保证命令结束时立即返回。只有声明 streamsOutput 的工具走这条路径。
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
    // 上游可能抛任意值，统一成 AppError，主循环按 instanceof AppError 分流
    if (execError !== undefined) throw toAppError(execError)
    if (outcome === undefined) {
      throw new AppError('TOOL_FAILED', 'Tool execution finished without returning a result')
    }

    rt.s.usage.toolCalls += 1

    /* ---- ⑦-a 需要审批：存下请求就退出，不阻塞 ---- */
    if (outcome.kind === 'approval') {
      const approvalId = `apr_${sha256(`${rt.options.taskId}:${callId}`).slice(0, 12)}`
      const expiresAt = new Date(startedAt.getTime() + 30 * 60_000).toISOString()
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
        expiresAt,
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
        ...(detail ? { detail } : {}),
        expiresAt,
      })
      rt.deps.metrics.increment('policy.decision.ask')

      // 状态转换交给 finish 原子完成（状态 + 事件同事务）。
      const settled = await rt.finish(
        'awaiting_approval',
        'approval_required',
        outcome.approval.reason,
      )
      if (settled.event) yield settled.event
      return { kind: 'finished', outcome: settled.outcome }
    }

    const result = outcome.result
    const isCommandTool = result.toolName === 'command.run' || result.toolName === 'test.run'
    const command = isCommandTool ? commandFromResult(result.output) : undefined
    const checkKind = isCommandTool ? repositoryCheckKind(command) : undefined
    if (checkKind) {
      const runs = (rt.s.repositoryCheckRuns.get(checkKind) ?? 0) + 1
      rt.s.repositoryCheckRuns.set(checkKind, runs)
      if (runs > 1) {
        batchNotes.push(
          `[validation-pacing] Repository-wide ${checkKind} check has run ${runs} times in this task. ` +
            'During iteration use targeted checks instead: `pnpm exec vitest run <file>`, ' +
            '`pnpm exec eslint <file>`, `pnpm exec prettier <file> --write`. ' +
            'Run repository-wide `pnpm run lint`, `pnpm test`, and `pnpm run eval` once after all edits are complete.',
        )
      }
    }
    const resultSummary =
      isCommandTool && result.status === 'succeeded'
        ? commandResultSummary(result.output)
        : undefined
    yield await rt.sink.emit('tool.completed', {
      callId,
      tool: result.toolName,
      status: result.status,
      durationMs: result.durationMs,
      ...(detail ? { detail } : {}),
      ...(command ? { command } : {}),
      ...(resultSummary ? { resultSummary } : {}),
      ...toolErrorFields(result.error),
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

    // file.changed：事件流里要能中途看到改了哪个文件，不用等到最后。
    // 带增删行数与有界 diff，事件表不装完整 diff。
    for (const file of changedFiles) {
      if (rt.s.emittedChangedFiles.has(file)) continue
      rt.s.emittedChangedFiles.add(file)
      yield await rt.sink.emit('file.changed', fileChangePayload(file, callChangeDetails), callId)
    }

    // 变更范围守卫放在工具执行之后、下一轮之前：等到交付再查，模型已经改完整个仓库，
    // 这里越界就停，用户还能从检查点回退。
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
      // 计划要交回主循环，进检查点和下一轮上下文。
      if (submitted.plan) rt.s.activePlan = submitted.plan
      // 首次提交与后续修订用两种事件，消费端据此区分“范围变了”和“同一份计划在推进”。
      // 两个 emit 各写字面量：tests/shared/event-contract.test.ts 靠扫描字面量确认事件有发送点。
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

    // 累计拒绝到上限是唯一的终止信号，要在这里收口。只回喂给模型的话，它会换个做法再试，
    // 拒绝数继续涨，任务空转；从策略层抛异常则会穿出生成器，任务停在 executing。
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
      // 压成诊断重新规划，避免原地空转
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
 * 只有拿到前后内容才带 diff，拿不到（非本工具写入、跨任务恢复）只报路径。
 * diff 文本先脱敏：改 `.env` 也会走到这里，事件表会被 `--resume` 与审计再次打印。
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
 * `result.output` 是工具自报的结构（unknown），逐字段读取，嵌套计划交给
 * `ExecutionPlanSchema` 校验。字段名变了会退回默认值，不会把半份计划写进检查点。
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
