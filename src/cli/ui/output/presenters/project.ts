/**
 * 事件 → 显示项的纯投影（CLI 输出规范 §4）。
 *
 * 不触 IO、不读时钟与环境、不修改事件对象、不抛异常：载荷字段一律经运行时守卫读取，
 * 缺失按空串 / 省略处理。P3 起 task.* 行、P4 起 model.* 行已切到规范 §6 的中文词表；
 * 工具 / 审批等其余行仍沿用 P2 文案，由 P5–P6 逐块切换。
 */

import type {
  TaskEvent,
  TaskEventType,
  TransientUiEvent,
  ValidationReport,
} from '../../../../shared/contracts'
import { TASK_EVENT_TYPES } from '../../../../shared/contracts'
import type { DriveResult } from '../../../../runtime/driver'
import { isRecord } from '../../../../shared/guards'
import { formatApprovalReason, formatTaskFailure } from '../formatters/error'
import { safeJson } from '../formatters/json'
import { classifyTool } from '../../tui/task-board'
import type {
  DisplayChannel,
  DisplayItem,
  DisplayItemVariant,
  FinalSummaryView,
  PlanStepView,
  ProjectionContext,
  ProjectionResult,
  TaskPresentationState,
} from './types'
import {
  describeTaskWarning,
  queueReasonLabel,
  taskStatusLabel,
  toolDisplayName,
  truncateDisplayText,
} from './vocabulary'

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(TASK_EVENT_TYPES)

/** `task.status_changed` 在行式输出里单独成行的节点状态（OUT-WORD-2）。 */
const NODE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'awaiting_approval',
  'paused',
  'cancelling',
  'expired',
])

function isTaskEventType(type: string): type is TaskEventType {
  return KNOWN_EVENT_TYPES.has(type)
}

type Fields = Record<string, unknown>

