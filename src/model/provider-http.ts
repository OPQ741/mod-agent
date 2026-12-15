/**
 * Provider 的 HTTP 收口（model-gateway.md §6.2）。
 *
 * 两个适配器原来各写一份：`fetch` 调用、abort/网络错误的 AppError 映射、
 * 非 2xx 的错误分类、`Retry-After` 解析。这些逻辑与"Anthropic 还是 OpenAI"无关 ——
 * 差别只在 URL 与 header。放在这里之后，协议适配层只剩消息映射与响应解析。
 *
 * 注意：这里**不设超时**。超时归网关（`gateway.ts` 用 AbortSignal 统一管），
 * 适配器自己再挂一个定时器只会让两个超时互相打断。
 */

import { AppError } from '../shared/errors'
import { appendQuery } from '../shared/transport'

/**
 * HTTP 状态码 → 可重试性可由上层判断的 AppError。
 *
 * 只按状态码分类，不看正文语义：正文只截 200 字符进 message，供人排查。
 */
export function classifyHttpError(status: number, detail: string, retryAfterMs?: number): AppError {
  const brief = detail.slice(0, 200)
  const retryDetails = retryAfterMs !== undefined ? { details: { retryAfterMs } } : undefined
  switch (status) {
    case 401:
    case 403:
      return new AppError('MODEL_AUTH_FAILED', `Authentication failed (HTTP ${status}): ${brief}`)
    case 429:
      return new AppError('MODEL_RATE_LIMIT', `Rate limited (HTTP 429): ${brief}`, retryDetails)
    case 400:
    case 404:
    case 422:
      return new AppError('MODEL_BAD_REQUEST', `Request rejected (HTTP ${status}): ${brief}`)
    case 408:
    case 409:
      return new AppError('MODEL_TIMEOUT', `Request timed out upstream (HTTP ${status}): ${brief}`)
    default:
      if (status >= 500) {
        return new AppError(
          'MODEL_NETWORK',
          `Upstream error (HTTP ${status}): ${brief}`,
          retryDetails,
        )
      }
      return new AppError('MODEL_INVALID_OUTPUT', `Unexpected HTTP status ${status}: ${brief}`)
  }
}

/** 从响应头里抽取 `Retry-After`：既支持秒数，也支持 HTTP 日期。 */
export function parseRetryAfter(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (!header) return undefined
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(header)
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now())
  return undefined
}

export interface PostJsonOptions {
  url: string
  headers: Record<string, string>
  body: unknown
  /** 附加 query（Azure 的 api-version 等）；与 URL 里已有的参数合并。 */
  query?: Readonly<Record<string, string>>
  signal?: AbortSignal
  /** 注入点：测试用假的 fetch 断言拼装结果，生产用 `globalThis.fetch`。 */
  fetchImpl: typeof fetch
}

/**
 * 发一次 JSON POST，并把所有失败翻译成 `AppError`。
 *
 * 三种失败各归各位：调用方取消 → `MODEL_TIMEOUT`，网络层异常 → `MODEL_NETWORK`，
 * 非 2xx → `classifyHttpError`。适配器不需要再各自 `try/catch` 一遍。
 */
export async function postJson(options: PostJsonOptions): Promise<Response> {
  const url = options.query ? appendQuery(options.url, options.query) : options.url
  let response: Response
  try {
    response = await options.fetchImpl(url, {
      method: 'POST',
      headers: options.headers,
      body: JSON.stringify(options.body),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (err) {
    if (isAbortError(err)) {
      throw new AppError('MODEL_TIMEOUT', 'Model request aborted', { cause: err })
    }
    throw new AppError('MODEL_NETWORK', `Model request failed: ${String(err)}`, { cause: err })
  }

  if (!response.ok) {
    throw classifyHttpError(
      response.status,
      await safeReadBody(response),
      parseRetryAfter(response),
    )
  }
  return response
}

/** 读错误体：读失败不算失败 —— 分类已经拿到状态码了，正文只是给人看的。 */
async function safeReadBody(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** 取消信号在不同 Node 版本下叫 `AbortError` 或 `TimeoutError`，两个都认。 */
function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
}
