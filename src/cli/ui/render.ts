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

/**
 * 工具失败的人话说明（含怎么修复）。终端不该只甩一个错误码给用户看；
 * 错误码仍保留在末尾用于查日志，但主句要说清发生了什么、下一步怎么办。
 */
export function formatToolFailure(code: string | undefined, message?: string): string {
  const clean = message?.replace(/\s+/gu, ' ').trim() ?? ''
  if (code === 'INVALID_INPUT') {
    if (/Not in plan mode and this task has no plan yet/i.test(clean)) {
      return '当前不在计划模式，也还没有已提交的计划；请先调用 plan.enter_plan_mode 再提交'
    }
    if (/Duplicate step id/i.test(clean)) return `计划步骤 id 重复：${clean}`
    if (/depends on unknown step/i.test(clean)) return `计划步骤依赖了不存在的 id：${clean}`
    if (/Dependency cycle/i.test(clean)) return `计划步骤依赖成环：${clean}`
    return clean.length > 0
      ? `参数不合法：${clipFailureText(clean)}`
      : '参数不合法，请检查工具调用参数'
  }
  switch (code) {
    case 'READ_BEFORE_EDIT':
      if (/^File not found/i.test(clean)) {
        return '文件不存在：修改已有文件前要先读它；新建文件请用 repo.write_file'
      }
      return '修改前需先读取该文件：先用 repo.read_file 读取当前内容，再重试编辑'
    case 'MTIME_CHANGED':
      return '文件在你读取后已被外部改动，需要重新读取后再编辑'
    case 'EDIT_NOT_FOUND':
      return '要替换的原文不存在，文件未改动；请重新阅读文件后重试'
    case 'EDIT_NOT_UNIQUE':
      return '要替换的原文匹配到多处，请补充上下文使其唯一，或显式允许多处替换'
    case 'PATCH_CONFLICT':
      return clean.length > 0 && /already exists/i.test(clean)
        ? '目标文件已存在；覆盖需显式传 overwrite:true，或改用 repo.edit_file'
        : '文件内容与预期不一致，本次未写入'
    case 'FILE_TOO_LARGE':
      return '文件超过大小限制'
    case 'PATH_POLICY_VIOLATION':
      return '路径不在允许写入的工作区内，已拒绝执行'
    case 'TOOL_SCHEMA_INVALID':
      return clean.length > 0
        ? `工具参数不符合要求：${clipFailureText(clean)}`
        : '工具参数不符合要求'
    case 'TOOL_NOT_FOUND':
      return '工具不可用或尚未启用；可先用 tool_search 激活'
    case 'TOOL_PERMISSION_DENIED':
    case 'DENIAL_LIMIT_REACHED':
      return '权限策略拒绝了这次操作'
    case 'TOOL_TIMEOUT':
      return '执行超时'
    case 'TOOL_CANCELLED':
      return '执行已取消'
    case 'COMMAND_EXIT_NONZERO':
      return '命令退出码非 0，执行失败'
    case 'MCP_TIMEOUT':
    case 'MCP_CONNECT_FAILED':
      return '外部工具服务连接失败或超时'
    case undefined:
      break
  }
  if (clean.length > 0) return clipFailureText(clean)
  return code ? `执行失败（${code}）` : '执行失败'
}

