/**
 * TUI 渲染单元测试。
 *
 * 不碰真实终端：底层仍是 `MemoryIo`，这里只断言"写进去的控制符与屏幕内容"。
 * 关键回归点：
 * - 进入 / 退出备用屏幕必须成对，退出要恢复光标（异常路径由 close 兜底）；
 * - 标题栏要跟着 mode / status 变，事件与错误都要进日志区；
 * - 正在输入时不能把用户敲的字冲掉：ask 前先把 footer 画好。
 */

import { describe, expect, it } from "vitest"
import { createMemoryIo } from "../src/cli/io.js"
import { runRepl } from "../src/cli/repl.js"
import { createTuiIo } from "../src/cli/tui.js"
import type { CliSession } from "../src/cli/session.js"

describe("cli/tui", () => {
  it("全屏布局包含标题、事件、错误与输入提示，退出时恢复屏幕", async () => {
    const base = createMemoryIo({ isTty: true, answers: ["1"] })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "edit",
      columns: 80,
      rows: 16,
      attachResize: false,
    })

    tui.out("hello from tool\n")
    tui.err("permission denied\n")
    tui.setStatus("运行中")
    tui.setMode("plan")

    await expect(tui.ask("允许执行? [1/2/3]")).resolves.toBe("1")
    tui.close()
    // 重复 close 不能二次发退出序列
    tui.close()

    const raw = base.stdoutText()
    expect(raw).toContain("\x1b[?1049h")
    expect(raw).toContain("mod-agent")
    expect(raw).toContain("C:\\work\\repo")
    expect(raw).toContain("plan")
    expect(raw).toContain("运行中")
    expect(raw).toContain("hello from tool")
    expect(raw).toContain("permission denied")
    expect(raw).toContain("允许执行? [1/2/3]")
    // footer 不补齐整行：光标停在提示符末尾，输入才会出现在 "> " 后面
    expect(raw).toContain("\r\n> \x1b[J")
    expect(raw).toContain("\x1b[?1049l")
    expect(raw).toContain("\x1b[?25h")
    expect(raw.split("\x1b[?1049l")).toHaveLength(2)
  })

  it("非 TTY 不做全屏重绘，只把输出原样交回上层", () => {
    const base = createMemoryIo({ isTty: false })
    const tui = createTuiIo(base, {
      workspace: "C:\\work",
      mode: "edit",
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    tui.out("plain\n")
    tui.close()
    // 非 TTY 直通：不能写任何控制符，也不能吞输出
    expect(base.stdoutText()).toContain("plain")
    expect(base.stdoutText()).not.toContain("\x1b[?1049h")
    expect(base.stdoutText()).not.toContain("\x1b[?25h")
  })

  it("REPL 接入 TUI：/mode 与任务运行状态同步到标题栏", async () => {
    const base = createMemoryIo({
      isTty: true,
      answers: ["/mode plan", "do the thing", "/exit"],
    })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "edit",
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    const session = {
      runtime: {
        workspaceRoot: "C:\\work\\repo",
        store: { getTask: async () => ({ status: "completed" }) },
      },
      diff: async () => "",
      doctor: async () => ({}),
      runOnce: async () => {
        // 让 40ms 合并帧有机会把"运行中"画出来，再进入完成态
        await new Promise((resolve) => setTimeout(resolve, 60))
        return {
          taskId: "task_1",
          exitCode: 0,
          outcome: { changedFiles: [] },
          usage: { rounds: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, costUsd: 0 },
          metrics: { counters: {} },
        }
      },
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: "edit", tui })
    tui.close()

    expect(code).toBe(0)
    const raw = base.stdoutText()
    expect(raw).toContain("模式已切换为 plan")
    expect(raw).toContain("plan")
    expect(raw).toContain("运行中")
    expect(raw).toContain("do the thing")
  })
})
