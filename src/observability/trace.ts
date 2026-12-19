/**
 * Agent Trace 投影（observability-evaluation.md §1）。
 *
 * 把 `task_events` 里的既成事实投影成按 run 切分的步骤时间线。一次任务可能因
 * 等待审批、`--resume` 跑多段：每段以 `task.started` 开始，以终态 / 等待审批 /
 * 暂停收段；没有终态的段是 `running`（任务仍在活动态）或 `incomplete`（进程中断）。
 *
 * 纯函数：只吃 `TaskEvent[]` 与任务的基本信息，不依赖 store / runtime，不写库、
 * 不发事件。事件载荷来自 DB，按 `unknown` 逐字段收窄（见 shared/guards），
 * 字段缺失或类型不对的事件跳过对应副作用，不让单条坏数据打断整条 trace。
 *
 * 隐私口径：只保留摘要、指纹、长度、耗时、token；工具 input/output 原文、
 * `file.changed.diff` 与 `tool.progress` 正文都不进 trace（progress 只计条数）。
 */

import type {
  TaskEvent,
  TaskMode,
  TaskStatus,
  ToolRisk,
  ValidationReport,
} from '../shared/contracts'
import { isRecord, numberField, stringField } from '../shared/guards'

/* ------------------------------------------------------------------ *
 * 对外类型
 * ------------------------------------------------------------------ */

/** 收段原因：任务终态（含 expired）与两种「停在半路等人」的状态。 */
export type ClosedRunStatus = 'success' | 'failed' | 'cancelled' | 'expired' | 'blocked' | 'paused'

/** 一段执行（run attempt）的状态。 */
export type AgentRunStatus = ClosedRunStatus | 'running' | 'incomplete'

export type AgentStepType = 'model' | 'tool' | 'approval' | 'validation' | 'result'

/** 挂在 run 上的告警（`task.warning`），`stepIndex` 指向产生它时最近的一步。 */
export interface TraceWarning {
  reason: string
  timestamp: string
  /** 告警自带的人话说明：diagnosis / question / message，原样保留。 */
  detail?: string
  stepIndex?: number
}

/** `file.changed` 的轻量形态：只留路径与增删行数，不带 diff 文本。 */
export interface ChangedFile {
  path: string
  additions?: number
  deletions?: number
}

export type ModelStepStatus = 'succeeded' | 'incomplete'

export interface ModelStep {
  type: 'model'
  index: number
  startedAt: string
  durationMs: number
  status: ModelStepStatus
  /** 模型轮次（任务内递增，跨 resume 不归零）；载荷缺字段时为 null。 */
  turn: number | null
  model: string | null
  /** 本次请求的上下文规模：消息条数与工具数。 */
  messages?: number
  tools?: number
  /** 后端是否声明了流式能力（`model.requested.streaming`）。 */
  streaming?: boolean
  inputTokens?: number
  outputTokens?: number
  toolCalls?: number
  stopReason?: string
  /** 本次是否真的走了流式（`model.responded.streamed`）。 */
  streamed?: boolean
  /** 等待响应期间的退避重试次数（`retry.api`）。 */
  retries: number
  /** 本次落库的助手正文增量字符数（`agent.message_delta` 之和）。 */
  outputChars: number
}

export type ToolStepStatus = 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'incomplete'

export interface ToolStep {
  type: 'tool'
  index: number
  callId: string
  tool: string
  risk?: ToolRisk
  detail?: string
  /** 入参短指纹（`tool.started.argsHash`）；旧事件流没有该字段。 */
  argsHash?: string
  startedAt: string
  durationMs: number
  status: ToolStepStatus
  errorCode?: string
  errorMessage?: string
  command?: string
  resultSummary?: string
  truncated?: boolean
  /** 折叠进来的 `tool.progress` 条数；进度正文不保留。 */
  progressChunks: number
  /** 该调用经 `file.changed` 上报的改动文件（父子关系由 `parentCallId` 给出）。 */
  changedFiles?: ChangedFile[]
}