function fieldsOf(value: unknown): Fields {
  return isRecord(value) ? value : {}
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 空串同样视为“没有”，对应旧 presenter 的 `p.detail ? … : ''` 真值判断。 */
function optString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function isValidationStatus(value: unknown): value is ValidationReport['status'] {
  return value === 'passed' || value === 'failed' || value === 'partial' || value === 'not_run'
}

function isToolStatus(value: unknown): value is 'succeeded' | 'failed' | 'timed_out' | 'cancelled' {
  return (
    value === 'succeeded' || value === 'failed' || value === 'timed_out' || value === 'cancelled'
  )
}

function isStepStatus(value: unknown): value is PlanStepView['status'] {
  return value === 'pending' || value === 'in_progress' || value === 'done' || value === 'blocked'
}

function isStepRisk(value: unknown): value is PlanStepView['risk'] {
  return value === 'low' || value === 'medium' || value === 'high'
}

function channelFor(kind: DisplayItemVariant['kind'], ctx: ProjectionContext): DisplayChannel {
  if (kind === 'assistant-delta' || kind === 'assistant-closed') return 'body'
  if (kind === 'plan') return ctx.mode === 'plan' ? 'result' : 'status'
  if (kind === 'final') return 'result'
  return 'status'
}

interface Collector {
  items: DisplayItem[]
  seq: number
  state: TaskPresentationState
  ctx: ProjectionContext
}

function createCollector(state: TaskPresentationState, ctx: ProjectionContext): Collector {
  return { items: [], seq: state.nextDisplaySeq, state, ctx }
}

function push(collector: Collector, body: DisplayItemVariant): void {
  const item: DisplayItem = {
    ...body,
    taskId: collector.state.taskId,
    channel: channelFor(body.kind, collector.ctx),
    displaySeq: collector.seq,
  }
  collector.seq += 1
  collector.items.push(item)
}

/** 助手段未闭合时先产出 `assistant-closed`（OUT-PROJ-6、OUT-ORDER-2）。 */
function closeAssistant(collector: Collector): void {
  if (collector.state.segment !== 'assistant') return
  push(collector, { kind: 'assistant-closed' })
  collector.state = { ...collector.state, segment: 'idle' }
}

function resultOf(
  collector: Collector,
  patch: Partial<TaskPresentationState> = {},
): ProjectionResult {
  return {
    state: { ...collector.state, ...patch, nextDisplaySeq: collector.seq },
    items: collector.items,
  }
}

export function initialPresentationState(taskId: string): TaskPresentationState {
  return {
    taskId,
    segment: 'idle',
    streamedBody: false,
    lastPlanRevision: 0,
    changedFiles: new Map(),
    nextDisplaySeq: 0,
  }
}

function parsePlanSteps(plan: unknown): PlanStepView[] {
  const planFields = fieldsOf(plan)
  const rawSteps = Array.isArray(planFields['steps']) ? planFields['steps'] : []
  const steps: PlanStepView[] = []
  for (const raw of rawSteps) {
    const step = fieldsOf(raw)
    steps.push({
      status: isStepStatus(step['status']) ? step['status'] : 'pending',
      objective: str(step['objective']),
      files: stringList(step['filesLikelyAffected']),
      risk: isStepRisk(step['risk']) ? step['risk'] : 'low',
    })
  }
  return steps
}

function parseValidationCommands(value: unknown): string[][] {
  if (!Array.isArray(value)) return []
  const commands: string[][] = []
  for (const raw of value) {
    const entry = fieldsOf(raw)
    const command = stringList(entry['command'])
    if (command.length > 0) commands.push(command)
  }
  return commands
}

function planItemFields(
  payload: Fields,
  updated: boolean,
): {
  updated: boolean
  revision: number
  summary?: string
  stepCount: number
  steps: readonly PlanStepView[]
  done: number
  blocked: number
  planFilePath: string | null
  requiresApproval: boolean
  validationCommands: readonly (readonly string[])[]
} {
  const planFields = fieldsOf(payload['plan'])
  const summary = optString(planFields['summary'])
  return {
    updated,
    revision: num(payload['revision']),
    ...(summary !== undefined ? { summary } : {}),
    stepCount: num(payload['steps']),
    steps: parsePlanSteps(payload['plan']),
    done: num(payload['done']),
    blocked: num(payload['blocked']),
    planFilePath: typeof payload['planFilePath'] === 'string' ? payload['planFilePath'] : null,
    requiresApproval: bool(planFields['requiresApproval']),
    validationCommands: parseValidationCommands(planFields['validation']),
  }
}

function projectKnown(collector: Collector, event: TaskEvent, type: TaskEventType): void {
  const payload = fieldsOf(event.payload)
  switch (type) {
    case 'task.created': {
      // 标题只记入状态，供 task.started 使用；行式输出不单独占一行（规范 §6）。
      const title = str(payload['title'])
      collector.state = { ...collector.state, title }
      return
    }
    case 'task.queued': {
      if (!collector.ctx.verbose) return
      const reason = str(payload['reason'])
      push(collector, {
        kind: 'status-line',
        label: `${taskStatusLabel('queued')} · ${queueReasonLabel(reason)}`,
      })
      return
    }
    case 'task.started': {
      collector.state = { ...collector.state, segment: 'idle' }
      const title = truncateDisplayText(collector.state.title ?? '', 80)
      push(collector, {
        kind: 'status-line',
        label:
          title.length > 0 ? `任务 ${event.taskId} 开始：${title}` : `任务 ${event.taskId} 开始`,
      })
      return
    }
    case 'task.environment': {
      if (!collector.ctx.verbose) return
      const fingerprint = truncateDisplayText(str(payload['configFingerprint']), 12)
      const model = str(payload['model'])
      push(collector, {
        kind: 'status-line',
        label: `运行指纹 ${fingerprint} · 模型 ${model}`,
      })
      return
    }
    case 'task.paused': {
      push(collector, { kind: 'status-line', label: taskStatusLabel('paused') })
      return
    }
    case 'task.status_changed': {
      const from = str(payload['from'])
      const to = str(payload['to'])
      if (collector.ctx.verbose) {
        const subtype = optString(payload['subtype'])
        const prefix = from ? `${from} → ` : ''
        const suffix = subtype !== undefined ? ` (${subtype})` : ''
        push(collector, { kind: 'status-line', label: `[状态] ${prefix}${to}${suffix}` })
        return
      }
      if (NODE_STATUSES.has(to)) {
        push(collector, { kind: 'status-line', label: taskStatusLabel(to) })
      }
      return
    }
    case 'task.plan_ready':
    case 'task.plan_updated': {
      const fields = planItemFields(payload, type === 'task.plan_updated')
      collector.state = { ...collector.state, lastPlanRevision: fields.revision }
      push(collector, { kind: 'plan', ...fields })
      return
    }
    case 'tool.started': {
      const callId = str(payload['callId'])
      const tool = str(payload['tool'])
      const detail = optString(payload['detail'])
      closeAssistant(collector)
      push(collector, {
        kind: 'tool-started',
        callId,
        tool,
        displayName: toolDisplayName(tool),
        ...(detail !== undefined ? { detail } : {}),
        category: classifyTool(tool),
      })
      collector.state = { ...collector.state, segment: 'tool' }
      return
    }
    case 'tool.progress': {
      push(collector, {
        kind: 'tool-progress',
        callId: str(payload['callId']),
        tool: str(payload['tool']),
        stream: payload['stream'] === 'stderr' ? 'stderr' : 'stdout',
        text: str(payload['text']),
      })
      return
    }
    case 'tool.completed': {
      const callId = str(payload['callId'])
      const tool = str(payload['tool'])
      const detail = optString(payload['detail'])
      const command = optString(payload['command'])
      const resultSummary = optString(payload['resultSummary'])
      const errorCode = optString(payload['errorCode'])
      const errorText = optString(payload['errorMessage'])
      const rawStatus = payload['status']
      push(collector, {
        kind: 'tool-finished',
        callId,
        tool,
        displayName: toolDisplayName(tool),
        ...(detail !== undefined ? { detail } : {}),
        category: classifyTool(tool),
        status: isToolStatus(rawStatus) ? rawStatus : 'failed',
        durationMs: num(payload['durationMs']),
        ...(command !== undefined ? { command } : {}),
        ...(resultSummary !== undefined ? { resultSummary } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(errorText !== undefined ? { errorText } : {}),
        ...(bool(payload['truncated']) ? { truncated: true } : {}),
      })
      return
    }
    case 'model.requested': {
      // 默认不占行（等待 ≥5s 由心跳接替）；--verbose 才打印请求明细（规范 §6）。
      if (!collector.ctx.verbose) return
      const turn = num(payload['turn'])
      const model = str(payload['model'])
      const messages = num(payload['messages'])
      const tools = num(payload['tools'])
      const streaming = bool(payload['streaming']) ? '流式' : '非流式'
      push(collector, {
        kind: 'status-line',
        label: `模型调用 ${turn} 请求：${model} · ${messages} 条上下文 · ${tools} 个工具 · ${streaming}`,
      })
      return
    }
    case 'model.responded': {
      closeAssistant(collector)
      push(collector, {
        kind: 'model-round',
        turn: num(payload['turn']),
        model: str(payload['model']),
        durationMs: num(payload['durationMs']),
        inputTokens: num(payload['inputTokens']),
        outputTokens: num(payload['outputTokens']),
        toolCalls: num(payload['toolCalls']),
        stopReason: str(payload['stopReason']),
      })
      collector.state = { ...collector.state, segment: 'idle' }
      return
    }
    case 'agent.message_delta':
      // 落库的增量只用于审计 / 恢复；正文只由 transient 渲染，避免重复。
      return
    case 'approval.required': {
      const approvalId = str(payload['approvalId'])
      const tool = str(payload['tool'])
      const detail = optString(payload['detail'])
      const rawReason = typeof payload['reason'] === 'string' ? payload['reason'] : undefined
      closeAssistant(collector)
      push(collector, {
        kind: 'approval-requested',
        approvalId,
        tool,
        displayName: toolDisplayName(tool),
        ...(detail !== undefined ? { detail } : {}),
        reasonText: formatApprovalReason(rawReason),
        parameterHash: str(payload['parameterHash']),
      })
      collector.state = { ...collector.state, segment: 'idle' }
      return
    }
    case 'approval.decided': {
      const decision = str(payload['decision'])
      const tool = str(payload['tool'])
      push(collector, {
        kind: 'approval-decided',
        approvalId: str(payload['approvalId']),
        tool,
        displayName: toolDisplayName(tool),
        decision,
        by: str(payload['by']),
        allowed: decision === 'allowed',
      })
      return
    }
    case 'approval.expired': {
      const tool = str(payload['tool'])
      push(collector, {
        kind: 'approval-expired',
        approvalId: str(payload['approvalId']),
        tool,
        displayName: toolDisplayName(tool),
        expiresAt: str(payload['expiresAt']),
      })
      return
    }
    case 'file.changed': {
      const path = str(payload['path'])
      const additions = optNumber(payload['additions'])
      const deletions = optNumber(payload['deletions'])
      push(collector, {
        kind: 'file-changed',
        path,
        ...(additions !== undefined ? { additions } : {}),
        ...(deletions !== undefined ? { deletions } : {}),
      })
      if (path.length > 0) {
        const changed = new Map(collector.state.changedFiles)
        changed.set(path, {
          ...(additions !== undefined ? { additions } : {}),
          ...(deletions !== undefined ? { deletions } : {}),
        })
        collector.state = { ...collector.state, changedFiles: changed }
      }
      return
    }
    case 'validation.started': {
      push(collector, {
        kind: 'validation-started',
        checkIds: stringList(payload['checks']),
      })
      return
    }
    case 'validation.completed': {
      const rawStatus = payload['status']
      push(collector, {
        kind: 'validation-finished',
        status: isValidationStatus(rawStatus) ? rawStatus : 'not_run',
        checks: num(payload['checks']),
        passed: num(payload['passed']),
        failed: num(payload['failed']),
        blocked: num(payload['blocked']),
        skipped: num(payload['skipped']),
        blockedChecks: stringList(payload['blockedChecks']),
      })
      return
    }
    case 'checkpoint.created': {
      push(collector, {
        kind: 'status-line',
        label: `[检查点] v${num(payload['version'])}`,
      })
      return
    }
    case 'task.warning': {
      push(collector, { kind: 'warning', text: describeTaskWarning(event.payload) })
      return
    }
    case 'task.completed': {
      closeAssistant(collector)
      collector.state = { ...collector.state, segment: 'idle' }
      return
    }
    case 'task.failed': {
      const code = str(payload['code'])
      const rawMessage = typeof payload['message'] === 'string' ? payload['message'] : undefined
      const text = formatTaskFailure(code, rawMessage)
      closeAssistant(collector)
      push(collector, {
        kind: 'failure',
        code,
        message: rawMessage ?? '',
        text,
      })
      collector.state = { ...collector.state, segment: 'idle', failure: { code, text } }
      return
    }
    case 'task.cancelled': {
      const reasonText = str(payload['reason'])
      closeAssistant(collector)
      push(collector, { kind: 'cancelled', reasonText })
      collector.state = {
        ...collector.state,
        segment: 'idle',
        cancel: { reasonText },
      }
      return
    }
    case 'retry.api': {
      push(collector, {
        kind: 'retry',
        attempt: num(payload['attempt']),
        maxRetries: num(payload['maxRetries']),
        delayMs: num(payload['retryDelayMs']),
        errorText: str(payload['error']),
      })
      return
    }
    default: {
      // 穷尽性哨兵：TASK_EVENT_TYPES 新增类型而这里漏写分支时，编译会在此报错。
      const exhaustive: never = type
      return projectUnknown(collector, { ...event, type: exhaustive })
    }
  }
}

function projectUnknown(collector: Collector, event: TaskEvent): void {
  let payloadText: string
  try {
    payloadText = safeJson(event.payload)
  } catch {
    payloadText = '[unavailable]'
  }
  push(collector, {
    kind: 'generic',
    eventType: String(event.type),
    payloadText,
  })
}

export function projectEvent(
  state: TaskPresentationState,
  event: TaskEvent,
  ctx: ProjectionContext,
): ProjectionResult {
  const collector = createCollector(state, ctx)
  if (!isTaskEventType(event.type)) {
    projectUnknown(collector, event)
    return resultOf(collector)
  }
  projectKnown(collector, event, event.type)
  return resultOf(collector)
}

export function projectTransient(
  state: TaskPresentationState,
  event: TransientUiEvent,
  ctx: ProjectionContext,
): ProjectionResult {
  const collector = createCollector(state, ctx)
  if (event.type === 'agent.message_delta') {
    const text = str(fieldsOf(event.payload)['text'])
    if (text.length > 0) {
      push(collector, { kind: 'assistant-delta', text })
      collector.state = { ...collector.state, segment: 'assistant', streamedBody: true }
    }
  }
  return resultOf(collector)
}

export function projectFinal(
  state: TaskPresentationState,
  result: DriveResult,
  ctx: ProjectionContext,
): ProjectionResult {
  const collector = createCollector(state, ctx)
  closeAssistant(collector)
  const outcome = result.outcome
  const rawSummary = outcome?.summary
  const summary = typeof rawSummary === 'string' && rawSummary.length > 0 ? rawSummary : undefined
  const outcomeFiles =
    outcome && Array.isArray(outcome.changedFiles) ? [...outcome.changedFiles] : []
  const changedFilePaths = outcomeFiles.length > 0 ? outcomeFiles : [...state.changedFiles.keys()]
  const changedFiles = changedFilePaths.map((path) => {
    const stat = state.changedFiles.get(path)
    return {
      path,
      ...(stat?.additions !== undefined ? { additions: stat.additions } : {}),
      ...(stat?.deletions !== undefined ? { deletions: stat.deletions } : {}),
    }
  })
  const permissionDenials =
    outcome && Array.isArray(outcome.permissionDenials)
      ? outcome.permissionDenials.map((denial) => ({ ...denial }))
      : []
  const view: FinalSummaryView = {
    taskId: state.taskId,
    exitCode: result.exitCode,
    subtype: outcome?.subtype ?? 'error_during_execution',
    mode: ctx.mode,
    ...(summary !== undefined ? { summary } : {}),
    omitSummary: state.streamedBody,
    changedFiles,
    ...(outcome?.validation ? { validation: outcome.validation } : {}),
    permissionDenials,
    ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
    ...(state.failure ? { failure: state.failure } : {}),
    ...(state.cancel ? { cancel: state.cancel } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    durationMs: result.durationMs,
  }
  push(collector, { kind: 'final', view })
  collector.state = { ...collector.state, segment: 'idle' }
  return resultOf(collector)
}
