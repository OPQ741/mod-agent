/**
 * 用量摘要的人读格式化（`/cost` 与终态脚注共用）。
 *
 * 从 `presenters/result-presenter.ts` 拆出，避免行式视图（`line.ts`）与终态 presenter 互相 import。
 */

import type { BudgetUsage } from '../../../../shared/contracts'
import { formatUsageTokens } from './tokens'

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