export interface ApprovalStep {
  type: 'approval'
  index: number
  approvalId: string
  tool: string
  detail?: string
  parameterHash: string
  reason: string
  startedAt: string
  /** 等审批的墙钟时间；尚未有结果时为 0。 */
  durationMs: number
  expiresAt?: string
  decision?: 'allowed' | 'denied' | 'expired'
  decidedBy?: string
  decidedAt?: string
}

export type ValidationStepStatus = ValidationReport['status'] | 'incomplete'

export interface ValidationStep {
  type: 'validation'
  index: number
  startedAt: string
  durationMs: number
  status: ValidationStepStatus
  checks: string[]
  passed?: number
  failed?: number
  blocked?: number
  skipped?: number
  blockedChecks?: string[]
}

export interface ResultStep {
  type: 'result'
  index: number
  startedAt: string
  durationMs: number
  status: ClosedRunStatus
  subtype?: string
  summary?: string
  errorCode?: string
  errorMessage?: string
  diagnosis?: string
  validationStatus?: string
  changedFiles?: string[]
  turns?: number
}

export type AgentStep = ModelStep | ToolStep | ApprovalStep | ValidationStep | ResultStep

export interface RunSummary {
  steps: number
  modelCalls: number
  toolCalls: number
  /** 非 `succeeded` 的调用数，含未闭合（`incomplete`）的调用。 */
  toolFailures: number
  approvalCount: number
  approvalWaitMs: number
  inputTokens: number
  outputTokens: number
  warnings: number
  checkpoints: number
  changedFiles: number
  durationMs: number
}

/** 一段执行的 trace，字段对应 Raindrop 式 AgentTrace 的单次运行视图。 */
export interface AgentTrace {
  /** `${taskId}:run-${attempt}`，attempt 从 1 开始。 */
  runId: string
  taskId: string
  attempt: number
  model: string | null
  /** 本段 run 启动时的运行指纹（`task.environment.configFingerprint`）；旧事件流没有该字段。 */
  configFingerprint?: string
  /** 本段 run 的静态系统提示词指纹（`task.environment.promptVersion`）；旧事件流没有该字段。 */
  promptVersion?: string
  startedAt: string
  /** 收段时刻；未闭合的 run 没有该字段。 */
  finishedAt?: string
  durationMs: number
  status: AgentRunStatus
  steps: AgentStep[]
  warnings: TraceWarning[]
  summary: RunSummary
}

export interface TaskTraceTotals {
  runs: number
  steps: number
  modelCalls: number
  toolCalls: number
  toolFailures: number
  inputTokens: number
  outputTokens: number
  approvalWaitMs: number
  warnings: number
  durationMs: number
}

/** 投影只需要任务的基本字段；`TaskState` 结构上直接可传。 */
export interface TraceTaskInfo {
  id: string
  title?: string
  mode?: TaskMode
  /** 用于判断未闭合的 run 是仍在跑还是已被中断。 */
  status?: TaskStatus
}

export interface TaskTrace {
  taskId: string
  title?: string
  mode?: TaskMode
  /** 首个出现的模型名；没有模型调用时为 null。 */
  model: string | null
  /** 最后一个带指纹的 run 的运行指纹与提示词指纹（旧事件流没有）。 */
  configFingerprint?: string
  promptVersion?: string
  runs: AgentTrace[]
  totals: TaskTraceTotals
}

/* ------------------------------------------------------------------ *
 * 字段收窄（事件载荷来自 DB，按 unknown 处理）
 * ------------------------------------------------------------------ */

function boolField(value: unknown, key: string): boolean | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'boolean' ? field : undefined
}

function stringArrayField(value: unknown, key: string): string[] | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  if (!Array.isArray(field)) return undefined
  return field.filter((item): item is string => typeof item === 'string')
}

function readToolRisk(value: string | undefined): ToolRisk | undefined {
  if (
    value === 'read' ||
    value === 'workspace_write' ||
    value === 'command' ||
    value === 'external_side_effect'
  ) {
    return value
  }
  return undefined
}

function readToolCompletedStatus(
  value: string | undefined,
): Exclude<ToolStepStatus, 'incomplete'> | undefined {
  if (
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'timed_out' ||
    value === 'cancelled'
  ) {
    return value
  }
  return undefined
}

