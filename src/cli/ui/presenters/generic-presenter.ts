/**
 * 尚未专门排版的契约内事件：沿用 `[type] payload` 一行。
 *
 * 与契约外未知事件的兜底文案一致；以后要为某个事件定制人读文案时，
 * 在对应域 presenter 里加函数并替换 `presenters/index.ts` 的路由即可。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { safeJson } from '../formatters/json'

export function presentGenericEvent(event: TaskEvent): string {
  return `[${event.type}] ${safeJson(event.payload)}`
}
