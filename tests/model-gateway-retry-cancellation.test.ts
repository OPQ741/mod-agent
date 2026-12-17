import { describe, expect, it } from 'vitest'
import { ModelGateway } from '../src/model/gateway.js'
import { AppError } from '../src/shared/errors.js'
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamChunk,
} from '../src/model/types.js'

const request: ModelRequest = { model: 'test', messages: [], tools: [] }
const response: ModelResponse = {
  text: 'ok',
  toolCalls: [],
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  model: 'test',
}

function abortableSleep() {
  let notifyStarted!: () => void
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve
  })
  return {
    started,
    sleep: async (_ms: number, signal?: AbortSignal): Promise<void> => {
      notifyStarted()
      await new Promise<void>((_resolve, reject) => {
        const abort = () =>
          reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
    },
  }
}

describe('ModelGateway · cancellation during retry backoff', () => {
  it('does not send another non-streaming request after cancellation', async () => {
    const controller = new AbortController()
    const backoff = abortableSleep()
    let attempts = 0
    const provider: ModelProvider = {
      id: 'retrying-provider',
      capabilities: {
        toolCalling: false,
        streaming: false,
        structuredOutput: false,
        vision: false,
      },
      async generate(): Promise<ModelResponse> {
        attempts += 1
        if (attempts === 1) throw new AppError('MODEL_RATE_LIMIT', 'HTTP 429')
        return response
      },
    }
    const gateway = new ModelGateway({ provider, maxRetries: 2, sleep: backoff.sleep })
    const pending = gateway.generate(request, controller.signal)

    await backoff.started
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(attempts).toBe(1)
  })

  it('does not restart a streaming request after cancellation during backoff', async () => {
    const controller = new AbortController()
    const backoff = abortableSleep()
    let attempts = 0
    const provider: ModelProvider = {
      id: 'retrying-stream-provider',
      capabilities: {
        toolCalling: false,
        streaming: true,
        structuredOutput: false,
        vision: false,
      },
      async generate(): Promise<ModelResponse> {
        throw new Error('generate() must not be used')
      },
      async *generateStream(): AsyncGenerator<ModelStreamChunk, void, void> {
        attempts += 1
        if (attempts === 1) throw new AppError('MODEL_RATE_LIMIT', 'HTTP 429')
        yield { type: 'text', text: 'ok' }
        yield { type: 'end', response }
      },
    }
    const gateway = new ModelGateway({ provider, maxRetries: 2, sleep: backoff.sleep })
    const iterator = gateway.stream(request, controller.signal)

    const retry = await iterator.next()
    expect(retry.value?.type).toBe('retry')
    const pending = iterator.next()

    await backoff.started
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(attempts).toBe(1)
  })
})
