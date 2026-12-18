/**
 * Token 用量的人读格式。
 *
 * 纯函数，从 `render.ts` 拆出；事件与 JSON 输出仍保留原始数字。
 */

/** Token 数量的人读格式：大数字收成 k / M，小数字保持原样，避免 16297/141 那样看不出含义。 */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

/** 输入 / 输出分列标注，避免把累计输入误当成单条消息长度。 */
export function formatUsageTokens(inputTokens: number, outputTokens: number): string {
  return `输入 ${formatTokenCount(inputTokens)} / 输出 ${formatTokenCount(outputTokens)}`
}
