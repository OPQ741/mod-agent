import { describe, expect, it } from "vitest"
import { PassThrough } from "node:stream"

import { createProcessIo } from "../src/cli/io.js"

describe("createProcessIo 的关闭语义", () => {
  it("close() 会让等待中的 ask 立即返回 null，且之后不再重新打开输入", async () => {
    const input = new PassThrough()
    const io = createProcessIo({ input, isTty: true })

    const pending = io.ask("> ")
    io.close()

    await expect(pending).resolves.toBeNull()
    await expect(io.ask("> ")).resolves.toBeNull()
  })

  it("askSecret() 能接在普通 ask() 后面读取，两个 readline 不抢同一行", async () => {
    const input = new PassThrough() as PassThrough & {
      isTTY: boolean
      setRawMode: (mode: boolean) => void
    }
    input.isTTY = true
    input.setRawMode = () => undefined
    const output: string[] = []
    const io = createProcessIo({
      input,
      isTty: true,
      stdout: (text) => output.push(text),
    })

    const provider = io.ask("? provider ")
    input.write("1\n")
    await expect(provider).resolves.toBe("1")

    const secret = io.askSecret?.("? API Key ")
    expect(secret).toBeDefined()
    input.write("sk-next-secret\n")
    await expect(secret).resolves.toBe("sk-next-secret")

    expect(output.join("")).not.toContain("sk-next-secret")
  })

  it("stdout 达到 highWaterMark 时 drain() 会等待下游消费", async () => {
    const output = new PassThrough({ highWaterMark: 1 })
    const io = createProcessIo({ stdoutStream: output })

    io.out("slow-terminal-output")
    expect(output.writableNeedDrain).toBe(true)

    let settled = false
    const pending = io.drain?.().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)

    output.resume()
    await pending
    expect(settled).toBe(true)
    io.close()
    output.destroy()
  })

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
