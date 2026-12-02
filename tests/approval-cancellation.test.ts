import { PassThrough } from "node:stream"
import { describe, expect, it, vi } from "vitest"
import type { AgentRuntime } from "../src/runtime/runtime.js"
import { driveTask } from "../src/runtime/driver.js"
import { createProcessIo } from "../src/cli/io.js"

describe("abortable approval prompts", () => {
  it("stops waiting for approval when the task signal is aborted", async () => {
    const controller = new AbortController()
    let markResolverStarted!: () => void
    const resolverStarted = new Promise<void>((resolve) => {
      markResolverStarted = resolve
    })
    const decideApproval = vi.fn()
    const resume = vi.fn()
    const runtime = {
      run: async function* () {
        yield {
          type: "approval.required",
          payload: {
            approvalId: "approval-1",
            tool: "command.run",
            parameterHash: "hash",
            reason: "Needs permission",
          },
        }
        return {
          status: "awaiting_approval",
          subtype: "approval_required",
          turns: 0,
          permissionDenials: [],
          changedFiles: [],
        }
      },
      metrics: {
        startTimer: () => () => undefined,
        snapshot: () => ({ counters: {} }),
      },
      store: { getTask: vi.fn().mockResolvedValue(undefined) },
      decideApproval,
      resume,
    } as unknown as AgentRuntime

    const resultPromise = driveTask(runtime, "task-1", {
      signal: controller.signal,
      resolveApproval: async (_request, signal) => {
        markResolverStarted()
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ decision: "allowed" }),
            { once: true },
          )
        })
      },
    })

    await resolverStarted
    controller.abort()
    const result = await resultPromise

    expect(result.exitCode).toBe(2)
    expect(decideApproval).not.toHaveBeenCalled()
    expect(resume).not.toHaveBeenCalled()
  })

  it("closes only the active readline prompt on abort and can ask again", async () => {
    const input = new PassThrough()
    const io = createProcessIo({
      input,
      isTty: true,
      terminal: false,
      stdout: () => undefined,
      stderr: () => undefined,
    })
    const controller = new AbortController()
    const cancelledPrompt = io.ask("approval? ", controller.signal)
    controller.abort()
    await expect(cancelledPrompt).resolves.toBeNull()

    const nextPrompt = io.ask("next? ")
    input.write("continue\n")
    await expect(nextPrompt).resolves.toBe("continue")
    io.close()
    input.destroy()
  })
})
