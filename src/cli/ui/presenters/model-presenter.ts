/**
 * 模型请求域事件的人读文本（text 格式）。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { payloadOf } from '../event-view'
import { formatUsageTokens } from '../formatters/tokens'

export function presentModelRequested(event: TaskEvent): string {
  const p = payloadOf(event, 'model.requested')
  const streaming = p.streaming ? ' · 流式' : ''
  return `[模型] 第 ${p.turn} 轮 · ${p.model} · ${p.messages} 条上下文 · ${p.tools} 个工具${streaming}`
}

export function presentModelResponded(event: TaskEvent): string {
  const p = payloadOf(event, 'model.responded')
  const toolCalls = p.toolCalls > 0 ? ` · ${p.toolCalls} 个工具调用` : ''
  return `[模型] 第 ${p.turn} 轮完成 · ${p.durationMs}ms · ${formatUsageTokens(p.inputTokens, p.outputTokens)} · ${p.stopReason}${toolCalls}`
}

export function presentRetryApi(event: TaskEvent): string {
  const p = payloadOf(event, 'retry.api')
  return `[重试] 第 ${p.attempt}/${p.maxRetries} 次 · 等待 ${p.retryDelayMs}ms · ${p.error}`
}
