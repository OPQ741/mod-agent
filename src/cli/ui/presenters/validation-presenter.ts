/**
 * 验证域事件的人读文本（text 格式）。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { payloadOf } from '../event-view'

export function presentValidationStarted(event: TaskEvent): string {
  const p = payloadOf(event, 'validation.started')
  return `[验证] 开始：${p.checks.join(', ')}`.trimEnd()
}

export function presentValidationCompleted(event: TaskEvent): string {
  const p = payloadOf(event, 'validation.completed')
  return `[验证] ${p.status}`
}
