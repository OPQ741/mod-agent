/**
 * 未知载荷的 JSON 兜底格式化。
 *
 * 事件契约之外的载荷（未知事件类型、未知 warning reason）不能被吞掉：
 * 能序列化就输出 JSON，循环引用等不可序列化值降级为 `String()`。
 */
export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
