/**
 * Model Gateway：把可靠性与记账关在一处（model-gateway.md §6 / architecture.md ADR-6）。
 *
 * 三件事只在这里做：
 * 1. 超时：一个 AbortController 贯穿模型请求，取消时在飞的网络请求一起取消；
 * 2. 重试：只重试可恢复错误，指数退避加抖动，遵守 `Retry-After`；
 * 3. 记账：用量与成本累计，供预算门禁与 headless 输出使用。
 *
 * 抖动用来避免所有客户端在同一时刻重试。
 */

import { AppError, isRetryableCode } from '../shared/errors'
import type { RetryEventPayload } from '../shared/contracts'
import {
  isModelStreamEnd,
  type ModelDelta,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamChunk,
  type ModelUsage,
} from './types'

/**
 * 退避事件。字段定义在 `shared/contracts` 的 `RetryEventPayload`，同时也是 `retry.api` 事件的载荷。
 */
export type RetryEvent = RetryEventPayload

/**
 * `stream()` 产出的事件。
 *
 * `delta` 是实时展示的增量；`retry` 是退避记录；`done` 是最终响应，
 * 与 `generate()` 的返回值同形状。
 */
export type ModelStreamEvent =
  | { type: 'delta'; delta: ModelDelta }
  | { type: 'retry'; event: RetryEvent }
  | { type: 'done'; response: ModelResponse }

export interface GatewayOptions {
  provider: ModelProvider
  /** 单次非流式请求超时（毫秒）。 */
  timeoutMs?: number
  /**
   * 流式请求的空闲超时（毫秒）：多久没有收到任何增量就判定断流。
   *
   * 不复用 `timeoutMs` 当总时长，长回合正文一直在动，却会被总时长定时器砍掉，
   * 且已吐出增量不能重试。默认取 `min(timeoutMs, 120s)`。
   */
  streamIdleTimeoutMs?: number
  /** 流式请求的硬上限（毫秒）。 */
  streamMaxDurationMs?: number
  maxRetries?: number
  /** 退避上限（毫秒）。 */
  maxBackoffMs?: number
  /** 退避基数（毫秒）。 */
  baseBackoffMs?: number
  /** 注入随机源，便于测试确定性退避。默认 Math.random。 */
  random?: () => number
  /** 注入 sleep，便于测试不真的等待。第二个参数用于让等待可被打断。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 每次退避重试都发一条 retry.api 事件（data-and-events.md §1.3 ②）。 */
  onRetry?: (event: RetryEvent) => void
  /**
   * 是否允许流式（默认 true）。
   *
   * `false` 时 `stream()` 退化成一次 `generate()`，`capabilities.streaming` 也报 `false`。
   * 开关放在网关：provider 声明协议能否流式，这个开关是运行时策略（`--no-stream`、回放、排查兼容端点）。
   */
  streaming?: boolean
  now?: () => number
}

export interface UsageTotals {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  costUsd: number
  retries: number
}

const EMPTY_USAGE: UsageTotals = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: 0,
  retries: 0,
}

/** 流式空闲超时的默认上限（ping 不算增量）。 */
const STREAM_IDLE_CAP_MS = 120_000
/** 流式单次请求的默认硬上限。 */
const STREAM_MAX_DURATION_MS = 1_800_000

export class ModelGateway {
  private readonly provider: ModelProvider
  private readonly timeoutMs: number
  private readonly streamIdleTimeoutMs: number
  private readonly streamMaxDurationMs: number
  private readonly maxRetries: number
  private readonly maxBackoffMs: number
  private readonly baseBackoffMs: number
  private readonly random: () => number
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly onRetry: ((event: RetryEvent) => void) | undefined
  private readonly streamingEnabled: boolean
  private totals: UsageTotals = { ...EMPTY_USAGE }

  constructor(options: GatewayOptions) {
    this.provider = options.provider
    // Interactive defaults fail promptly; users can raise either limit in settings.
    this.timeoutMs = options.timeoutMs ?? 300_000
    this.streamIdleTimeoutMs =
      options.streamIdleTimeoutMs ?? Math.min(this.timeoutMs, STREAM_IDLE_CAP_MS)
    this.streamMaxDurationMs =
      options.streamMaxDurationMs ?? Math.max(this.timeoutMs, STREAM_MAX_DURATION_MS)
    this.maxRetries = Math.min(options.maxRetries ?? 2, 15)
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000
    this.baseBackoffMs = options.baseBackoffMs ?? 500
    this.random = options.random ?? Math.random
    this.sleepFn = options.sleep ?? defaultSleep
    this.onRetry = options.onRetry
    this.streamingEnabled = options.streaming !== false
  }

  get providerId(): string {
    return this.provider.id
  }

  /**
   * 能力声明：协议能力与本次运行的开关取交集。主循环只看这一处判断能否流式。
   */
  get capabilities(): ModelProvider['capabilities'] {
    if (this.streamingEnabled) return this.provider.capabilities
    return { ...this.provider.capabilities, streaming: false }
  }

