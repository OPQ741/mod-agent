/**
 * 结果域：文件改动事件的人读行，以及任务终态的 JSON / 人读摘要。
 *
 * `buildJsonResult` 是 JSON 终态的冻结来源；`renderFinalText` 只返回行式 stdout 结果块
 * （结果块与 stderr 脚注同源于 `line.ts` 的 `renderFinalSummaryLines`），
 * renderers 只负责决定写到哪条流、是否缩进。
 */

import type { BudgetUsage, TaskEvent } from '../../../../shared/contracts'
import type { MetricSnapshot } from '../../../../observability/logger'
import type { LoopOutcome } from '../../../../runtime/loop/index'
import type { PendingApproval } from '../../../../runtime/driver'
import { presentSingleEventText, renderFinalSummaryLines } from './line'
import type { FinalSummaryView } from './types'

export { formatUsageSummary, type UsageSummaryStyle } from '../formatters/usage'

export function presentFileChanged(event: TaskEvent): string {
  // 过渡期委托投影层（P2）；P7 删除旧域 presenter 时一并移除。
  return presentSingleEventText(event) ?? ''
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

/**
 * 给人看的终态结果块（stdout 部分）：改了什么、验证过没、是否被阻塞。
 *
 * P3 起用量脚注走 stderr（`renderDisplayItem` 的 final 分支），本函数只返回结果块，
 * 保留给测试与外部调用方使用。
 */
export function renderFinalText(input: {
  outcome?: LoopOutcome
  durationMs: number
  usage?: BudgetUsage
  pendingApproval?: PendingApproval
  /** 正文已流式输出时置 true，不再重复打印 summary。 */
  omitSummary?: boolean
  taskId?: string
  mode?: FinalSummaryView['mode']
}): string {
  const { outcome } = input
  const view: FinalSummaryView = {
    taskId: input.taskId ?? '',
    exitCode: outcome?.subtype === 'success' ? 0 : 1,
    subtype: outcome?.subtype ?? 'error_during_execution',
    mode: input.mode ?? 'edit',
    ...(outcome?.summary !== undefined ? { summary: outcome.summary } : {}),
    omitSummary: input.omitSummary === true,
    changedFiles: (outcome?.changedFiles ?? []).map((path) => ({ path })),
    ...(outcome?.validation ? { validation: outcome.validation } : {}),
    permissionDenials: outcome?.permissionDenials ?? [],
    ...(input.pendingApproval ? { pendingApproval: input.pendingApproval } : {}),
    ...(input.usage ? { usage: input.usage } : {}),
    durationMs: input.durationMs,
  }
  return renderFinalSummaryLines(view)
    .filter((line) => line.stream === 'out')
    .map((line) => line.text)
    .join('\n')
}
