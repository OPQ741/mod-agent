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
import { AppError } from "../src/shared/errors.js"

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

  it("把连续的流式 delta 合并到同一行，而不是按 token 碎片换行", async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "edit",
      columns: 80,
      rows: 16,
      attachResize: false,
    })

    tui.out("Hel")
    tui.out("lo ")
    tui.out("world")
    // 等待合并帧完成；验证最终屏幕行是完整消息，而不是多个 token 行。
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    expect(base.stdoutText()).toContain("Hello world")
  })

  it("超长单行流式输出会被截断，避免 TUI 日志无限增长", async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "edit",
      columns: 80,
      rows: 16,
      attachResize: false,
    })

    tui.out("x".repeat(20_000))
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    expect(base.stdoutText()).toContain("[line truncated]")
  })

  it("剥离工具输出中的 OSC / DCS / CSI 控制序列，防止终端注入", async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "edit",
      columns: 100,
      rows: 16,
      attachResize: false,
    })

    tui.out(
      "safe " +
        "\x1b]52;c;clipboard-payload\x07" +
        "text " +
        "\x1b]8;;https://attacker.example\x1b\\link\x1b]8;;\x1b\\" +
        "\x1bP1;2|private-dcs-payload\x1b\\" +
        "\x1b[2J" +
        "\x1b[?25l" +
        " end",
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain("safe text link end")
    expect(output).not.toContain("clipboard-payload")
    expect(output).not.toContain("attacker.example")
    expect(output).not.toContain("private-dcs-payload")
    expect(output).not.toContain("\x1b]52")
    expect(output).not.toContain("\x1bP")
    // The TUI itself still owns the expected screen lifecycle controls.
    expect(output).toContain("\x1b[?1049h")
    expect(output).toContain("\x1b[?1049l")
  })


  it("strips C1 controls and neutralizes unterminated or fragmented escape sequences", async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "edit",
      columns: 100,
      rows: 16,
      attachResize: false,
    })

    const malicious = [
      "\u009d52;c;c1-clipboard\u009c",
      " middle ",
      "\u009b2J",
      "\u0090private-c1-dcs\u009c",
      "\x1b]52;c;unterminated-payload",
    ]
    tui.out(`start ${malicious.join("")} end`)
    tui.out("\x1b]52;c;split-")
    tui.out("clipboard\x07")
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain("start")
    expect(output).toContain("middle")
    expect(output).toContain("end")
    expect(output).not.toContain("c1-clipboard")
    expect(output).not.toContain("private-c1-dcs")
    expect(output).not.toContain("\u009d")
    expect(output).not.toContain("\u009b")
    expect(output).not.toContain("\u0090")
    expect(output).not.toContain("\x1b]52")
    expect(output.match(/\x1b\[2J/g) ?? []).toHaveLength(1)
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

  it("REPL 可切换输出风格，并能查询当前值", async () => {
    const base = createMemoryIo({
      isTty: true,
      answers: ["/output-style Concise", "/output-style", "/exit"],
    })
    const tui = createTuiIo(base, {
      workspace: "C:\\\\work\\\\repo",
      mode: "edit",
      columns: 100,
      rows: 16,
      attachResize: false,
    })
    let currentStyle = "default"
    const session = {
      runtime: { workspaceRoot: "C:\\work\\repo" },
      get outputStyle() {
        return currentStyle
      },
      setOutputStyle(style: string) {
        currentStyle = style
      },
    } as unknown as CliSession
    const code = await runRepl({ session, io: tui, mode: "edit", tui })
    tui.close()
    expect(code).toBe(0)
    expect(base.stdoutText()).toContain("输出风格已切换为 Concise")
    expect(base.stdoutText()).toContain("当前输出风格：Concise")
    expect(session.outputStyle).toBe("concise")
  })

  it("/doctor 输出人读诊断，而不是原始 JSON", async () => {
    const base = createMemoryIo({ isTty: true, answers: ["/doctor", "/exit"] })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "ask",
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    const session = {
      runtime: { workspaceRoot: "C:\\work\\repo" },
      doctorText: async () =>
        "模型后端    anthropic · 凭证 缺失\n需要环境变量：ANTHROPIC_API_KEY\n",
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: "ask", tui })
    tui.close()

    expect(code).toBe(0)
    const raw = base.stdoutText()
    expect(raw).toContain("模型后端")
    expect(raw).toContain("ANTHROPIC_API_KEY")
    expect(raw).not.toContain('"workspaceRoot"')
  })

  it("凭证缺失时停在输入循环，不创建任务也不显示轮次统计", async () => {
    const base = createMemoryIo({ isTty: true, answers: ["解释架构", "/exit"] })
    const tui = createTuiIo(base, {
      workspace: "C:\\work\\repo",
      mode: "ask",
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    const session = {
      runtime: { workspaceRoot: "C:\\work\\repo" },
      runOnce: async () => {
        throw new AppError(
          "MODEL_AUTH_FAILED",
          "[未配置模型凭证]\n当前后端：anthropic\n需要环境变量：ANTHROPIC_API_KEY",
          { details: { reason: "missing_credentials" } },
        )
      },
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: "ask", tui })
    tui.close()

    expect(code).toBe(0)
    const raw = base.stdoutText()
    expect(raw).toContain("未配置模型凭证")
    expect(raw).toContain("ANTHROPIC_API_KEY")
    expect(raw).toContain("未配置模型")
    expect(raw).not.toContain("轮次 1")
  })
})
