/**
 * CLI 渲染层：把事件流翻成三种输出格式（usage.md §4 / agent-loop.md §6.3）。
 *
 * - `text`：给人看，一行一事件；
 * - `json`：给脚本看，任务结束时输出一个 JSON 对象，带 usage 与 total_cost_usd；
 * - `stream-json`：给流水线看，每个事件一行 JSON，边跑边输出。
 *
 * stdout 只放这三种输出，日志与提示走 stderr，避免 `| jq` 之类的解析被诊断信息打断。
 */

import type {
  BudgetUsage,
  TaskEvent,
  TaskEventPayload,
  TaskEventType,
  TaskWarningPayload,
  ValidationReport,
} from '../../shared/contracts'
import type { MetricSnapshot } from '../../observability/logger'
import type { LoopOutcome } from '../../runtime/loop/index'
import type { PendingApproval } from '../../runtime/driver'

export type OutputFormat = 'text' | 'json' | 'stream-json'

/** Token 数量的人读格式：大数字收成 k，小数字保持原样，避免 16297/141 那样看不出含义。 */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

/** 输入 / 输出分列标注，避免把累计输入误当成单条消息长度。 */
export function formatUsageTokens(inputTokens: number, outputTokens: number): string {
  return `输入 ${formatTokenCount(inputTokens)} / 输出 ${formatTokenCount(outputTokens)}`
}

/** 验证状态的中文标签；事件与 JSON 仍保留原始枚举。 */
export function validationStatusLabel(status: ValidationReport['status']): string {
  switch (status) {
    case 'passed':
      return '通过'
    case 'failed':
      return '未通过'
    case 'partial':
      return '部分完成'
    case 'not_run':
      return '未执行'
  }
}

export function parseOutputFormat(value: string | undefined): OutputFormat {
  switch (value) {
    case 'json':
    case 'stream-json':
      return value
    case 'text':
    case undefined:
      return 'text'
    default:
      throw new Error(`Unsupported --output-format: ${value}. Expected text | json | stream-json.`)
  }
}

/**
 * 取出某类事件的载荷。`TaskEvent.payload` 是 `unknown`，类型收窄只在这里做，
 * 字段形状由 `TaskEventPayloads` 保证。
 */
function payloadOf<K extends TaskEventType>(event: TaskEvent, type: K): TaskEventPayload<K> {
  // 再核对一次类型标签，传错类型时直接抛错，不要读到别的事件的载荷。
  if (event.type !== type) {
    throw new Error(`event payload mismatch: expected ${type}, got ${event.type}`)
  }
  return event.payload as TaskEventPayload<K>
}

/** 把一条事件渲染成一行人类可读文本；返回 undefined 表示这条不值得占用一行。 */
export function renderEventText(event: TaskEvent): string | undefined {
  switch (event.type) {
    case 'task.status_changed': {
      const p = payloadOf(event, 'task.status_changed')
      const from = p.from ? `${p.from} → ` : ''
      const subtype = p.subtype ? ` (${p.subtype})` : ''
      return `[状态] ${from}${p.to}${subtype}`
    }
    case 'tool.started': {
      const p = payloadOf(event, 'tool.started')
      const detail = p.detail ? ` ${p.detail}` : ''
      return `[工具] ${p.tool}${detail} 开始`
    }
    case 'tool.completed': {
      const p = payloadOf(event, 'tool.completed')
      const ms = p.durationMs ? ` · ${p.durationMs}ms` : ''
      const truncated = p.truncated ? ' · 已截断' : ''
      const err = p.errorCode ? ` · ${p.errorCode}` : ''
      return `[工具] ${p.tool} ${p.status}${ms}${truncated}${err}`
    }
    case 'approval.required': {
      const p = payloadOf(event, 'approval.required')
      return `[审批] ${p.tool} 需要批准：${p.reason}`
    }
    case 'approval.decided': {
      const p = payloadOf(event, 'approval.decided')
      return `[审批] ${p.decision} · ${p.tool} · by ${p.by}`
    }
    case 'approval.expired': {
      const p = payloadOf(event, 'approval.expired')
      return `[审批] 已过期 · ${p.tool} · 截止 ${p.expiresAt}`
    }
    case 'file.changed': {
      const p = payloadOf(event, 'file.changed')
      // 只输出统计，不带 diff 正文，保持一事件一行；diff 在交互式 TUI 里看。
      const stat = p.additions === undefined ? '' : ` · +${p.additions}/-${p.deletions ?? 0}`
      return `[改动] ${p.path}${stat}`
    }
    case 'validation.started': {
      const p = payloadOf(event, 'validation.started')
      return `[验证] 开始：${p.checks.join(', ')}`.trimEnd()
    }
    case 'validation.completed': {
      const p = payloadOf(event, 'validation.completed')
      return `[验证] ${p.status}`
    }
    case 'checkpoint.created': {
      const p = payloadOf(event, 'checkpoint.created')
      return `[检查点] v${p.version}`
    }
    case 'tool.progress':
      // 长命令的增量输出不在 text 格式里逐行打印，只留给 stream-json 消费端。
      return undefined
    case 'agent.message_delta':
      // 增量正文由 session 直接写到 stdout，不作为状态行。
      return undefined
    case 'task.warning':
      return `[警告] ${describeWarning(payloadOf(event, 'task.warning'))}`
    case 'retry.api': {
      const p = payloadOf(event, 'retry.api')
      return `[重试] 第 ${p.attempt}/${p.maxRetries} 次 · 等待 ${p.retryDelayMs}ms · ${p.error}`
    }
    case 'task.plan_ready': {
      const p = payloadOf(event, 'task.plan_ready')
      const file = p.planFilePath ? ` · ${p.planFilePath}` : ''
      return `[计划] 已提交 ${p.steps} 个步骤${file}`
    }
    case 'task.plan_updated': {
      const p = payloadOf(event, 'task.plan_updated')
      const file = p.planFilePath ? ` · ${p.planFilePath}` : ''
      return `[计划] v${p.revision} 已更新 · ${p.done}/${p.steps} 完成${file}`
    }
    case 'task.completed':
      return undefined
    case 'task.failed': {
      const p = payloadOf(event, 'task.failed')
      return `[失败] ${p.code}：${p.message}`
    }
    case 'task.cancelled': {
      const p = payloadOf(event, 'task.cancelled')
      return `[取消] ${p.reason || '已取消'}`
    }
    default:
      return `[${event.type}] ${safeJson(event.payload)}`
  }
}

