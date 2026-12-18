/**
 * 契约外未知事件的兜底文案：事件契约新增类型但 presenter 还没定制时，
 * 不吞掉事件，仍输出 `[type] payload` 一行。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { safeJson } from '../formatters/json'

export function presentGenericEvent(event: TaskEvent): string {
  return `[${event.type}] ${safeJson(event.payload)}`
}
