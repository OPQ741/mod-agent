/**
 * 工具调用参数的失败安全解析。
 *
 * OpenAI 的 `arguments` 和 Anthropic 的 `input_json_delta` 拼出来的都是 JSON 字符串，
 * 两边共用这里的解析，两个协议适配器互不依赖。
 */

import { isRecord } from '../../shared/guards'

export type ParsedToolArgs =
  { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

/**
 * 解析工具参数。
 *
 * 空串按 `{}` 处理（部分端点对无参数工具返回空字符串）。
 * JSON 损坏或顶层不是对象时返回 error，由调用方丢弃参数。
 */
export function parseArgsSafely(raw: string): ParsedToolArgs {
  if (raw.trim().length === 0) return { ok: true, value: {} }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) {
      return { ok: true, value: parsed }
    }
    return { ok: false, error: `Tool arguments must be a JSON object, received ${typeof parsed}` }
  } catch (err) {
    return { ok: false, error: `Invalid JSON in tool arguments: ${String(err)}` }
  }
}