function readValidationStatus(value: string | undefined): ValidationReport['status'] | undefined {
  if (value === 'passed' || value === 'failed' || value === 'partial' || value === 'not_run') {
    return value
  }
  return undefined
}

function readApprovalDecision(value: string | undefined): 'allowed' | 'denied' | undefined {
  if (value === 'allowed' || value === 'denied') return value
  return undefined
}

function readTaskMode(value: string | undefined): TaskMode | undefined {
  if (value === 'ask' || value === 'plan' || value === 'edit' || value === 'autopilot') return value
  return undefined
}

/** `task.status_changed.to` → 收段状态；中间态（exploring / validating 等）不算收段。 */
function closeStatusFor(to: string | undefined): ClosedRunStatus | undefined {
  switch (to) {
    case 'completed':
      return 'success'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'expired':
      return 'expired'
    case 'awaiting_approval':
      return 'blocked'
    case 'paused':
      return 'paused'
    case undefined:
    default:
      return undefined
  }
}

const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'initializing',
  'exploring',
  'planning',
  'executing',
  'validating',
  'repairing',
  'cancelling',
]

function isActiveTaskStatus(status: TaskStatus | undefined): boolean {
  return status !== undefined && ACTIVE_TASK_STATUSES.includes(status)
}

/** `task.warning` 的人话字段：diagnosis / question / message 三者取其一。 */
function warningDetail(payload: unknown): string | undefined {
  return (
    stringField(payload, 'diagnosis') ??
    stringField(payload, 'question') ??
    stringField(payload, 'message')
  )
}

/* ------------------------------------------------------------------ *
 * 时间计算
 * ------------------------------------------------------------------ */

function elapsedMs(startedAt: string, endedAt: string): number {
  const start = Date.parse(startedAt)
  const end = Date.parse(endedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, end - start)
}

/* ------------------------------------------------------------------ *
 * 投影内部状态
 * ------------------------------------------------------------------ */

interface ResultDraft {
  closedStatus: 'success' | 'failed'
  timestamp: string
  subtype?: string
  summary?: string
  errorCode?: string
  errorMessage?: string
  diagnosis?: string
  validationStatus?: string
  changedFiles?: string[]
  turns?: number
}

interface RunBuilder {
  attempt: number
  startedAt: string
  configFingerprint?: string
  promptVersion?: string
  finishedAt?: string
  closedStatus?: ClosedRunStatus
  /** 被下一次 `task.started` 顶掉（进程中断后恢复）：没有收段事件。 */
  abandoned?: boolean
  steps: AgentStep[]
  warnings: TraceWarning[]
  pendingModel?: ModelStep
  lastModel?: ModelStep
  pendingTools: Map<string, ToolStep>
  toolByCallId: Map<string, ToolStep>
  pendingValidation?: ValidationStep
  resultDraft?: ResultDraft
  checkpoints: number
  /** run 内最后一条相关事件的时间，用来估算未闭合 run 的 durationMs。 */
  lastEventAt: string
  filesChanged: Set<string>
}

function createRunBuilder(attempt: number, timestamp: string): RunBuilder {
  return {
    attempt,
    startedAt: timestamp,
    steps: [],
    warnings: [],
    pendingTools: new Map(),
    toolByCallId: new Map(),
    checkpoints: 0,
    lastEventAt: timestamp,
    filesChanged: new Set(),
  }
}

/** 未收到 `model.responded` 的模型步按中断收尾，耗时算到收段时刻。 */
function settlePendingModel(run: RunBuilder, timestamp: string): void {
  if (run.pendingModel === undefined) return
  run.pendingModel.durationMs = elapsedMs(run.pendingModel.startedAt, timestamp)
  delete run.pendingModel
}

