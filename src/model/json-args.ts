/**
 * 工具调用参数的失败安全解析。
 *
 * 放在独立模块而不是某个适配器里：OpenAI 兼容端点把 `arguments` 给成一段
 * JSON 字符串，Anthropic 的流式 `input_json_delta` 也是逐片拼起来的字符串，
 * 两边都要用同一套"解析失败不炸整轮"的语义。让 Anthropic 去 import
 * `openai-compat` 会把依赖方向倒过来 —— 两个协议适配器本该互不知情。
 */

import { isRecord } from '../shared/guards'

export type ParsedToolArgs =
  { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

/**
 * 解析工具参数。
 *
 * 空串按 `{}` 处理：部分端点在"无参数工具"上给空字符串而不是 `"{}"`，
 * 这不该算错误。其余情况严格：JSON 坏了、或顶层不是对象，都返回 error，
 * 由调用方把参数丢掉而不是拿半截参数去执行工具。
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
