/**
 * CLI 渲染层：把事件流翻成三种输出格式（usage.md §4 / agent-loop.md §6.3）。
 *
 * - `text`：给人看，一行一事件；
 * - `json`：给脚本看，任务结束时**一个** JSON 对象，带 usage 与 total_cost_usd；
 * - `stream-json`：给流水线看，每个事件一行 JSON，边跑边吐。
 *
 * 关键约束：stdout 上只允许出现这三种输出，**日志与提示一律走 stderr**，
 * 否则 `mod --print ... --output-format json | jq` 会被诊断信息污染到解析失败。
 */

import type {
  BudgetUsage,
  TaskEvent,
  TaskEventPayload,
  TaskEventType,
  TaskWarningPayload,
} from '../shared/contracts'
import type { MetricSnapshot } from '../observability/logger'
import type { LoopOutcome } from '../runtime/loop/index'
import type { PendingApproval } from '../runtime/driver'

export type OutputFormat = 'text' | 'json' | 'stream-json'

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
 * 取出某类事件的载荷。
 *
 * 存储层读回来的 `payload` 是 JSON 列（`unknown`），`switch (event.type)` 只告诉
 * 编译器"事件类型是什么"，不会自动把载荷收窄到对应形状。收窄只允许发生在这一处，
 * 并用 `TaskEventPayloads` 的唯一来源保证分支内字段名与发送端一致。
 */
function payloadOf<K extends TaskEventType>(event: TaskEvent, type: K): TaskEventPayload<K> {
  // switch 已判定类型；再核一次标签，避免将来有人复用此函数却传错类型，
  // 静默读到另一类事件的载荷（那会变成 `undefined` 渲染，比抛错更难查）。
  if (event.type !== type) {
    throw new Error(`event payload mismatch: expected ${type}, got ${event.type}`)
  }
  // 唯一的断言：`TaskEvent.payload` 存的是 `unknown`（事件表要能存任意载荷），
  // 而"这个 type 的载荷是这个形状"由 `TaskEventPayloads` 在编译期保证。
  // 若哪天需要运行时校验，应该给 19 种载荷各配一个 schema，而不是逐处加判断。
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
      return `[工具] ${p.tool} 开始`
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
      /**
       * 只加统计，不加 diff 正文：`--output-format text` 是给人和脚本同时看的，
       * 一屏 diff 会把一个事件行变成几十行，脚本按行解析立刻失败。
       * 要看 diff 走交互式 TUI（它按列宽折叠渲染）。
       */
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
      /**
       * 长命令的增量输出。
       *
       * 刻意**不在** text 格式里逐行打：`npm test` 的输出有几千行，混进状态行会
       * 把终端冲得没法看，而完整结果本来就在 `tool.completed` 与最终答案里。
       * 这条事件留给 stream-json 消费端（编辑器 / CI 需要判断"命令还活着"）。
       */
      return undefined
    case 'agent.message_delta':
      /**
       * 增量正文由 session 直接打到 stdout（它属于结果，不属于状态行），
       * 这里返回 undefined 是为了别的消费端（若复用本函数）不会把它当状态打印。
       */
      return undefined
    case 'task.warning':
      return `[警告] ${describeWarning(payloadOf(event, 'task.warning'))}`
    /**
     * 字段名必须与 `RetryEventPayload` 对齐（`retryDelayMs` / `error`）。
     * 之前这里读的是 `delayMs` / `reason` —— 两个都不存在，
     * 而这条分支又因为事件从未 emit 而永远走不到，所以一直没人发现。
     * 现在载荷有类型，字段名写错会直接编译失败。
     */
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
  /** 被审批挡住时的现场，供调用方决定要不要人工介入。 */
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
  /** 正文已经流式输出过时置 true：只打印改动/验证/用量，不再复读 summary。 */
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
    lines.push(`验证：${outcome.validation.status}`)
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
      `轮次 ${usage.rounds} · 工具调用 ${usage.toolCalls} · tokens ${usage.inputTokens}/${usage.outputTokens} · $${usage.costUsd.toFixed(4)} · ${input.durationMs}ms`,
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
