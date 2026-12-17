/**
 * 交互式会话（REPL）。
 *
 * 交互模式与 `--print` 跑的是同一条 `session.runOnce()`，区别只在谁回答审批：
 * 交互模式由人回答，`--print` 一律拒绝。两条路径共用同一个驱动器，
 * 交互与 headless 的语义保持一致。
 */

import { EXIT_BLOCKED, EXIT_OK, type DriveResult } from '../../runtime/driver'
import {
  OUTPUT_STYLES,
  OutputStyleSchema,
  TaskModeSchema,
  type OutputStyle,
  type TaskMode,
} from '../../shared/contracts'
import { createInteractivePrompter } from '../approval'
import { AppError } from '../../shared/errors'
import type { CliIo } from '../io'
import type { TuiIo } from './tui'
import type { CliSession } from '../session'
import { profileBaseUrl } from '../../model/profiles'
import { formatWorkspacePath } from './text'

interface ReplOptions {
  session: CliSession
  io: CliIo
  mode: TaskMode
  /** 全屏 TUI；给了就用它更新标题栏状态，没给就是行式 REPL。 */
  tui?: TuiIo
  signal?: AbortSignal
}

export const SLASH_HELP = [
  '/help              本帮助',
  '/paste             逐行输入多行需求；单独输入 . 结束，/cancel 取消',
  '/mode <模式>       切换 ask | plan | edit | autopilot',
  '/model [id]        查看当前模型；给 id 则换模型（同一后端内）',
  '/models [list | use <id>]  列出或切换模型档案（可跨 Provider）',
  '/output-style      查看当前风格；或切换 Default | Proactive | Concise | Explanatory | Learning',
  '/diff              看当前工作区 diff（--stat）',
  '/files             上一次任务改动的文件',
  '/cost              上一次任务的用量与花费',
  '/status            上一次任务的状态',
  '/doctor            环境与配置诊断（含模型凭证）',
  '/resume <任务 id>  从检查点继续跑',
  '/exit              退出（Ctrl-D 同效）',
  '',
  '凭证：首次交互启动会引导配置，也可用 ANTHROPIC_API_KEY；本地命令不需要。',
].join('\n')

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
   * 模型没准备好属于"还没开始"，不算任务失败。
   *
   * 缺凭证、缺模型名都在这里处理：不创建任务、不打印轮次/费用、
   * 不退出 REPL，用户需要 `/doctor`、`/model` 这些入口补齐配置。
   */
  const reportNotReady = (err: unknown): boolean => {
    if (!(err instanceof AppError)) return false
    if (err.code === 'MODEL_AUTH_FAILED') {
      io.err(`${err.message}\n`)
      if (err.details?.reason !== 'missing_credentials') {
        io.err('运行 /doctor 查看后端与凭证状态；401/403 通常是 Key 无效或无权限。\n')
      }
      tui?.setStatus('未配置模型')
      return true
    }
    if (err.details?.reason === 'missing_model') {
      io.err(`${err.message}\n`)
      tui?.setStatus('未指定模型')
      return true
    }
    return false
  }

  const handleSlash = async (input: string): Promise<'continue' | 'exit'> => {
    // `command` 可能为 undefined（输入只有一个 `/`），默认空串让 switch 落在 default 分支
    const [command = '', ...rest] = input.slice(1).split(/\s+/)
    const argument = rest.join(' ').trim()
    switch (command) {
      case 'help':
        io.out(`${SLASH_HELP}\n`)
        return 'continue'
      case 'exit':
      case 'quit':
        return 'exit'
      case 'mode': {
        const parsed = TaskModeSchema.safeParse(argument)
        if (!parsed.success) {
          io.err(`用法：/mode ${['ask', 'plan', 'edit', 'autopilot'].join(' | ')}\n`)
          return 'continue'
        }
        mode = parsed.data
        tui?.setMode(mode)
        io.out(`模式已切换为 ${mode}\n`)
        return 'continue'
      }
      case 'model': {
        const auth = session.providerInfo
        const endpoint = auth?.baseUrl ? ` · 端点 ${auth.baseUrl}` : ''
        if (!argument) {
          io.out(
            `当前模型 ${session.modelName ?? '(provider default)'} · 后端 ${auth?.id ?? '未知'}${endpoint}\n` +
              '切换：/model <id>（限同一后端）；跨后端请用 --provider / --base-url 重启。\n',
          )
          return 'continue'
        }
        try {
          const switched = await session.switchModel(argument)
          io.out(
            `已切换：模型 ${argument} · 后端 ${switched.id}` +
              `${switched.baseUrl ? ` · 端点 ${switched.baseUrl}` : ''}\n`,
          )
          if (switched.authRequired && !switched.credentialsPresent) {
            io.err(`当前后端缺少凭证，运行 /doctor 查看。\n`)
            tui?.setStatus('未配置模型')
          } else {
            tui?.setStatus('就绪')
          }
        } catch (err) {
          if (err instanceof AppError && err.code === 'INVALID_INPUT') {
            io.err(`${err.message}\n`)
            return 'continue'
          }
          throw err
        }
        return 'continue'
      }
      case 'models': {
        const [action, id] = argument.split(/\s+/, 2)
        try {
          if (!action || action === 'list') {
            const profiles = await session.listModelProfiles()
            if (profiles.length === 0) {
              io.out('尚无模型档案。使用 mod models add 创建一个。\n')
              return 'continue'
            }
            io.out('模型档案：\n')
            for (const profile of profiles) {
              const active = profile.id === session.activeProfile
              io.out(
                `  ${active ? '●' : ' '} ${profile.id} · ${profile.provider} · ${profile.model} · ${profileBaseUrl(profile)}\n`,
              )
            }
            io.out('切换：/models use <id>\n')
            return 'continue'
          }
          if (action === 'use' && id) {
            const switched = await session.switchProfile(id)
            io.out(
              `已切换模型档案 ${id}：${session.modelName ?? '(provider default)'} · ${switched.id}` +
                `${switched.baseUrl ? ` · ${switched.baseUrl}` : ''}\n`,
            )
            if (switched.authRequired && !switched.credentialsPresent) {
              io.err('当前档案缺少凭证，运行 mod models set-key <id>。\n')
              tui?.setStatus('未配置模型')
            } else {
              tui?.setStatus('就绪')
            }
            return 'continue'
          }
        } catch (err) {
          io.err(`${err instanceof Error ? err.message : String(err)}\n`)
          return 'continue'
        }
        io.err('用法：/models [list | use <id>]\n')
        return 'continue'
      }
      case 'output-style': {
        if (!argument) {
          io.out(
            `当前输出风格：${formatOutputStyle(session.outputStyle)}\n` +
              `可选：${OUTPUT_STYLES.map(formatOutputStyle).join(' | ')}\n`,
          )
          return 'continue'
        }
        const parsed = OutputStyleSchema.safeParse(argument.toLowerCase())
        if (!parsed.success) {
          io.err(`用法：/output-style ${OUTPUT_STYLES.map(formatOutputStyle).join(' | ')}\n`)
          return 'continue'
        }
        session.setOutputStyle(parsed.data)
        io.out(`输出风格已切换为 ${formatOutputStyle(parsed.data)}；从下一个任务开始生效。\n`)
        return 'continue'
      }
      case 'diff': {
        const text = await session.diff(true)
        io.out(`${text.trimEnd() || '(工作区没有改动)'}\n`)
        return 'continue'
      }
      case 'files': {
        const files = last?.result.outcome?.changedFiles ?? []
        io.out(files.length > 0 ? `${files.join('\n')}\n` : '(本次会话还没有改动文件)\n')
        return 'continue'
      }
      case 'cost': {
        if (!last) {
          io.out('(还没有跑过任务)\n')
          return 'continue'
        }
        const usage = last.result.usage
        const counters = last.result.metrics.counters
        io.out(
          usage
            ? `轮次 ${usage.rounds} · 工具调用 ${usage.toolCalls} · tokens ${usage.inputTokens}/${usage.outputTokens} · $${usage.costUsd.toFixed(4)}\n`
            : '(无用量记录)\n',
        )
        const policyCounters = Object.entries(counters).filter(([key]) =>
          key.startsWith('policy.decision.'),
        )
        if (policyCounters.length > 0) {
          io.out(`${policyCounters.map(([key, value]) => `${key}=${value}`).join(' · ')}\n`)
        }
        return 'continue'
      }
      case 'status': {
        if (!last) {
          io.out('(还没有跑过任务)\n')
          return 'continue'
        }
        const state = await session.runtime.store.getTask(last.taskId)
        io.out(`${last.taskId} · ${state?.status ?? 'unknown'}\n`)
        return 'continue'
      }
      case 'doctor': {
        const text = await session.doctorText()
        io.out(text.endsWith('\n') ? text : `${text}\n`)
        return 'continue'
      }
      case 'resume': {
        if (!argument) {
          io.err('用法：/resume <任务 id>\n')
          return 'continue'
        }
        tui?.setStatus('运行中')
        let result: DriveResult
        try {
          result = await session.resumeTask(argument, {
            resolveApproval: prompter,
            ...(options.signal ? { signal: options.signal } : {}),
          })
        } catch (err) {
          if (reportNotReady(err)) return 'continue'
          throw err
        }
        last = { taskId: argument, result }
        tui?.setStatus(result.exitCode === EXIT_BLOCKED ? '待审批' : '就绪')
        return 'continue'
      }
      default:
        io.err(`未知命令：/${command}（/help 看全部）\n`)
        return 'continue'
    }
  }

  // 启动横幅只在普通滚动历史 / 行式输出里打印；全屏 TUI 自带标题栏。
  // 状态以 TUI 当前值为准（可能在会话打开前已被标成"未配置模型"）。
  if (tui?.screen !== 'fullscreen') {
    const auth = session.providerInfo
    const status =
      tui?.getStatus?.() ?? (auth?.authRequired && !auth.credentialsPresent ? '未配置模型' : '就绪')
    const model = session.modelName ?? '默认模型'
    const workspace = formatWorkspacePath(session.runtime.workspaceRoot)
    if (tui?.splash) {
      tui.splash({ workspace, model, mode, status })
    } else {
      io.out(`🤖 mod-agent · ${model} · ${mode}\n`)
      const statusText = status === '就绪' ? '✓ 就绪' : `⚠ ${status}`
      io.out(`📁 ${workspace} · ${statusText} · 输入任务开始，/help 查看命令\n`)
    }
  }

  let asked = false
  for (;;) {
    const line = await io.ask(asked ? '\n> ' : '> ')
    asked = true
    if (line === null) return EXIT_OK
    const trimmed = line.trim()
    if (trimmed.length === 0) continue

    let prompt = trimmed
    if (trimmed === '/paste') {
      io.out('多行输入模式：逐行输入需求，单独输入 . 结束，输入 /cancel 取消。\n')
      const lines: string[] = []
      let cancelled = false
      for (;;) {
        const next = await io.ask('... ')
        if (next === null) return EXIT_OK
        if (next.trim() === '.') break
        if (next.trim() === '/cancel') {
          cancelled = true
          break
        }
        lines.push(next)
      }
      if (cancelled) {
        io.out('已取消多行输入。\n')
        continue
      }
      prompt = lines.join('\n').trim()
      if (prompt.length === 0) continue
    } else if (trimmed.startsWith('/')) {
      if ((await handleSlash(trimmed)) === 'exit') return EXIT_OK
      continue
    }

    tui?.setStatus('运行中')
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
    tui?.setStatus(result.exitCode === EXIT_BLOCKED ? '待审批' : '就绪')
    if (result.exitCode === EXIT_BLOCKED) {
      io.err('任务被中断或卡在审批上；改完配置可用 /resume 继续。\n')
    } else if (result.exitCode !== EXIT_OK) {
      io.err(`任务未成功完成（退出码 ${result.exitCode}）。\n`)
    }
  }
}
