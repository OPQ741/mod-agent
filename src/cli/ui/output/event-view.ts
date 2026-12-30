/**
 * 事件载荷的收窄读取。
 *
 * `TaskEvent.payload` 是 `unknown`，类型收窄集中在这里做，字段形状由
 * `TaskEventPayloads` 保证。P1 拆 presenter 时各 presenter 共用这一处。
 */

import type { TaskEvent, TaskEventPayload, TaskEventType } from '../../../shared/contracts'

/**
 * 取出某类事件的载荷。
 *
 * 再核对一次类型标签：传错类型时直接抛错，不要读到别的事件的载荷。
 */
export function payloadOf<K extends TaskEventType>(event: TaskEvent, type: K): TaskEventPayload<K> {
  if (event.type !== type) {
    throw new Error(`event payload mismatch: expected ${type}, got ${event.type}`)
  }
  return event.payload as TaskEventPayload<K>
}