  get usage(): UsageTotals {
    return { ...this.totals }
  }

  resetUsage(): void {
    this.totals = { ...EMPTY_USAGE }
  }

  /**
   * 发一次请求，必要时退避重试。
   *
   * 只有 `isRetryableCode` 为 true 的错误会重试（限流 / 过载 / 网络 / 超时）。
   * 参数错误与鉴权失败重试只会重复报错，直接抛。
   *
   * `options.onRetry` 是按次的退避回调：构造期的 `onRetry` 只适合写日志，
   * 网关是跨任务的单例，每个任务的 `retry.api` 事件要用这个回调。
   */
  async generate(
    input: ModelRequest,
    signal?: AbortSignal,
    options?: { onRetry?: (event: RetryEvent) => void },
  ): Promise<ModelResponse> {
    let lastError: AppError | undefined
    let delayMs = this.baseBackoffMs

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (signal?.aborted) {
        throw abortError('Model request aborted before sending')
      }

      try {
        const response = await this.withTimeout(input, signal)
        this.accumulate(response.usage, response.costUsd)
        return response
      } catch (err) {
        const appError =
          err instanceof AppError ? err : new AppError('MODEL_NETWORK', String(err), { cause: err })
        lastError = appError

        if (!isRetryableCode(appError.code) || attempt >= this.maxRetries) {
          throw appError
        }

        // 退避 + 抖动：把重试散开，避免重试风暴。
        // 服务端给了 Retry-After 就优先遵守（不加抖动），否则走指数退避。
        const backoff = this.backoff(appError, attempt, delayMs)
        delayMs = backoff.delayMs
        this.onRetry?.(backoff.event)
        options?.onRetry?.(backoff.event)
        // 退避等待可被 signal 打断，取消时不必等满整个退避。
        await this.waitForBackoff(backoff.event.retryDelayMs, signal)
      }
    }