function closeRun(
  run: RunBuilder,
  status: ClosedRunStatus,
  timestamp: string,
  subtype: string | undefined,
): void {
  if (run.closedStatus !== undefined) return
  settlePendingModel(run, timestamp)
  delete run.pendingValidation

  const draft = run.resultDraft
  const resolvedSubtype = subtype ?? draft?.subtype
  const result: ResultStep = {
    type: 'result',
    index: run.steps.length,
    startedAt: run.startedAt,
    durationMs: elapsedMs(run.startedAt, timestamp),
    status,
    ...(resolvedSubtype !== undefined ? { subtype: resolvedSubtype } : {}),
    ...(draft?.summary !== undefined ? { summary: draft.summary } : {}),
    ...(draft?.errorCode !== undefined ? { errorCode: draft.errorCode } : {}),
    ...(draft?.errorMessage !== undefined ? { errorMessage: draft.errorMessage } : {}),
    ...(draft?.diagnosis !== undefined ? { diagnosis: draft.diagnosis } : {}),
    ...(draft?.validationStatus !== undefined ? { validationStatus: draft.validationStatus } : {}),
    ...(draft?.changedFiles !== undefined ? { changedFiles: draft.changedFiles } : {}),
    ...(draft?.turns !== undefined ? { turns: draft.turns } : {}),
  }
  run.steps.push(result)
  run.closedStatus = status
  run.finishedAt = timestamp
  run.lastEventAt = timestamp
}

function abandonRun(run: RunBuilder, timestamp: string): void {
  if (run.closedStatus !== undefined) return
  settlePendingModel(run, timestamp)
  delete run.pendingValidation
  run.abandoned = true
  run.finishedAt = timestamp
  run.lastEventAt = timestamp
}

function summarizeSteps(
  steps: readonly AgentStep[],
): Pick<
  RunSummary,
  | 'steps'
  | 'modelCalls'
  | 'toolCalls'
  | 'toolFailures'
  | 'approvalCount'
  | 'approvalWaitMs'
  | 'inputTokens'
  | 'outputTokens'
> {
  let modelCalls = 0
  let toolCalls = 0
  let toolFailures = 0
  let approvalCount = 0
  let approvalWaitMs = 0
  let inputTokens = 0
  let outputTokens = 0

  for (const step of steps) {
    switch (step.type) {
      case 'model':
        modelCalls += 1
        inputTokens += step.inputTokens ?? 0
        outputTokens += step.outputTokens ?? 0
        break
      case 'tool':
        toolCalls += 1
        if (step.status !== 'succeeded') toolFailures += 1
        break
      case 'approval':
        approvalCount += 1
        approvalWaitMs += step.durationMs
        break
      case 'validation':
      case 'result':
        break
    }
  }
  return {
    steps: steps.length,
    modelCalls,
    toolCalls,
    toolFailures,
    approvalCount,
    approvalWaitMs,
    inputTokens,
    outputTokens,
  }
}

function toAgentTrace(taskId: string, run: RunBuilder, task: TraceTaskInfo): AgentTrace {
  let status: AgentRunStatus
  if (run.closedStatus !== undefined) status = run.closedStatus
  else if (run.abandoned === true) status = 'incomplete'
  else status = isActiveTaskStatus(task.status) ? 'running' : 'incomplete'

  const durationMs =
    run.finishedAt !== undefined
      ? elapsedMs(run.startedAt, run.finishedAt)
      : elapsedMs(run.startedAt, run.lastEventAt)

  const modelStep = run.steps.find(
    (step): step is ModelStep => step.type === 'model' && step.model !== null,
  )
  const summary: RunSummary = {
    ...summarizeSteps(run.steps),
    warnings: run.warnings.length,
    checkpoints: run.checkpoints,
    changedFiles: run.filesChanged.size,
    durationMs,
  }
  return {
    runId: `${taskId}:run-${run.attempt}`,
    taskId,
    attempt: run.attempt,
    model: modelStep?.model ?? null,
    ...(run.configFingerprint !== undefined ? { configFingerprint: run.configFingerprint } : {}),
    ...(run.promptVersion !== undefined ? { promptVersion: run.promptVersion } : {}),
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    durationMs,
    status,
    steps: run.steps,
    warnings: run.warnings,
    summary,
  }
}

/* ------------------------------------------------------------------ *
 * 投影入口
 * ------------------------------------------------------------------ */

/**
 * 把一次任务的全部事件投影为按 run 切分的 Trace。
 *
 * 事件按 `seq` 重排后再处理，调用方不必保证入参顺序。不修改入参数组与事件对象。
 */
