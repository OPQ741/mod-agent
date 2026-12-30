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
import { readVersion } from '../args'
import { createPaletteFor, detectUiCapabilities, type Palette } from './shared/color'
import { selectSymbols, type Symbols } from './shared/symbols'
import { THEME_NAMES, resolveTheme, type ThemeName } from './shared/theme'
import { formatChangedFiles, formatUsageSummary } from './output/presenters/result-presenter'
import { formatWorkspacePath } from './shared/text'

interface ReplOptions {
  session: CliSession
  io: CliIo
  mode: TaskMode
  /** 全屏 TUI；给了就用它更新标题栏状态，没给就是行式 REPL。 */
  tui?: TuiIo
  /** 配置加载阶段的警告，统一放到启动横幅之后打印。 */
  startupWarnings?: string[]
  signal?: AbortSignal
  /** 终端配色主题（`--theme` 或 `settings.ui.theme`）。 */
  theme?: string
  /** 强制 ASCII 符号（`--ascii`）。 */
  ascii?: boolean
}

export const SLASH_HELP = [
  '/help              本帮助',
  '/paste             逐行输入多行需求；单独输入 . 结束，/cancel 取消',
  '/mode <模式>       切换 ask | plan | edit | autopilot',
  '/model [id]        查看当前模型；给 id 则换模型（同一后端内）',
  '/models [list | use <id>]  列出或切换模型档案（可跨 Provider）',
  '/output-style      查看当前风格；或切换 Default | Proactive | Concise | Explanatory | Learning',
  '/theme [名称]      查看或切换终端主题：default | high-contrast | mono',
  '/diff              看当前工作区 diff（/diff --stat 只看统计）',
  '/files             上一次任务改动的文件',
  '/cost              上一次任务的用量与花费',
  '/status            当前任务或上一次任务的状态',
  '/doctor            环境与配置诊断（含模型凭证）',
  '/resume <任务 id>  从检查点继续跑',
  '/exit              退出（Ctrl-D 同效）',
  '',
  '凭证：首次交互启动会引导配置，也可用 ANTHROPIC_API_KEY；本地命令不需要。',
].join('\n')

function formatOutputStyle(style: OutputStyle): string {
  return style.charAt(0).toUpperCase() + style.slice(1)
}

/** /help 的命令名高亮；纯文本环境下原样返回，保持与 SLASH_HELP 一致。 */
function formatSlashHelp(palette: Palette): string {
  if (!palette.enabled) return SLASH_HELP
  return SLASH_HELP.split('\n')
    .map((line) => {
      if (!line.startsWith('/')) return palette.dim(line)
      const match = /^(\S+)(\s+)(.*)$/.exec(line)
      if (!match) return palette.accent(line)
      return `${palette.accent(match[1] ?? '')}${match[2] ?? ''}${palette.dim(match[3] ?? '')}`
    })
    .join('\n')
}