    throw (
      lastError ??
      new AppError('MODEL_EXHAUSTED', 'Model gateway exhausted retries without a result')
    )
  }

  /**
   * 流式请求。没有流式实现的 provider 会退回一次 `generate()`，产出单个 `done`。
   *
   * 重试语义与 `generate()` 不同：已有增量吐给消费者后不再重试，避免重复的半段文本。
   * 只有一个 delta 都还没吐出时（连接失败、HTTP 错误、首个事件前断开）才退避重试。
   */
  async *stream(
    input: ModelRequest,
    signal?: AbortSignal,
    options?: { onRetry?: (event: RetryEvent) => void },
  ): AsyncGenerator<ModelStreamEvent, void, void> {
    const generateStream = this.streamingEnabled
      ? this.provider.generateStream?.bind(this.provider)
      : undefined
    if (!generateStream || this.provider.capabilities.streaming !== true) {
      const response = await this.generate(input, signal, options)
      yield { type: 'done', response }
      return
    }

    let lastError: AppError | undefined
    let delayMs = this.baseBackoffMs

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (signal?.aborted) throw abortError('Model request aborted before streaming')

      let sawDelta = false
      const controller = new AbortController()
      // 空闲计时器在每个增量后重置，硬上限计时器只兜底；不用 `timeoutMs` 做总时长。
      let timeoutKind: 'idle' | 'max' | undefined
      let idleTimer: NodeJS.Timeout | undefined
      const armIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          timeoutKind = 'idle'
          controller.abort(new Error('model stream idle timeout'))
        }, this.streamIdleTimeoutMs)
      }
      const maxTimer = setTimeout(() => {
        timeoutKind = 'max'
        controller.abort(new Error('model stream max duration exceeded'))
      }, this.streamMaxDurationMs)
      const onOuterAbort = (): void => controller.abort(signal?.reason)
      signal?.addEventListener('abort', onOuterAbort, { once: true })
      if (signal?.aborted) onOuterAbort()
      armIdle()

      let iterator: AsyncIterator<ModelStreamChunk> | undefined
      try {
        iterator = generateStream(input, controller.signal)[Symbol.asyncIterator]()
        while (true) {
          const step = await nextWithAbort(iterator, controller.signal)
          if (step.done) break
          if (signal?.aborted) throw abortError('Model request aborted while streaming')

          const chunk = step.value
          if (isModelStreamEnd(chunk)) {
            this.accumulate(chunk.response.usage, chunk.response.costUsd)
            yield { type: 'done', response: chunk.response }
            return
          }
          sawDelta = true
          armIdle()
          yield { type: 'delta', delta: chunk }
        }
        throw new AppError(
          'MODEL_INVALID_OUTPUT',
          'Model stream ended without a final response chunk',
        )
      } catch (err) {
        if (signal?.aborted) throw abortError('Model request aborted while streaming')
        if (controller.signal.aborted && !signal?.aborted) {
          lastError = new AppError(
            'MODEL_TIMEOUT',
            timeoutKind === 'max'
              ? `Model stream exceeded the ${this.streamMaxDurationMs}ms hard cap`
              : `Model stream stalled: no output for ${this.streamIdleTimeoutMs}ms`,
            { cause: err },
          )
        } else {
          lastError =
            err instanceof AppError
              ? err
              : new AppError('MODEL_NETWORK', String(err), { cause: err })
        }

        // 已经吐出增量就不能重试（见上面的方法注释）
        if (sawDelta || !isRetryableCode(lastError.code) || attempt >= this.maxRetries) {
          throw lastError
        }

        const backoff = this.backoff(lastError, attempt, delayMs)
        delayMs = backoff.delayMs
        this.onRetry?.(backoff.event)
        options?.onRetry?.(backoff.event)
        yield { type: 'retry', event: backoff.event }
        await this.waitForBackoff(backoff.event.retryDelayMs, signal)
      } finally {
        if (idleTimer) clearTimeout(idleTimer)
        clearTimeout(maxTimer)
        signal?.removeEventListener('abort', onOuterAbort)
        if (controller.signal.aborted && iterator?.return) {
          // Do not await provider cleanup: a broken iterator may ignore both abort and return().
          void iterator.return().catch(() => undefined)
        }
      }
    }

    throw (
      lastError ??
      new AppError('MODEL_EXHAUSTED', 'Model gateway exhausted retries without a result')
    )
  }

  /** Normalize cancellation from injected sleep implementations to the gateway contract. */
  private async waitForBackoff(ms: number, signal?: AbortSignal): Promise<void> {
    try {
      await this.sleepFn(ms, signal)
    } catch (err) {
      if (signal?.aborted) throw abortError('Retry backoff aborted')
      throw err
    }
  }

  /** 退避计算：Retry-After 优先，否则指数 + 抖动；顺带产出可观测事件。 */
  private backoff(
    err: AppError,
    attempt: number,
    delayMs: number,
  ): { delayMs: number; event: RetryEvent } {
    const retryAfter = readRetryAfterMs(err)
    const jitter = Math.floor(this.random() * delayMs * 0.5)
    const exponentialWait = Math.min(delayMs + jitter, this.maxBackoffMs)
    const wait =
      retryAfter !== undefined ? Math.min(retryAfter, this.maxBackoffMs) : exponentialWait
    this.totals.retries += 1
    const errorStatus = extractStatus(err)
    const event: RetryEvent = {
      attempt: attempt + 1,
      maxRetries: this.maxRetries,
      retryDelayMs: wait,
      error: err.code,
      ...(errorStatus !== undefined ? { errorStatus } : {}),
    }
    return { delayMs: Math.min(delayMs * 2, this.maxBackoffMs), event }
  }

  private async withTimeout(input: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('model timeout')), this.timeoutMs)
    const onOuterAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onOuterAbort, { once: true })

    try {
      return await this.provider.generate(input, controller.signal)
    } catch (err) {
      if (controller.signal.aborted && !signal?.aborted) {
        throw new AppError('MODEL_TIMEOUT', `Model request timed out after ${this.timeoutMs}ms`, {
          cause: err,
        })
      }
      throw err
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onOuterAbort)
    }
  }

  private accumulate(usage: ModelUsage, costUsd?: number): void {
    this.totals.calls += 1
    this.totals.inputTokens += usage.inputTokens
    this.totals.outputTokens += usage.outputTokens
    this.totals.cacheReadTokens += usage.cacheReadTokens ?? 0
    this.totals.cacheCreationTokens += usage.cacheCreationTokens ?? 0
    this.totals.costUsd = Number((this.totals.costUsd + (costUsd ?? 0)).toFixed(6))
  }
}

function extractStatus(err: AppError): number | undefined {
  const match = /HTTP (\d{3})/.exec(err.message)
  return match?.[1] ? Number(match[1]) : undefined
}

function readRetryAfterMs(err: AppError): number | undefined {
  const value = err.details?.retryAfterMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Race a provider iterator against cancellation. Some custom providers ignore AbortSignal;
 * the gateway must still settle its own request instead of hanging forever on iterator.next().
 */
function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => finish(() => reject(toError(signal.reason)))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    Promise.resolve()
      .then(() => iterator.next())
      .then(
        (step) => finish(() => resolve(step)),
        // 上游可能 reject 字符串或对象，统一转成 Error 以保留栈和 `instanceof AppError` 分流。
        (error: unknown) => finish(() => reject(toError(error))),
      )
  })
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError('Retry backoff aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError('Retry backoff aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 取消是用户意图，使用独立的 `CANCELLED` 码，不在可重试集合里。 */
function abortError(message: string): AppError {
  return new AppError('CANCELLED', message)
}

/** 指数退避计算（导出以便单测，不依赖 sleep）。 */
export function backoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(baseMs * 2 ** attempt, maxMs)
  const jitter = Math.floor(random() * exponential * 0.5)
  return Math.min(exponential + jitter, maxMs)
}
