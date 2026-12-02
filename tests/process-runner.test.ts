import { describe, expect, it } from "vitest"

import { runProcess } from "../src/sandbox/process-runner.js"
import type { CommandRequest } from "../src/shared/contracts.js"

function request(executable: string, args: string[] = []): CommandRequest {
  return {
    executable,
    args,
    cwd: process.cwd(),
    timeoutMs: 5_000,
    networkProfile: "inherit",
    reason: "process cancellation regression",
  }
}

describe("sandbox/process-runner cancellation", () => {
  it("does not resolve or spawn an executable when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort(new Error("cancelled before process start"))

    const result = await runProcess(
      request("this-executable-must-never-be-resolved-or-spawned"),
      {
        maxOutputChars: 4_096,
        maxTotalOutputBytes: 16_384,
        signal: controller.signal,
      },
    )

    expect(result).toMatchObject({
      exitCode: 128,
      stdout: "",
      stderr: "",
      timedOut: false,
      cancelled: true,
      truncated: false,
      outputLimitExceeded: false,
      killed: true,
    })
    expect(result.spawnError).toBeUndefined()
  })

  it("kills a running child process when its signal is aborted", async () => {
    const controller = new AbortController()
    const running = runProcess(
      request(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]),
      {
        maxOutputChars: 4_096,
        maxTotalOutputBytes: 16_384,
        signal: controller.signal,
      },
    )
    const timer = setTimeout(() => controller.abort(new Error("cancelled")), 50)
    try {
      const result = await running
      expect(result.cancelled).toBe(true)
      expect(result.killed).toBe(true)
      expect(result.timedOut).toBe(false)
    } finally {
      clearTimeout(timer)
    }
  })
})
