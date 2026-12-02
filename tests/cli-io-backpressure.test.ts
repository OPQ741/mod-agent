import { PassThrough } from "node:stream"
import { describe, expect, it } from "vitest"
import { createProcessIo } from "../src/cli/io.js"

describe("CLI IO · terminal backpressure edge cases", () => {
  it("stderr drain waits until the slow consumer catches up", async () => {
    const stderr = new PassThrough({ highWaterMark: 1 })
    const io = createProcessIo({ stderrStream: stderr })

    io.err("slow stderr output")
    expect(stderr.writableNeedDrain).toBe(true)

    let settled = false
    const pending = io.drain?.().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    stderr.resume()
    await pending
    expect(settled).toBe(true)
    io.close()
    stderr.destroy()
  })

  it("a broken output pipe rejects drain instead of hanging the task", async () => {
    const stdout = new PassThrough({ highWaterMark: 1 })
    const io = createProcessIo({ stdoutStream: stdout })

    io.out("output that cannot be delivered")
    expect(stdout.writableNeedDrain).toBe(true)
    const pending = io.drain?.()

    stdout.destroy(new Error("EPIPE: broken pipe"))
    await expect(pending).rejects.toThrow("EPIPE: broken pipe")
    io.close()
  })
})