export function buildTaskTrace(task: TraceTaskInfo, events: readonly TaskEvent[]): TaskTrace {
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  const runs: RunBuilder[] = []
  const approvals = new Map<string, ApprovalStep>()

  let current: RunBuilder | undefined
  let createdTitle: string | undefined
  let createdMode: TaskMode | undefined

  const ensureRun = (timestamp: string): RunBuilder => {
    if (current !== undefined) {
      current.lastEventAt = timestamp
      return current
    }
    const run = createRunBuilder(runs.length + 1, timestamp)
    runs.push(run)
    current = run
    return run
  }

  for (const event of ordered) {
    const payload = event.payload

    switch (event.type) {
      case 'task.created': {
        if (createdTitle === undefined) createdTitle = stringField(payload, 'title')
        if (createdMode === undefined) createdMode = readTaskMode(stringField(payload, 'mode'))
        break
      }

      case 'task.started': {
        // 上一段还开着说明它被中断后没有收段事件，按 incomplete 截断。
        if (current !== undefined) abandonRun(current, event.timestamp)
        const run = createRunBuilder(runs.length + 1, event.timestamp)
        runs.push(run)
        current = run
        break
      }

      case 'task.environment': {
        // 每段 run 启动时紧跟在 task.started 之后的一条；只取两个短指纹进 trace，
        // 完整明细留在事件表里按需查。
        if (current === undefined) break
        const configFingerprint = stringField(payload, 'configFingerprint')
        if (configFingerprint !== undefined) current.configFingerprint = configFingerprint
        const promptVersion = stringField(payload, 'promptVersion')
        if (promptVersion !== undefined) current.promptVersion = promptVersion
        break
      }

      case 'task.status_changed': {
        const closed = closeStatusFor(stringField(payload, 'to'))
        if (closed === undefined || current === undefined) break
        const run = current
        closeRun(run, closed, event.timestamp, stringField(payload, 'subtype'))
        current = undefined
        break
      }

      case 'model.requested': {
        const run = ensureRun(event.timestamp)
        // 同一段里前一次请求没有 responded：按中断收尾，不丢步。
        settlePendingModel(run, event.timestamp)
        const turn = numberField(payload, 'turn')
        const model = stringField(payload, 'model')
        const messages = numberField(payload, 'messages')
        const tools = numberField(payload, 'tools')
        const streaming = boolField(payload, 'streaming')
        const step: ModelStep = {
          type: 'model',
          index: run.steps.length,
          startedAt: event.timestamp,
          durationMs: 0,
          status: 'incomplete',
          turn: turn ?? null,
          model: model ?? null,
          retries: 0,
          outputChars: 0,
          ...(messages !== undefined ? { messages } : {}),
          ...(tools !== undefined ? { tools } : {}),
          ...(streaming !== undefined ? { streaming } : {}),
        }
        run.steps.push(step)
        run.pendingModel = step
        run.lastModel = step
        break
      }

      case 'retry.api': {
        if (current === undefined) break
        // 非流式路径会把退避事件缓冲到 model.responded 之后再补发，所以先看 pending 再看 lastModel。
        const target = current.pendingModel ?? current.lastModel
        if (target !== undefined) target.retries += 1
        current.lastEventAt = event.timestamp
        break
      }

      case 'agent.message_delta': {
        if (current === undefined) break
        const text = stringField(payload, 'text')
        const target = current.pendingModel ?? current.lastModel
        if (text !== undefined && target !== undefined) target.outputChars += text.length
        current.lastEventAt = event.timestamp
        break
      }

      case 'model.responded': {
        const run = ensureRun(event.timestamp)
        let step = run.pendingModel
        if (step === undefined) {
          // 缺 model.requested 的残缺事件：补一条步，不丢 token 与耗时。
          step = {
            type: 'model',
            index: run.steps.length,
            startedAt: event.timestamp,
            durationMs: 0,
            status: 'incomplete',
            turn: null,
            model: null,
            retries: 0,
            outputChars: 0,
          }
          run.steps.push(step)
        }
        const duration = numberField(payload, 'durationMs')
        step.durationMs =
          duration !== undefined && duration >= 0
            ? duration
            : elapsedMs(step.startedAt, event.timestamp)
        step.status = 'succeeded'
        const turn = numberField(payload, 'turn')
        if (turn !== undefined) step.turn = turn
        const model = stringField(payload, 'model')
        if (model !== undefined) step.model = model
        const inputTokens = numberField(payload, 'inputTokens')
        if (inputTokens !== undefined) step.inputTokens = inputTokens
        const outputTokens = numberField(payload, 'outputTokens')
        if (outputTokens !== undefined) step.outputTokens = outputTokens
        const toolCalls = numberField(payload, 'toolCalls')
        if (toolCalls !== undefined) step.toolCalls = toolCalls
        const stopReason = stringField(payload, 'stopReason')
        if (stopReason !== undefined) step.stopReason = stopReason
        const streamed = boolField(payload, 'streamed')
        if (streamed !== undefined) step.streamed = streamed
        run.lastModel = step
        delete run.pendingModel
        break
      }

      case 'tool.started': {
        const run = ensureRun(event.timestamp)
        const callId = stringField(payload, 'callId')
        if (callId === undefined) break
        const risk = readToolRisk(stringField(payload, 'risk'))
        const detail = stringField(payload, 'detail')
        const argsHash = stringField(payload, 'argsHash')
        const step: ToolStep = {
          type: 'tool',
          index: run.steps.length,
          callId,
          tool: stringField(payload, 'tool') ?? 'unknown',
          startedAt: event.timestamp,
          durationMs: 0,
          status: 'incomplete',
          progressChunks: 0,
          ...(risk !== undefined ? { risk } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(argsHash !== undefined ? { argsHash } : {}),
        }
        run.steps.push(step)
        run.pendingTools.set(callId, step)
        run.toolByCallId.set(callId, step)
        break
      }

      case 'tool.progress': {
        if (current === undefined) break
        const callId = stringField(payload, 'callId')
        if (callId === undefined) break
        const step = current.pendingTools.get(callId) ?? current.toolByCallId.get(callId)
        if (step !== undefined) step.progressChunks += 1
        current.lastEventAt = event.timestamp
        break
      }

      case 'tool.completed': {
        const run = ensureRun(event.timestamp)
        const callId = stringField(payload, 'callId')
        if (callId === undefined) break
        const tool = stringField(payload, 'tool')
        let step = run.pendingTools.get(callId) ?? run.toolByCallId.get(callId)
        if (step === undefined) {
          // 缺 tool.started 的残缺事件：补一条步，保证耗时与失败原因还在。
          step = {
            type: 'tool',
            index: run.steps.length,
            callId,
            tool: tool ?? 'unknown',
            startedAt: event.timestamp,
            durationMs: 0,
            status: 'incomplete',
            progressChunks: 0,
          }
          run.steps.push(step)
          run.toolByCallId.set(callId, step)
        }
        const status = readToolCompletedStatus(stringField(payload, 'status'))
        if (status !== undefined) step.status = status
        const duration = numberField(payload, 'durationMs')
        step.durationMs =
          duration !== undefined && duration >= 0
            ? duration
            : elapsedMs(step.startedAt, event.timestamp)
        if (tool !== undefined) step.tool = tool
        const detail = stringField(payload, 'detail')
        if (detail !== undefined) step.detail = detail
        const errorCode = stringField(payload, 'errorCode')
        if (errorCode !== undefined) step.errorCode = errorCode
        const errorMessage = stringField(payload, 'errorMessage')
        if (errorMessage !== undefined) step.errorMessage = errorMessage
        const command = stringField(payload, 'command')
        if (command !== undefined) step.command = command
        const resultSummary = stringField(payload, 'resultSummary')
        if (resultSummary !== undefined) step.resultSummary = resultSummary
        const truncated = boolField(payload, 'truncated')
        if (truncated !== undefined) step.truncated = truncated
        run.pendingTools.delete(callId)
        break
      }

      case 'file.changed': {
        if (current === undefined) break
        const path = stringField(payload, 'path')
        if (path === undefined) break
        current.filesChanged.add(path)
        const additions = numberField(payload, 'additions')
        const deletions = numberField(payload, 'deletions')
        const parentTool =
          event.parentCallId !== null ? current.toolByCallId.get(event.parentCallId) : undefined
        if (parentTool !== undefined) {
          const entry: ChangedFile = {
            path,
            ...(additions !== undefined ? { additions } : {}),
            ...(deletions !== undefined ? { deletions } : {}),
          }
          parentTool.changedFiles = [...(parentTool.changedFiles ?? []), entry]
        }
        current.lastEventAt = event.timestamp
        break
      }

      case 'approval.required': {
        const run = ensureRun(event.timestamp)
        const approvalId = stringField(payload, 'approvalId')
        if (approvalId === undefined) break
        const detail = stringField(payload, 'detail')
        const expiresAt = stringField(payload, 'expiresAt')
        const step: ApprovalStep = {
          type: 'approval',
          index: run.steps.length,
          approvalId,
          tool: stringField(payload, 'tool') ?? 'unknown',
          parameterHash: stringField(payload, 'parameterHash') ?? '',
          reason: stringField(payload, 'reason') ?? '',
          startedAt: event.timestamp,
          durationMs: 0,
          ...(detail !== undefined ? { detail } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        }
        run.steps.push(step)
        approvals.set(approvalId, step)
        break
      }

      case 'approval.decided': {
        // 决策发生在两段 run 之间（run 已因 awaiting_approval 收段），按 approvalId 回填。
        const approvalId = stringField(payload, 'approvalId')
        const step = approvalId !== undefined ? approvals.get(approvalId) : undefined
        if (step === undefined) break
        const decision = readApprovalDecision(stringField(payload, 'decision'))
        if (decision !== undefined) step.decision = decision
        const by = stringField(payload, 'by')
        if (by !== undefined) step.decidedBy = by
        step.decidedAt = event.timestamp
        step.durationMs = elapsedMs(step.startedAt, event.timestamp)
        break
      }

      case 'approval.expired': {
        const approvalId = stringField(payload, 'approvalId')
        const step = approvalId !== undefined ? approvals.get(approvalId) : undefined
        if (step === undefined || step.decision !== undefined) break
        step.decision = 'expired'
        step.decidedAt = event.timestamp
        step.durationMs = elapsedMs(step.startedAt, event.timestamp)
        break
      }

      case 'validation.started': {
        const run = ensureRun(event.timestamp)
        const step: ValidationStep = {
          type: 'validation',
          index: run.steps.length,
          startedAt: event.timestamp,
          durationMs: 0,
          status: 'incomplete',
          checks: stringArrayField(payload, 'checks') ?? [],
        }
        run.steps.push(step)
        run.pendingValidation = step
        break
      }

      case 'validation.completed': {
        if (current === undefined) break
        let step = current.pendingValidation
        if (step === undefined) {
          step = {
            type: 'validation',
            index: current.steps.length,
            startedAt: event.timestamp,
            durationMs: 0,
            status: 'incomplete',
            checks: [],
          }
          current.steps.push(step)
        }
        const status = readValidationStatus(stringField(payload, 'status'))
        if (status !== undefined) step.status = status
        step.durationMs = elapsedMs(step.startedAt, event.timestamp)
        const passed = numberField(payload, 'passed')
        if (passed !== undefined) step.passed = passed
        const failed = numberField(payload, 'failed')
        if (failed !== undefined) step.failed = failed
        const blocked = numberField(payload, 'blocked')
        if (blocked !== undefined) step.blocked = blocked
        const skipped = numberField(payload, 'skipped')
        if (skipped !== undefined) step.skipped = skipped
        const blockedChecks = stringArrayField(payload, 'blockedChecks')
        if (blockedChecks !== undefined) step.blockedChecks = blockedChecks
        delete current.pendingValidation
        current.lastEventAt = event.timestamp
        break
      }

      case 'checkpoint.created': {
        if (current === undefined) break
        current.checkpoints += 1
        current.lastEventAt = event.timestamp
        break
      }

      case 'task.warning': {
        if (current === undefined) break
        const reason = stringField(payload, 'reason')
        if (reason === undefined) break
        const detail = warningDetail(payload)
        const lastStep = current.steps[current.steps.length - 1]
        const warning: TraceWarning = {
          reason,
          timestamp: event.timestamp,
          ...(detail !== undefined ? { detail } : {}),
          ...(lastStep !== undefined ? { stepIndex: lastStep.index } : {}),
        }
        current.warnings.push(warning)
        current.lastEventAt = event.timestamp
        break
      }

      case 'task.completed': {
        const run = ensureRun(event.timestamp)
        const subtype = stringField(payload, 'subtype')
        const summary = stringField(payload, 'summary')
        const validationStatus = stringField(payload, 'validationStatus')
        const changedFiles = stringArrayField(payload, 'changedFiles')
        const turns = numberField(payload, 'turns')
        run.resultDraft = {
          closedStatus: 'success',
          timestamp: event.timestamp,
          ...(subtype !== undefined ? { subtype } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(validationStatus !== undefined ? { validationStatus } : {}),
          ...(changedFiles !== undefined ? { changedFiles } : {}),
          ...(turns !== undefined ? { turns } : {}),
        }
        break
      }

      case 'task.failed': {
        const run = ensureRun(event.timestamp)
        const code = stringField(payload, 'code')
        const message = stringField(payload, 'message')
        const diagnosis = stringField(payload, 'diagnosis')
        run.resultDraft = {
          closedStatus: 'failed',
          timestamp: event.timestamp,
          ...(code !== undefined ? { errorCode: code } : {}),
          ...(message !== undefined ? { errorMessage: message } : {}),
          ...(diagnosis !== undefined ? { diagnosis } : {}),
        }
        break
      }

      default:
        // task.created / queued / paused / cancelled（取消请求）/ plan_* 等不产生步骤。
        break
    }
  }

  // 收尾：看过 task.completed / task.failed 却没有终态 status_changed 的 run，
  // 按结果草稿收段；仍开着的 run 保留为 running / incomplete。
  for (const run of runs) {
    if (run.closedStatus === undefined && run.abandoned !== true && run.resultDraft !== undefined) {
      closeRun(
        run,
        run.resultDraft.closedStatus,
        run.resultDraft.timestamp,
        run.resultDraft.subtype,
      )
    }
    if (run.closedStatus === undefined) {
      settlePendingModel(run, run.lastEventAt)
      delete run.pendingValidation
    }
  }

  const agentRuns = runs.map((run) => toAgentTrace(task.id, run, task))
  const totals: TaskTraceTotals = {
    runs: agentRuns.length,
    steps: 0,
    modelCalls: 0,
    toolCalls: 0,
    toolFailures: 0,
    inputTokens: 0,
    outputTokens: 0,
    approvalWaitMs: 0,
    warnings: 0,
    durationMs: 0,
  }
  for (const run of agentRuns) {
    totals.steps += run.summary.steps
    totals.modelCalls += run.summary.modelCalls
    totals.toolCalls += run.summary.toolCalls
    totals.toolFailures += run.summary.toolFailures
    totals.inputTokens += run.summary.inputTokens
    totals.outputTokens += run.summary.outputTokens
    totals.approvalWaitMs += run.summary.approvalWaitMs
    totals.warnings += run.summary.warnings
    totals.durationMs += run.summary.durationMs
  }

  const title = task.title ?? createdTitle
  const mode = task.mode ?? createdMode
  const model = agentRuns.find((run) => run.model !== null)?.model ?? null
  const fingerprinted = [...agentRuns].reverse().find((run) => run.configFingerprint !== undefined)
  const lastPrompt = [...agentRuns].reverse().find((run) => run.promptVersion !== undefined)

  return {
    taskId: task.id,
    ...(title !== undefined ? { title } : {}),
    ...(mode !== undefined ? { mode } : {}),
    model,
    ...(fingerprinted?.configFingerprint !== undefined
      ? { configFingerprint: fingerprinted.configFingerprint }
      : {}),
    ...(lastPrompt?.promptVersion !== undefined ? { promptVersion: lastPrompt.promptVersion } : {}),
    runs: agentRuns,
    totals,
  }
}
