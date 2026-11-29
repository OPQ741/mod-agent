/**
 * 交互式会话（REPL）。
 *
 * 交互模式与 `--print` 跑的是同一条 `session.runOnce()`，区别只在谁回答审批：
 * 这里把人接进来，`--print` 里是"一律拒绝"。两条路径共用同一个驱动器，
 * 所以"交互下能做的事"和"headless 下能做的事"不会长成两套语义。
 */

import { EXIT_BLOCKED, EXIT_OK, type DriveResult } from "../runtime/driver.js"
import {
  OUTPUT_STYLES,
  OutputStyleSchema,
  TaskModeSchema,
  type OutputStyle,
  type TaskMode,
} from "../shared/contracts.js"
import { createInteractivePrompter } from "./approval.js"
import { AppError } from "../shared/errors.js"
import type { CliIo } from "./io.js"
import type { TuiIo } from "./tui.js"
import type { CliSession } from "./session.js"

export interface ReplOptions {
  session: CliSession
  io: CliIo
  mode: TaskMode
  /** 全屏 TUI；给了就用它更新标题栏状态，没给就是行式 REPL。 */
  tui?: TuiIo
  signal?: AbortSignal
}

export const SLASH_HELP = [
  "/help              本帮助",
  "/mode <模式>       切换 ask | plan | edit | autopilot",
  "/output-style      查看当前风格；或切换 Default | Proactive | Concise | Explanatory | Learning",
  "/diff              看当前工作区 diff（--stat）",
  "/files             上一次任务改动的文件",
  "/cost              上一次任务的用量与花费",
  "/status            上一次任务的状态",
  "/doctor            环境与配置诊断（含模型凭证）",
  "/resume <任务 id>  从检查点继续跑",
  "/exit              退出（Ctrl-D 同效）",
  "",
  "首次使用：交互式启动会引导写入 ~/.mod/credentials；也可用 ANTHROPIC_API_KEY。本地命令不需要凭证。",
].join("\n")

function formatOutputStyle(style: OutputStyle): string {
  return style.charAt(0).toUpperCase() + style.slice(1)
}

