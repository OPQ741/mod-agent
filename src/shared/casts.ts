/**
 * 值形状收窄的两个小工具。
 *
 * 放在 `shared`，各层直接用，不必为此依赖某个协议适配器。
 */

import { isRecord } from './guards'

/** 把 `unknown` 收窄成普通对象；数组与 null 都当空对象处理，调用方不必再判一遍。 */
export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/** 取有限数字，否则回退。`NaN` / `Infinity` / 字符串数字都不算数字。 */
export function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
