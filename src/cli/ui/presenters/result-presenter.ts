/**
 * 结果域：文件改动事件的人读行，以及任务终态的 JSON / 人读摘要。
 *
 * `buildJsonResult` 与 `renderFinalText` 是终态视图的唯一来源，renderers 只负责
 * 决定写到哪条流、是否缩进。
 */

import type { BudgetUsage, TaskEvent } from '../../../shared/contracts'
import type { MetricSnapshot } from '../../../observability/logger'
import type { LoopOutcome } from '../../../runtime/loop/index'
import type { PendingApproval } from '../../../runtime/driver'
import { payloadOf } from '../event-view'
import { formatUsageTokens } from '../formatters/tokens'
import { validationStatusLabel } from '../formatters/validation'

export function presentFileChanged(event: TaskEvent): string {
  const p = payloadOf(event, 'file.changed')
  // 只输出统计，不带 diff 正文，保持一事件一行；diff 在交互式 TUI 里看。
  const stat = p.additions === undefined ? '' : ` · +${p.additions}/-${p.deletions ?? 0}`
  return `[改动] ${p.path}${stat}`
}

/** 用量摘要的着色钩子；行式输出不传，交互式 REPL 传 palette 方法。 */
export interface UsageSummaryStyle {
  accent(text: string): string
  success(text: string): string
}

/** 用量一行文案（不含 emoji）：`/cost` 与终态摘要共用同一套字段与格式。 */
export function formatUsageSummary(usage: BudgetUsage, style?: UsageSummaryStyle): string {
  const accent = (text: string): string => (style ? style.accent(text) : text)
  const success = (text: string): string => (style ? style.success(text) : text)
  return `轮次 ${accent(String(usage.rounds))} · 工具调用 ${accent(String(usage.toolCalls))} · tokens ${accent(formatUsageTokens(usage.inputTokens, usage.outputTokens))} · ${success(`$${usage.costUsd.toFixed(4)}`)}`
}

/** 改动文件清单的着色钩子；行式输出不传。 */
export interface ChangedFilesStyle {
  heading(text: string): string
  path(text: string): string
}

/** `/files` 的改动文件清单正文；没有改动时返回空串，由调用方给空态提示。 */
export function formatChangedFiles(files: readonly string[], style?: ChangedFilesStyle): string {
  if (files.length === 0) return ''
  const heading = style ? style.heading('本次改动文件') : '本次改动文件'
  const list = files.map((file) => (style ? style.path(file) : file)).join('\n')
  return `${heading}：\n${list}`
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
    lines.push(`${formatUsageSummary(usage)} · ${input.durationMs}ms`)
  }
  return lines.join('\n')
}
