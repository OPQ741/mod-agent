import { describe, expect, it } from "vitest"
import { ModelGateway } from "../src/model/gateway.js"
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamChunk,
} from "../src/model/types.js"

describe("ModelGateway · uncooperative stream cancellation", () => {
  it("settles an in-flight next() when a custom provider ignores AbortSignal", async () => {
    const controller = new AbortController()
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    let returnCalls = 0

    const provider: ModelProvider = {
      id: "uncooperative-stream",
      capabilities: {
        toolCalling: false,
        streaming: true,
        structuredOutput: false,
        vision: false,
      },
      async generate(_request: ModelRequest): Promise<ModelResponse> {
        throw new Error("generate() must not be used for a streaming provider")
      },
      generateStream(): AsyncIterable<ModelStreamChunk> {
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<ModelStreamChunk>> {
                notifyStarted()
                // Simulate a third-party provider that ignores AbortSignal forever.
                return new Promise<IteratorResult<ModelStreamChunk>>(() => undefined)
              },
              async return(): Promise<IteratorResult<ModelStreamChunk>> {
                returnCalls += 1
                return { done: true, value: undefined }
              },
            }
          },
        }
      },
    }

    const gateway = new ModelGateway({ provider, timeoutMs: 60_000, maxRetries: 0 })
    const request: ModelRequest = { model: "test", messages: [], tools: [] }
    const stream = gateway.stream(request, controller.signal)
    const pending = stream.next()

    await started
    controller.abort()

    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" })
    expect(returnCalls).toBe(1)
  })
})