function describeWarning(payload: TaskWarningPayload): string {
  switch (payload.reason) {
    case 'context_compacted':
      return `上下文已压缩：${payload.beforeTokens} → ${payload.afterTokens} tokens（折叠 ${payload.folded} 条）`
    case 'no_progress':
    case 'no_progress_compressed':
      return '进度守卫触发：连续动作没有产生新进展'
    case 'clarification_required':
      return `模型提问：${payload.question}`
    case 'cancelled':
      return payload.message
    case 'pause_ignored':
    case 'cancel_ignored':
      return `控制请求被忽略（${payload.detail}）`
    case 'output_truncated':
      return `模型输出被截断（第 ${payload.attempt}/${payload.limit} 次续写）`
    case 'stream_interrupted':
      return `流式输出中断：${payload.message}（已恢复 ${payload.recoveredToolCalls} 个工具调用，剩余 ${payload.recoveriesLeft} 次）`
    case 'denial_limit_reached':
      return `审批拒绝次数达到上限（${payload.denials}）`
    case 'validation_failed':
      return `验证未通过（第 ${payload.attempt}/${payload.limit} 轮修复）`
    default:
      return safeJson(payload)
  }
}

/** headless `--output-format json` 的返回体。 */
export interface JsonResult {
  type: 'result'
  subtype: string
  is_error: boolean
  task_id: string
  duration_ms: number
  num_turns: number
  result: string
  total_cost_usd: number
  usage: BudgetUsage
  changed_files: string[]
  permission_denials: Array<{ toolName: string; reason: string }>
  validation?: unknown
  /** 停在审批时的现场，供调用方决定是否人工介入。 */
  pending_approval?: PendingApproval
  metrics: MetricSnapshot
}

export function buildJsonResult(input: {
  taskId: string
  outcome?: LoopOutcome
  durationMs: number
  usage?: BudgetUsage
  metrics: MetricSnapshot
  pendingApproval?: PendingApproval
}): JsonResult {
  const { outcome } = input
  const usage: BudgetUsage = input.usage ?? {
    rounds: 0,
    toolCalls: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    startedAt: 0,
    repairRounds: 0,
  }
  return {
    type: 'result',
    subtype: outcome?.subtype ?? 'error_during_execution',
    is_error: outcome?.subtype !== 'success',
    task_id: input.taskId,
    duration_ms: input.durationMs,
    num_turns: outcome?.turns ?? usage.rounds,
    result: outcome?.summary ?? '',
    total_cost_usd: Number(usage.costUsd.toFixed(6)),
    usage,
    changed_files: outcome?.changedFiles ?? [],
    permission_denials: outcome?.permissionDenials ?? [],
    ...(outcome?.validation ? { validation: outcome.validation } : {}),
    ...(input.pendingApproval ? { pending_approval: input.pendingApproval } : {}),
    metrics: input.metrics,
  }
}

/** 给人看的收尾摘要：改了什么、验证过没、花了多少。 */
export function renderFinalText(input: {
  outcome?: LoopOutcome
  durationMs: number
  usage?: BudgetUsage
  pendingApproval?: PendingApproval
  /** 正文已流式输出时置 true，不再重复打印 summary。 */
  omitSummary?: boolean
}): string {
  const lines: string[] = []
  const { outcome } = input
  if (outcome?.summary && !input.omitSummary) lines.push(outcome.summary)
  if (outcome?.changedFiles.length) {
    lines.push(`改动 ${outcome.changedFiles.length} 个文件：`)
    for (const file of outcome.changedFiles) lines.push(`  - ${file}`)
  }
  if (outcome?.validation) {
    lines.push(`验证：${validationStatusLabel(outcome.validation.status)}`)
    for (const check of outcome.validation.checks) {
      lines.push(
        `  - ${check.id}: ${check.status}${check.exitCode !== undefined ? ` (exit ${check.exitCode})` : ''}`,
      )
    }
  }
  if (outcome?.permissionDenials.length) {
    lines.push('被拒绝的动作：')
    for (const denial of outcome.permissionDenials)
      lines.push(`  - ${denial.toolName}: ${denial.reason}`)
  }
  if (input.pendingApproval) {
    lines.push(`停在审批：${input.pendingApproval.tool}（${input.pendingApproval.approvalId}）`)
    lines.push('用 --resume <task-id> 在交互环境下批准后继续。')
  }
  const usage = input.usage
  if (usage) {
    lines.push(
      `轮次 ${usage.rounds} · 工具调用 ${usage.toolCalls} · tokens ${formatUsageTokens(usage.inputTokens, usage.outputTokens)} · $${usage.costUsd.toFixed(4)} · ${input.durationMs}ms`,
    )
  }
  return lines.join('\n')
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
