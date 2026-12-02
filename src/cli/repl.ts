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
  "/paste             逐行输入多行需求；单独输入 . 结束，/cancel 取消",
  "/mode <模式>       切换 ask | plan | edit | autopilot",
  "/model [id]        查看当前模型；给 id 则换模型（同一后端内）",
  "/models [list | use <id>]  列出或切换模型档案（可跨 Provider）",
  "/output-style      查看当前风格；或切换 Default | Proactive | Concise | Explanatory | Learning",
  "/diff              看当前工作区 diff（--stat）",
  "/files             上一次任务改动的文件",
  "/cost              上一次任务的用量与花费",
  "/status            上一次任务的状态",
  "/tasks [数量]      最近任务列表（默认 10，最多 50）",
  "/task <任务 id>    查看任务详情、用量与检查点",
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
   * 模型没准备好不是"任务失败"，而是"还没开始"。
   *
   * 两种原因都收口在这里：缺凭证、缺模型名。都不创建任务、不打印轮次/费用、
   * 不退出 REPL —— 用户要先有 `/doctor`、`/model` 这些入口把配置补齐。
   */
  const reportNotReady = (err: unknown): boolean => {
    if (!(err instanceof AppError)) return false
    if (err.code === "MODEL_AUTH_FAILED") {
      io.err(`${err.message}\n`)
      if (err.details?.reason !== "missing_credentials") {
        io.err(
          "提示：运行 /doctor 查看当前后端与凭证状态；401/403 通常是 Key 无效、过期或无权限。\n",
        )
      }
      tui?.setStatus("未配置模型")
      return true
    }
    if (err.details?.reason === "missing_model") {
      io.err(`${err.message}\n`)
      tui?.setStatus("未指定模型")
      return true
    }
    return false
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
      case "model": {
        const auth = session.providerInfo
        const endpoint = auth?.baseUrl ? ` · 端点 ${auth.baseUrl}` : ""
        if (!argument) {
          io.out(
            `当前模型 ${session.modelName ?? "(provider default)"} · 后端 ${auth?.id ?? "未知"}${endpoint}\n` +
              "切换：/model <id>（只能在同一后端内）；跨后端请退出后用 --provider / --base-url 重启。\n",
          )
          return "continue"
        }
        try {
          const switched = await session.switchModel(argument)
          io.out(
            `已切换：模型 ${argument} · 后端 ${switched.id}` +
              `${switched.baseUrl ? ` · 端点 ${switched.baseUrl}` : ""}\n`,
          )
          if (switched.authRequired && !switched.credentialsPresent) {
            io.err(`当前后端缺少凭证；任务会在创建前被拦下，先 /doctor 查看。\n`)
            tui?.setStatus("未配置模型")
          } else {
            tui?.setStatus("就绪")
          }
        } catch (err) {
          if (err instanceof AppError && err.code === "INVALID_INPUT") {
            io.err(`${err.message}\n`)
            return "continue"
          }
          throw err
        }
        return "continue"
      }
      case "models": {
        const [action, id] = argument.split(/\s+/, 2)
        try {
          if (!action || action === "list") {
            const profiles = await session.listModelProfiles()
            if (profiles.length === 0) {
              io.out("尚无模型档案。使用 mod models add 创建一个。\n")
              return "continue"
            }
            io.out("模型档案：\n")
            for (const profile of profiles) {
              const active =
                profile.model === session.modelName &&
                profile.provider === session.providerInfo?.id &&
                profile.baseUrl === session.providerInfo?.baseUrl &&
                (profile.credentialRef ?? profile.id) === session.activeCredentialRef
              io.out(
                `  ${active ? "●" : " "} ${profile.id} · ${profile.provider} · ${profile.model} · ${profile.baseUrl}\n`,
              )
            }
            io.out("切换：/models use <id>\n")
            return "continue"
          }
          if (action === "use" && id) {
            const switched = await session.switchProfile(id)
            io.out(
              `已切换模型档案 ${id}：${session.modelName ?? "(provider default)"} · ${switched.id}` +
                `${switched.baseUrl ? ` · ${switched.baseUrl}` : ""}\n`,
            )
            if (switched.authRequired && !switched.credentialsPresent) {
              io.err("当前档案缺少凭证；运行 mod models set-key <id> 后即可使用。\n")
              tui?.setStatus("未配置模型")
            } else {
              tui?.setStatus("就绪")
            }
            return "continue"
          }
        } catch (err) {
          io.err(`${err instanceof Error ? err.message : String(err)}\n`)
          return "continue"
        }
        io.err("用法：/models [list | use <id>]\n")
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
          io.err(`用法：/output-style ${OUTPUT_STYLES.map(formatOutputStyle).join(" | ")}\n`)
          return "continue"
        }
        session.setOutputStyle(parsed.data)
        io.out(`输出风格已切换为 ${formatOutputStyle(parsed.data)}；从下一个任务开始生效。\n`)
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
      case "tasks": {
        const limit = argument ? Number(argument) : 10
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
          io.err("用法：/tasks [数量]（1–50，默认 10）\n")
          return "continue"
        }
        const tasks = (await session.runtime.store.listTasks())
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, limit)
        if (tasks.length === 0) {
          io.out("(暂无任务)\n")
          return "continue"
        }
        io.out(`最近 ${tasks.length} 个任务：\n`)
        for (const task of tasks) {
          const title = task.title.replace(/\s+/g, " ").slice(0, 80)
          io.out(`  ${task.id} · ${task.status} · ${task.mode} · ${title}\n`)
        }
        return "continue"
      }
      case "task": {
        if (!argument) {
          io.err("用法：/task <任务 id>\n")
          return "continue"
        }
        const task = await session.runtime.store.getTask(argument)
        if (!task) {
          io.err(`找不到任务：${argument}\n`)
          return "continue"
        }
        const elapsedMs = Math.max(0, Date.parse(task.updatedAt) - Date.parse(task.createdAt))
        const checkpoint = await session.runtime.store.latestCheckpoint(task.id)
        const recentEvents = (await session.runtime.store.readAllEvents(task.id)).slice(-8)
        io.out(
          [
            `任务 ${task.id}`,
            `状态：${task.status} · 模式：${task.mode}`,
            `标题：${task.title.replace(/\s+/g, " ").slice(0, 120)}`,
            `创建：${task.createdAt} · 更新：${task.updatedAt} · 活跃跨度：${elapsedMs}ms`,
            `用量：${task.usage.rounds} 轮 · ${task.usage.toolCalls} 次工具调用 · tokens ${task.usage.inputTokens}/${task.usage.outputTokens} · ${task.usage.costUsd.toFixed(4)}`,
            `预算：最多 ${task.budget.maxRounds} 轮 · ${task.budget.maxToolCalls} 次工具调用 · ${task.budget.maxCostUsd.toFixed(2)}`,
            `工作区：${task.workspaceRoot}`,
            checkpoint
              ? `检查点：v${checkpoint.version} · ${checkpoint.status} · 已完成步骤 ${checkpoint.completedStepIds.length} · 改动文件 ${checkpoint.changedFiles.length}`
              : "检查点：暂无",
            ...(task.lastErrorCode ? [`最近错误：${task.lastErrorCode}`] : []),
            ...(task.cancelRequestedAt ? [`取消请求：${task.cancelRequestedAt}`] : []),
            `最近事件（最多 ${recentEvents.length} 条）：`,
            ...recentEvents.map((event) => `  #${event.seq} ${event.timestamp} · ${event.type}`),
          ].join("\n") + "\n",
        )
        if (checkpoint?.changedFiles.length) {
          const changedFiles = checkpoint.changedFiles.map((file) => `  ${file}`).join("\n")
          io.out(`检查点涉及文件：\n${changedFiles}\n`)
        }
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
          if (reportNotReady(err)) return "continue"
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

    let prompt = trimmed
    if (trimmed === "/paste") {
      io.out("多行输入模式：逐行输入需求，单独输入 . 结束，输入 /cancel 取消。\n")
      const lines: string[] = []
      let cancelled = false
      for (;;) {
        const next = await io.ask("... ")
        if (next === null) return EXIT_OK
        if (next.trim() === ".") break
        if (next.trim() === "/cancel") {
          cancelled = true
          break
        }
        lines.push(next)
      }
      if (cancelled) {
        io.out("已取消多行输入。\n")
        continue
      }
      prompt = lines.join("\n").trim()
      if (prompt.length === 0) continue
    } else if (trimmed.startsWith("/")) {
      if ((await handleSlash(trimmed)) === "exit") return EXIT_OK
      continue
    }

    tui?.setStatus("运行中")
    let result: DriveResult & { taskId: string }
    try {
      result = await session.runOnce({
        prompt,
        mode,
        ...(options.signal ? { signal: options.signal } : {}),
        resolveApproval: prompter,
      })
    } catch (err) {
      if (reportNotReady(err)) continue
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