function clipFailureText(text: string): string {
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

/**
 * 任务级失败的人话说明：不再把 Budget exhausted 这类英文短句直接甩给用户，
 * 能指出下一步动作的就顺手给出（例如调高预算后用 /resume 继续）。
 */
export function formatTaskFailure(code: string | undefined, message?: string): string {
  const clean = message?.replace(/\s+/gu, ' ').trim() ?? ''
  switch (code) {
    case 'BUDGET_EXCEEDED': {
      const exceeded = /^Budget exceeded on (\w+): used (.+?), limit (.+)$/i.exec(clean)
      if (exceeded?.[1] && exceeded[2] && exceeded[3]) {
        const labels: Record<string, string> = {
          rounds: '轮次',
          toolCalls: '工具调用次数',
          costUsd: '费用',
          wallClockMs: '运行时长',
          inputTokens: '输入 token',
        }
        const label = labels[exceeded[1]] ?? exceeded[1]
        return `${label}已达上限（已用 ${exceeded[2]}，上限 ${exceeded[3]}）；调高预算后可用 /resume 继续`
      }
      return '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续'
    }
    case 'MODEL_AUTH_FAILED':
      return '模型鉴权失败：检查 API Key 与后端配置后重试'
    case 'MODEL_RATE_LIMIT':
      return '模型请求被限流：稍后重试或降低请求频率'
    case 'MODEL_TIMEOUT':
      return '模型响应超时：检查网络或代理后重试'
    case 'MODEL_NETWORK':
      return clean.length > 0
        ? `模型网络请求失败：${clipFailureText(clean)}`
        : '模型网络请求失败：检查网络或代理后重试'
    case 'MODEL_EXHAUSTED':
      return '模型多次重试仍然失败：检查服务状态与网络后重试'
    case 'MODEL_BAD_REQUEST':
      return clean.length > 0 ? `模型拒绝了请求：${clipFailureText(clean)}` : '模型拒绝了请求参数'
    case 'MODEL_INVALID_OUTPUT':
      return clean.length > 0
        ? `模型返回内容无法解析：${clipFailureText(clean)}`
        : '模型返回内容无法解析'
    case 'NO_PROGRESS':
      return '多轮执行没有产生新进展：任务已停止，请缩小范围或补充信息后用 /resume 继续'
    case 'TEST_FAILED':
      return '回归测试未通过且修复轮次已用尽：查看下方验证结果，修复后可用 /resume 继续'
    case 'CHANGE_SCOPE_EXCEEDED':
      return '改动超出允许范围，任务已停止：请缩小任务范围后重试'
    case 'TOOL_FAILED':
      return clean.length > 0
        ? `工具执行异常：${clipFailureText(clean)}`
        : '工具执行异常，任务已停止'
    case undefined:
      break
  }
  if (/^Budget exhausted/i.test(clean)) {
    return '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续'
  }
  if (clean.length > 0) return clipFailureText(clean)
  return code ? `执行失败（${code}）` : '执行失败'
}

/** 策略层的审批原因常是英文模板；给终端用户一个顺眼的中文说明，未知原因原样返回。 */
export function formatApprovalReason(reason: string | undefined): string {
  const raw = reason?.trim() ?? ''
  if (raw.length === 0) return '未说明'
  if (/^Default mode requires interactive confirmation$/i.test(raw)) {
    return '默认权限档位下，这项操作需要你确认'
  }
  if (/^Auto-mode classifier is unsure; falling back to confirmation$/i.test(raw)) {
    return '自动判定没有把握，需要你确认'
  }
  if (/^acceptEdits mode still asks for commands and external effects$/i.test(raw)) {
    return 'acceptEdits 档位下，命令和外部副作用仍需确认'
  }
  const askRule = /^Explicit ask rule:\s*(.+)$/i.exec(raw)
  if (askRule?.[1]) return `命中要求确认的规则：${askRule[1]}`
  return raw
}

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

/** 验证检查 id 的人读名称；未知 id 原样返回。 */
export function validationCheckLabel(id: string): string {
  const normalized = id.trim().toLowerCase()
  if (normalized === 'typecheck' || normalized === 'type-check' || normalized === 'types') {
    return '类型检查'
  }
  if (normalized === 'lint' || normalized === 'eslint') return 'Lint'
  if (
    normalized === 'test' ||
    normalized === 'tests' ||
    normalized === 'unit-test' ||
    normalized === 'unit-tests' ||
    normalized === 'unit'
  ) {
    return '单元测试'
  }
  if (normalized === 'build') return '构建'
  if (normalized === 'format' || normalized === 'prettier') return '格式检查'
  return id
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
      const why = p.errorMessage ? `（${formatToolFailure(p.errorCode, p.errorMessage)}）` : ''
      return `[工具] ${p.tool} ${p.status}${ms}${truncated}${err}${why}`
    }
    case 'approval.required': {
      const p = payloadOf(event, 'approval.required')
      const target = p.detail ? ` ${p.detail}` : ''
      return `[审批] ${p.tool}${target} 需要批准：${formatApprovalReason(p.reason)}`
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
