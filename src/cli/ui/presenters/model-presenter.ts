/**
 * 模型请求域事件的人读文本（text 格式）。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { payloadOf } from '../event-view'

export function presentRetryApi(event: TaskEvent): string {
  const p = payloadOf(event, 'retry.api')
  return `[重试] 第 ${p.attempt}/${p.maxRetries} 次 · 等待 ${p.retryDelayMs}ms · ${p.error}`
}
