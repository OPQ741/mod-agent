/**
 * 值形状收窄的两个小工具。
 *
 * 为什么独立成模块：`asRecord` / `numberOr` 原来散在 `model/openai-compat.ts` 与
 * `tools/executor.ts` 里各写一份，`anthropic.ts` 为了拿到它们还得 import OpenAI 适配器 ——
 * 两个互不相干的协议实现，因为两个 5 行函数产生了耦合。放进 `shared` 后，任何层都能用，
 * 也不会把某一家的协议实现牵进来。
 */

/** 把 `unknown` 收窄成普通对象；数组与 null 都当空对象处理，调用方不必再判一遍。 */
export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** 取有限数字，否则回退。`NaN` / `Infinity` / 字符串数字一律不算数字。 */
export function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