export async function runRepl(options: ReplOptions): Promise<number> {
  const { io, session } = options
  const tui = options.tui
  const prompter = createInteractivePrompter(io)
  let mode: TaskMode = options.mode
  let last: { taskId: string; result: DriveResult } | undefined

  /**
   * 模型凭证缺失不是"任务失败"，而是"还没开始"。
   *
   * 这里单独收口：不创建任务、不打印轮次/费用、不退出 REPL，
   * 用户配好环境变量后可以在新终端重新进入，或先 /doctor 排查。
   */
  const reportAuthFailure = (err: unknown): boolean => {
    if (!(err instanceof AppError) || err.code !== "MODEL_AUTH_FAILED") return false
    io.err(`${err.message}\n`)
    if (err.details?.reason !== "missing_credentials") {
      io.err("提示：运行 /doctor 查看当前后端与凭证状态；401/403 通常是 Key 无效、过期或无权限。\n")
    }
    tui?.setStatus("未配置模型")
    return true
  }

  const handleSlash = async (input: string): Promise<"continue" | "exit"> => {
    const [command, ...rest] = input.slice(1).split(/\s+/)
    const argument = rest.join(" ").trim()
    switch (command) {
      case "help":
        io.out(`${SLASH_HELP}\n`)
        return "continue"
      case "exit":
      case "quit":
        return "exit"
      case "mode": {
        const parsed = TaskModeSchema.safeParse(argument)
        if (!parsed.success) {
          io.err(`用法：/mode ${["ask", "plan", "edit", "autopilot"].join(" | ")}\n`)
          return "continue"
        }
        mode = parsed.data
        tui?.setMode(mode)
        io.out(`模式已切换为 ${mode}\n`)
        return "continue"
      }
      case "output-style": {
        if (!argument) {
          io.out(
            `当前输出风格：${formatOutputStyle(session.outputStyle)}\n` +
              `可选：${OUTPUT_STYLES.map(formatOutputStyle).join(" | ")}\n`,
          )
          return "continue"
        }
        const parsed = OutputStyleSchema.safeParse(argument.toLowerCase())
        if (!parsed.success) {
          io.err(
            `用法：/output-style ${OUTPUT_STYLES.map(formatOutputStyle).join(" | ")}\n`,
          )
          return "continue"
        }
        session.setOutputStyle(parsed.data)
        io.out(
          `输出风格已切换为 ${formatOutputStyle(parsed.data)}；从下一个任务开始生效。\n`,
        )
        return "continue"
      }
      case "diff": {
        const text = await session.diff(true)
        io.out(`${text.trimEnd() || "(工作区没有改动)"}\n`)
        return "continue"
      }
      case "files": {
        const files = last?.result.outcome?.changedFiles ?? []
        io.out(files.length > 0 ? `${files.join("\n")}\n` : "(本次会话还没有改动文件)\n")
        return "continue"
      }
      case "cost": {
        if (!last) {
          io.out("(还没有跑过任务)\n")
          return "continue"
        }
        const usage = last.result.usage
        const counters = last.result.metrics.counters
        io.out(
          usage
            ? `轮次 ${usage.rounds} · 工具调用 ${usage.toolCalls} · tokens ${usage.inputTokens}/${usage.outputTokens} · $${usage.costUsd.toFixed(4)}\n`
            : "(无用量记录)\n",
        )
        const policyCounters = Object.entries(counters).filter(([key]) =>
          key.startsWith("policy.decision."),
        )
        if (policyCounters.length > 0) {
          io.out(`${policyCounters.map(([key, value]) => `${key}=${value}`).join(" · ")}\n`)
        }
        return "continue"
      }
      case "status": {
        if (!last) {
          io.out("(还没有跑过任务)\n")
          return "continue"
        }
        const state = await session.runtime.store.getTask(last.taskId)
        io.out(`${last.taskId} · ${state?.status ?? "unknown"}\n`)
        return "continue"
      }
      case "doctor": {
        const text = await session.doctorText()
        io.out(text.endsWith("\n") ? text : `${text}\n`)
        return "continue"
      }
      case "resume": {
        if (!argument) {
          io.err("用法：/resume <任务 id>\n")
          return "continue"
        }
        tui?.setStatus("运行中")
        let result: DriveResult
        try {
          result = await session.resumeTask(argument, {
            resolveApproval: prompter,
            ...(options.signal ? { signal: options.signal } : {}),
          })
        } catch (err) {
          if (reportAuthFailure(err)) return "continue"
          throw err
        }
        last = { taskId: argument, result }
        tui?.setStatus(result.exitCode === EXIT_BLOCKED ? "待审批" : "就绪")
        return "continue"
      }
      default:
        io.err(`未知命令：/${command}（/help 看全部）\n`)
        return "continue"
    }
  }

  io.out(`mod-agent · 工作区 ${session.runtime.workspaceRoot} · 模式 ${mode}\n`)
  io.out("输入需求即开始，/help 看命令，Ctrl-D 退出。\n")

  for (;;) {
    const line = await io.ask("\n> ")
    if (line === null) return EXIT_OK
    const trimmed = line.trim()
    if (trimmed.length === 0) continue

    if (trimmed.startsWith("/")) {
      if ((await handleSlash(trimmed)) === "exit") return EXIT_OK
      continue
    }

    tui?.setStatus("运行中")
    let result: DriveResult & { taskId: string }
    try {
      result = await session.runOnce({
        prompt: trimmed,
        mode,
        ...(options.signal ? { signal: options.signal } : {}),
        resolveApproval: prompter,
      })
    } catch (err) {
      if (reportAuthFailure(err)) continue
      throw err
    }
    last = { taskId: result.taskId, result }
    tui?.setStatus(result.exitCode === EXIT_BLOCKED ? "待审批" : "就绪")
    if (result.exitCode === EXIT_BLOCKED) {
      io.err("任务被中断或卡在审批上；改完配置可用 /resume 继续。\n")
    } else if (result.exitCode !== EXIT_OK) {
      io.err(`任务未成功完成（退出码 ${result.exitCode}）。\n`)
    }
  }
}