export async function runRepl(options: ReplOptions): Promise<number> {
  const { io, session } = options
  const tui = options.tui
  const capabilities = detectUiCapabilities(io)
  const effectiveCapabilities = options.ascii
    ? { ...capabilities, unicode: false, hyperlinks: false }
    : capabilities
  const symbols: Symbols = selectSymbols(effectiveCapabilities)
  let themeName: ThemeName = resolveTheme(options.theme).id as ThemeName
  let palette: Palette = createPaletteFor(effectiveCapabilities, themeName)
  /** 写已知安全的彩色文本：TUI 保留 SGR，纯文本 io 直接输出。 */
  const emit = (text: string): void => {
    const payload = text.endsWith('\n') ? text : `${text}\n`
    if (tui?.rich) tui.rich(payload)
    else io.out(payload)
  }
  /** 写错误提示：保留本层上的红色 ✗ 等 SGR，不被 TUI 的错误通道剥掉。 */
  const emitErr = (text: string): void => {
    const payload = text.endsWith('\n') ? text : `${text}\n`
    if (tui?.richErr) tui.richErr(payload)
    else io.err(payload)
  }
  const prompter = createInteractivePrompter(io)
  let mode: TaskMode = options.mode
  let last: { taskId: string; result: DriveResult } | undefined
  const pendingPrompts: string[] = []

  /**
   * 模型没准备好属于"还没开始"，不算任务失败。
   *
   * 缺凭证、缺模型名都在这里处理：不创建任务、不打印轮次/费用、
   * 不退出 REPL，用户需要 `/doctor`、`/model` 这些入口补齐配置。
   */
  const reportNotReady = (err: unknown): boolean => {
    if (!(err instanceof AppError)) return false
    if (err.code === 'MODEL_AUTH_FAILED') {
      emitErr(`${palette.error(symbols.fail)} ${err.message}`)
      if (err.details?.reason !== 'missing_credentials') {
        emitErr(
          `${palette.warn(symbols.warn)} 运行 ${palette.accent('/doctor')} 查看后端与凭证状态；401/403 通常是 Key 无效或无权限。`,
        )
      }
      tui?.setStatus('未配置模型')
      return true
    }
    if (err.details?.reason === 'missing_model') {
      emitErr(`${palette.error(symbols.fail)} ${err.message}`)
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
        emit(formatSlashHelp(palette))
        return 'continue'
      case 'exit':
      case 'quit':
        return 'exit'
      case 'mode': {
        const parsed = TaskModeSchema.safeParse(argument)
        if (!parsed.success) {
          emitErr(
            `${palette.error(symbols.fail)} ${palette.warn('用法：')}${palette.accent(`/mode ${['ask', 'plan', 'edit', 'autopilot'].join(' | ')}`)}`,
          )
          return 'continue'
        }
        mode = parsed.data
        tui?.setMode(mode)
        emit(`${palette.success(symbols.ok)} 模式已切换为 ${palette.accent(mode)}`)
        return 'continue'
      }
      case 'model': {
        const auth = session.providerInfo
        const endpoint = auth?.baseUrl ? ` · 端点 ${palette.path(auth.baseUrl)}` : ''
        if (!argument) {
          emit(
            `${symbols.model} 当前模型 ${palette.accent(session.modelName ?? '(provider default)')} · 后端 ${palette.accent(auth?.id ?? '未知')}${endpoint}`,
          )
          emit(
            palette.dim(
              '切换：/model <id>（限同一后端）；跨后端请用 --provider / --base-url 重启。',
            ),
          )
          return 'continue'
        }
        try {
          const switched = await session.switchModel(argument)
          emit(
            `${palette.success(symbols.ok)} 已切换：模型 ${palette.accent(argument)} · 后端 ${palette.accent(switched.id)}` +
              `${switched.baseUrl ? ` · 端点 ${palette.path(switched.baseUrl)}` : ''}`,
          )
          if (switched.authRequired && !switched.credentialsPresent) {
            emitErr(palette.warn(`${symbols.warn} 当前后端缺少凭证，运行 /doctor 查看。`))
            tui?.setStatus('未配置模型')
          } else {
            tui?.setStatus('就绪')
          }
        } catch (err) {
          if (err instanceof AppError && err.code === 'INVALID_INPUT') {
            emitErr(`${palette.error(symbols.fail)} ${err.message}`)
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
              emit(palette.dim('尚无模型档案。使用 mod models add 创建一个。'))
              return 'continue'
            }
            emit(`${symbols.profiles} ${palette.accent('模型档案')}：`)
            for (const profile of profiles) {
              const active = profile.id === session.activeProfile
              emit(
                `  ${active ? palette.success(symbols.active) : ' '} ${active ? palette.accent(profile.id) : profile.id} · ${profile.provider} · ${profile.model} · ${profileBaseUrl(profile)}`,
              )
            }
            emit(palette.dim('切换：/models use <id>'))
            return 'continue'
          }
          if (action === 'use' && id) {
            const switched = await session.switchProfile(id)
            emit(
              `${palette.success(symbols.ok)} 已切换模型档案 ${palette.accent(id)}：${session.modelName ?? '(provider default)'} · ${switched.id}` +
                `${switched.baseUrl ? ` · ${palette.path(switched.baseUrl)}` : ''}`,
            )
            if (switched.authRequired && !switched.credentialsPresent) {
              emitErr(
                palette.warn(`${symbols.warn} 当前档案缺少凭证，运行 mod models set-key <id>。`),
              )
              tui?.setStatus('未配置模型')
            } else {
              tui?.setStatus('就绪')
            }
            return 'continue'
          }
        } catch (err) {
          emitErr(
            `${palette.error(symbols.fail)} ${err instanceof Error ? err.message : String(err)}`,
          )
          return 'continue'
        }
        emitErr(`${palette.error(symbols.fail)} ${palette.warn('用法：/models [list | use <id>]')}`)
        return 'continue'
      }
      case 'output-style': {
        if (!argument) {
          emit(
            `${symbols.style} 当前输出风格：${palette.accent(formatOutputStyle(session.outputStyle))}`,
          )
          emit(palette.dim(`可选：${OUTPUT_STYLES.map(formatOutputStyle).join(' | ')}`))
          return 'continue'
        }
        const parsed = OutputStyleSchema.safeParse(argument.toLowerCase())
        if (!parsed.success) {
          emitErr(
            `${palette.error(symbols.fail)} ${palette.warn('用法：')}${palette.accent(`/output-style ${OUTPUT_STYLES.map(formatOutputStyle).join(' | ')}`)}`,
          )
          return 'continue'
        }
        session.setOutputStyle(parsed.data)
        emit(
          `${palette.success(symbols.ok)} 输出风格已切换为 ${palette.accent(formatOutputStyle(parsed.data))}；从下一个任务开始生效。`,
        )
        return 'continue'
      }
      case 'theme': {
        if (!argument) {
          emit(`${symbols.style} 当前主题：${palette.accent(themeName)}`)
          emit(palette.dim(`可选：${THEME_NAMES.join(' | ')}`))
          return 'continue'
        }
        const next = argument.toLowerCase()
        if (!(THEME_NAMES as readonly string[]).includes(next)) {
          emitErr(
            `${palette.error(symbols.fail)} ${palette.warn('用法：')}${palette.accent(`/theme ${THEME_NAMES.join(' | ')}`)}`,
          )
          return 'continue'
        }
        themeName = next as ThemeName
        palette = createPaletteFor(effectiveCapabilities, themeName)
        tui?.setTheme?.(themeName)
        emit(`${palette.success(symbols.ok)} 主题已切换为 ${palette.accent(themeName)}`)
        return 'continue'
      }
      case 'diff': {
        const text = await session.diff(argument === '--stat')
        if (text.trim().length === 0) emit(palette.dim(`${symbols.stats} (工作区没有改动)`))
        else emit(`${symbols.stats} ${palette.accent('工作区改动')}\n${text.trimEnd()}`)
        return 'continue'
      }
      case 'files': {
        const files = last?.result.outcome?.changedFiles ?? []
        const list = formatChangedFiles(files, {
          heading: (text) => palette.accent(text),
          path: (text) => palette.path(text),
        })
        if (list.length > 0) {
          emit(`${symbols.files} ${list}`)
        } else {
          emit(palette.dim(`${symbols.files} (本次会话还没有改动文件)`))
        }
        return 'continue'
      }
      case 'cost': {
        if (!last) {
          emit(palette.dim(`${symbols.cost} (还没有跑过任务)`))
          return 'continue'
        }
        const usage = last.result.usage
        const counters = last.result.metrics.counters
        if (usage) {
          emit(
            `${symbols.cost} ${formatUsageSummary(usage, {
              accent: (text) => palette.accent(text),
              success: (text) => palette.success(text),
            })}`,
          )
        } else {
          emit(palette.dim(`${symbols.cost} (无用量记录)`))
        }
        const policyCounters = Object.entries(counters).filter(([key]) =>
          key.startsWith('policy.decision.'),
        )
        if (policyCounters.length > 0) {
          emit(palette.dim(policyCounters.map(([key, value]) => `${key}=${value}`).join(' · ')))
        }
        return 'continue'
      }
      case 'status': {
        const activeTaskId = session.activeTaskId
        if (activeTaskId) {
          const state = await session.runtime.store.getTask(activeTaskId)
          const rawStatus = state?.status ?? 'running'
          const label = rawStatus === 'executing' ? '运行中' : rawStatus
          emit(`${symbols.pinned} ${palette.accent(activeTaskId)} · ${palette.warn(label)}`)
          const snapshot = tui?.getRunningStatus?.()
          if (snapshot) emit(`  ${palette.dim(snapshot)}`)
          return 'continue'
        }
        if (!last) {
          emit(palette.dim(`${symbols.pinned} (还没有跑过任务)`))
          return 'continue'
        }
        const state = await session.runtime.store.getTask(last.taskId)
        const status = state?.status ?? 'unknown'
        const statusTone =
          status === 'completed'
            ? palette.success(status)
            : status === 'failed' || status === 'cancelled'
              ? palette.error(status)
              : palette.warn(status)
        emit(`${symbols.pinned} ${palette.accent(last.taskId)} · ${statusTone}`)
        return 'continue'
      }
      case 'doctor': {
        const text = await session.doctorText(palette)
        emit(text.endsWith('\n') ? text.slice(0, -1) : text)
        return 'continue'
      }
      case 'resume': {
        if (!argument) {
          emitErr(`${palette.error(symbols.fail)} ${palette.warn('用法：/resume <任务 id>')}`)
          return 'continue'
        }
        tui?.taskStarted?.(`继续任务 ${argument}`)
        tui?.setStatus('运行中')
        tui?.setBusyInput?.(handleRunningInput)
        let result: DriveResult
        try {
          result = await session.resumeTask(argument, {
            resolveApproval: prompter,
            ...(options.signal ? { signal: options.signal } : {}),
          })
        } catch (err) {
          if (reportNotReady(err)) return 'continue'
          throw err
        } finally {
          tui?.setBusyInput?.(undefined)
        }
        last = { taskId: argument, result }
        tui?.setStatus(result.exitCode === EXIT_BLOCKED ? '待审批' : '就绪')
        return 'continue'
      }
      default:
        emitErr(
          `${palette.error(symbols.fail)} 未知命令：${palette.accent(`/${command}`)}（${palette.dim('/help 看全部')}）`,
        )
        return 'continue'
    }
  }

  const handleRunningInput = (line: string): void => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    if (trimmed.startsWith('/')) {
      const command = trimmed.slice(1).split(/\s+/u)[0] ?? ''
      if (command === 'status') {
        void handleSlash(trimmed).catch((err: unknown) => {
          emitErr(
            `${palette.error(symbols.fail)} ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      } else {
        emit(
          `${palette.warn(symbols.warn)} 任务运行中，目前只支持 ${palette.accent('/status')}；其他命令请在任务结束后输入。`,
        )
      }
      return
    }
    const preview = trimmed.length > 60 ? `${trimmed.slice(0, 59)}…` : trimmed
    pendingPrompts.push(trimmed)
    emit(
      `${palette.dim(`${symbols.queued} 已排队：`)}${palette.accent(preview)}${palette.dim('（当前任务完成后执行）')}`,
    )
  }
  const runPromptTask = async (prompt: string): Promise<void> => {
    tui?.taskStarted?.(prompt)
    tui?.setStatus('运行中')
    tui?.setBusyInput?.(handleRunningInput)
    let result: (DriveResult & { taskId: string }) | undefined
    try {
      result = await session.runOnce({
        prompt,
        mode,
        ...(options.signal ? { signal: options.signal } : {}),
        resolveApproval: prompter,
      })
    } catch (err) {
      if (reportNotReady(err)) return
      throw err
    } finally {
      tui?.setBusyInput?.(undefined)
    }
    if (!result) return
    last = { taskId: result.taskId, result }
    tui?.setStatus(result.exitCode === EXIT_BLOCKED ? '待审批' : '就绪')
    // 终态结论与用量脚注由渲染器（text 行式 / TUI final）输出，REPL 不再追加第二条结论（OUT-WORD-8）。
  }

  const drainQueuedPrompts = async (): Promise<void> => {
    while (pendingPrompts.length > 0) {
      const next = pendingPrompts.shift()
      if (next) await runPromptTask(next)
    }
  }

  // 启动横幅：有 TUI 时交给 TUI（全屏进入画面头部，滚动模式打印 logo 横幅）；
  // 行式输出退回两行紧凑横幅。状态以 TUI 当前值为准（可能在会话打开前已被标成"未配置模型"）。
  const auth = session.providerInfo
  const status =
    tui?.getStatus?.() ?? (auth?.authRequired && !auth.credentialsPresent ? '未配置模型' : '就绪')
  const model = session.modelName ?? '默认模型'
  const workspace = formatWorkspacePath(session.runtime.workspaceRoot)
  const version = readVersion()
  if (tui?.splash) {
    tui.splash({ workspace, model, mode, status, version })
  } else if (tui?.screen !== 'fullscreen') {
    emit(
      `${symbols.model} ${palette.brand('mod-agent')} ${palette.dim(`v${version}`)} · ${palette.accent(model)} · ${palette.warn(mode)}`,
    )
    const statusText =
      status === '就绪'
        ? palette.success(`${symbols.ok} 就绪`)
        : palette.warn(`${symbols.warn} ${status}`)
    emit(
      `${symbols.folder} ${palette.path(workspace)} · ${statusText} · ${palette.dim('输入任务开始，/help 查看命令')}`,
    )
  }
  for (const warning of options.startupWarnings ?? []) {
    emitErr(`${palette.warn(symbols.warn)} ${palette.dim('配置')} · ${warning}`)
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
      await drainQueuedPrompts()
      continue
    }

    await runPromptTask(prompt)
    await drainQueuedPrompts()
  }
}
