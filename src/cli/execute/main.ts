/**
 * 主命令（根命令 `mod [prompt...]`）的执行体。
 *
 * 命令注册在 `../commands/main.ts`；这里负责"参数 → 配置 → session → 执行"，
 * 不碰 commander。拆分原因见 docs/development/codebase-map.md §3.1。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'

import { applyScalarSettingsPatch, userSettingsPath } from '../../config/settings'
import {
  OUTPUT_STYLES,
  OutputStyleSchema,
  PermissionModeSchema,
  TaskModeSchema,
  UI_THEMES,
  UiThemeSchema,
  type TaskMode,
  type UiTheme,
} from '../../shared/contracts'
import { EXIT_ERROR } from '../../runtime/driver'
import type { CliIo } from '../io'
import { formatMissingCredentials, loadScriptFile, resolveProvider } from '../provider'
import { parseOutputFormat } from '../ui/output/render'
import { CliSession } from '../session'
import { applyWorkspaceSandboxPolicy } from '../../sandbox/index'
import { runRepl } from '../ui/repl'
import { createInteractivePrompter } from '../approval'
import { createPaletteFor, detectUiCapabilities } from '../ui/shared/color'
import { loadTrustedSettings } from '../trusted-settings'
import { createScrollbackTuiIo, createTuiIo, type TuiIo } from '../ui/tui'
import { runFirstRunSetup } from '../setup'
import { SqliteStore } from '../../store/sqlite'
import { createWorktree, type WorktreeInfo } from '../../worktree/index'
import {
  applyModelOverrides,
  buildBudgetOverride,
  defaultStateFile,
  findResumableTask,
  type GlobalOptions,
} from '../args'

interface ExecuteMainInput {
  promptArgs: string[]
  options: GlobalOptions
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  /** 用户显式给了 `--worktree` / `--no-worktree`；undefined 表示交给配置。 */
  worktreeExplicit?: boolean
  homeDir?: string
  now?: () => Date
  signal?: AbortSignal
  /** 首次配置要求 stdout 也是可交互终端；测试可注入。 */
  isOutputTty?: boolean
}

export async function executeMain(input: ExecuteMainInput): Promise<number> {
  const { io, env, options } = input
  /** 用户所在的主检出：配置、状态文件、worktree 的基准都以它为准。 */
  const baseWorkspaceRoot = path.resolve(options.cwd ?? input.cwd)
  const format = parseOutputFormat(options.outputFormat)
  /** 终端能力：`--ascii` 强制关掉 Unicode 与 OSC 8 链接，颜色仍按 TTY/NO_COLOR 判定。 */
  const detectedCapabilities = detectUiCapabilities(io)
  const uiCapabilities = options.ascii
    ? { ...detectedCapabilities, unicode: false, hyperlinks: false }
    : detectedCapabilities
  let themeOption: UiTheme | undefined
  if (options.theme) {
    const parsed = UiThemeSchema.safeParse(options.theme.toLowerCase())
    if (!parsed.success) {
      io.err(
        `${createPaletteFor(uiCapabilities).error(`--theme 非法：${options.theme}（可选 ${UI_THEMES.join(' | ')}）`)}\n`,
      )
      return EXIT_ERROR
    }
    themeOption = parsed.data
  }
  const palette = createPaletteFor(uiCapabilities, themeOption ?? 'default')
  /**
   * json / stream-json 的 stderr 默认静默：只留致命错误与非 TTY 拒绝提示，
   * 诊断信息（配置警告、worktree / 恢复说明、模型解析 notes）要 `--verbose` 才出现（OUT-CHANNEL-3）。
   */
  const quietDiagnostics = format !== 'text' && !options.verbose
  const diag = (text: string): void => {
    if (!quietDiagnostics) io.err(text)
  }
  let startupStageAt = Date.now()
  const logStartupStage = (stage: string): void => {
    if (!options.verbose) return
    const now = Date.now()
    io.err(`${palette.dim('[启动]')} ${stage}${palette.dim(`: ${now - startupStageAt}ms`)}\n`)
    startupStageAt = now
  }
  const { workspaceTrusted, loaded } = await loadTrustedSettings(io, {
    cwd: baseWorkspaceRoot,
    ...(options.settings ? { cliSettings: options.settings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    trustWorkspace: options.trustWorkspace === true,
  })
  const startupWarnings = loaded.warnings
  const interactive =
    options.print === undefined &&
    input.promptArgs.length === 0 &&
    !options.resume &&
    !options.continue
  // 交互模式等启动横幅打印完再提示配置警告，避免警告抢在 banner 前面像报错。
  if (!interactive) {
    for (const warning of startupWarnings) {
      diag(`${palette.warn('[配置]')} ${palette.warn(warning)}\n`)
    }
  }
  logStartupStage('信任检查与配置加载')

  let settings = loaded.settings
  const modelOverrides = applyModelOverrides(settings, {
    ...(options.model ? { model: options.model } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  })
  if (!modelOverrides.ok) {
    io.err(`${palette.error(modelOverrides.error)}\n`)
    return EXIT_ERROR
  }
  settings = applyWorkspaceSandboxPolicy(modelOverrides.settings, workspaceTrusted)
  if (!workspaceTrusted && settings.sandbox.requireIsolationForUntrustedWorkspace) {
    diag(
      `${palette.warn('[安全]')} ${palette.warn('工作区未信任，已强制启用 Docker 隔离；Docker 不可用将拒绝执行。')}\n`,
    )
  }
  if (options.permissionMode) {
    const parsed = PermissionModeSchema.safeParse(options.permissionMode)
    if (!parsed.success) {
      io.err(`${palette.error(`--permission-mode 非法：${options.permissionMode}`)}\n`)
      return EXIT_ERROR
    }
    settings = { ...settings, permissionMode: parsed.data }
  }

  if (options.outputStyle) {
    const parsed = OutputStyleSchema.safeParse(options.outputStyle.toLowerCase())
    if (!parsed.success) {
      io.err(
        `${palette.error(`--output-style 非法：${options.outputStyle}（可选 ${OUTPUT_STYLES.join(' | ')}）`)}\n`,
      )
      return EXIT_ERROR
    }
    settings = { ...settings, outputStyle: parsed.data }
  }

  let mode: TaskMode | undefined
  if (options.mode) {
    const parsed = TaskModeSchema.safeParse(options.mode)
    if (!parsed.success) {
      io.err(
        `${palette.error(`--mode 非法：${options.mode}（可选 ask | plan | edit | autopilot）`)}\n`,
      )
      return EXIT_ERROR
    }
    mode = parsed.data
  }

  /**
   * 独立 worktree：CLI 显式开关优先，其次读项目配置。
   *
   * 会话与任务都跑在 worktree 里，但状态文件留在主检出：
   * worktree 可能被删除，任务历史不能跟着丢。
   */
  const stateFile = defaultStateFile(baseWorkspaceRoot, env, input.homeDir)
  let workspaceRoot = baseWorkspaceRoot
  let worktree: WorktreeInfo | undefined
  const wantWorktree = input.worktreeExplicit ?? settings.worktree ?? false
  const resuming = Boolean(options.resume || options.continue)

  /**
   * 恢复时使用任务记录里的 `workspaceRoot`，不用当前 shell 目录。
   * worktree 任务若在主检出恢复，路径守卫、验证命令与 diff 会指向错误目录。
   */
  if (options.resume) {
    const opened = await SqliteStore.open(stateFile)
    if (!opened.store) {
      io.err(`${palette.error(`无法打开状态库：${opened.reason}`)}\n`)
      return EXIT_ERROR
    }
    try {
      const task = await opened.store.getTask(options.resume)
      if (!task) {
        io.err(`${palette.error(`找不到任务 ${options.resume}（用 --resume 需要同一个状态库）`)}\n`)
        return EXIT_ERROR
      }
      const recorded = path.resolve(task.workspaceRoot)
      try {
        await fs.access(recorded)
      } catch {
        io.err(
          palette.error(`任务 ${options.resume} 的工作区已不存在：${recorded}`) +
            '\n' +
            `${palette.dim('（worktree 可能已被 clean 删除；请恢复原路径或重新创建任务）')}\n`,
        )
        return EXIT_ERROR
      }
      if (recorded !== path.resolve(baseWorkspaceRoot)) {
        diag(`${palette.warn('[恢复]')} 使用任务原工作区：${palette.path(recorded)}\n`)
      }
      workspaceRoot = recorded
    } finally {
      await opened.store.close()
    }
  }

  if (wantWorktree && resuming) {
    diag(`${palette.warn('[恢复]')} 忽略 --worktree：恢复任务必须使用它原本的工作区。\n`)
  }

  const replMode: TaskMode = mode ?? settings.mode ?? 'plan'
  const uiTheme: UiTheme = themeOption ?? settings.ui.theme
  const requestedPrompt = (options.print ?? input.promptArgs.join(' ')).trim()
  const continuesExistingTask = Boolean(options.resume || options.continue)

  const script = options.script ? await loadScriptFile(options.script) : undefined
  let resolution = await resolveProvider({
    settings,
    env,
    ...(script ? { script } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  let missingRequiredCredentials = resolution.authRequired && !resolution.credentialsPresent
  logStartupStage('Provider 与凭证解析')

  /**
   * 首次运行引导仅在真实 TTY、交互模式且缺少必需凭证时触发。
   * 放在建 worktree / session 之前，中途取消不会留下空检出。
   * 非 TTY 与 headless 直接失败，不提问。
   */
  if (interactive && missingRequiredCredentials && io.isTty && input.isOutputTty !== false) {
    const firstRun = await runFirstRunSetup({
      io,
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
      settings,
      env,
      mode: replMode,
      defaultProvider: resolution.id === 'openai-compat' ? 'openai-compat' : 'anthropic',
    })
    if (firstRun) {
      resolution = firstRun.resolution
      // 引导已把 provider/baseUrl/model 写进 settings，本次运行立即生效
      settings = applyScalarSettingsPatch(settings, firstRun.patch)
      missingRequiredCredentials = resolution.authRequired && !resolution.credentialsPresent
    }
  }

  for (const note of resolution.notes) {
    // 缺必需凭证时，下面会打印完整说明，这里不再重复
    if (missingRequiredCredentials && note.startsWith('缺少模型凭证')) continue
    diag(`${palette.dim('[模型]')} ${note}\n`)
  }

  /**
   * 非交互路径（headless / resume / continue）在创建 worktree 前预检凭证，
   * 缺 key 时不建空检出。
   * 交互模式不在这里退出，`/help`、`/doctor`、`/diff` 等本地命令不需要凭证。
   * 空 prompt 不拦截，由后面的"缺少需求"提示处理。
   */
  if (
    !interactive &&
    (requestedPrompt.length > 0 || continuesExistingTask) &&
    missingRequiredCredentials
  ) {
    io.err(`${palette.error(formatMissingCredentials(resolution))}\n`)
    return EXIT_ERROR
  }

  // 模型解析成功后再建 worktree，前面失败时不留空检出
  if (wantWorktree && !resuming) {
    try {
      worktree = await createWorktree({ cwd: baseWorkspaceRoot })
    } catch (err) {
      io.err(`${palette.error(err instanceof Error ? err.message : String(err))}\n`)
      return EXIT_ERROR
    }
    workspaceRoot = worktree.path
    diag(`${palette.accent('[worktree]')} 独立工作区：${palette.path(worktree.path)}\n`)
    diag(
      `${palette.accent('[worktree]')} 分支 ${palette.accent(worktree.branch)}${palette.dim(`（基于 ${worktree.baseCommit.slice(0, 12)}）`)}\n`,
    )
  }

  /**
   * 交互模式默认使用全屏 TUI（大 logo + 带背景的用户消息 + 边框输入框 + 底部状态栏）；
   * `--scrollback` 退回保留终端历史的滚动界面，`--fullscreen` 保留为兼容别名。
   * 非 TTY 或 `--no-tui` 不写控制序列。
   */
  const tuiEnabled =
    interactive && options.tui !== false && io.isTty && process.stdout.isTTY === true
  const tui: TuiIo | undefined = tuiEnabled
    ? options.scrollback === true
      ? createScrollbackTuiIo(io, {
          workspace: workspaceRoot,
          mode: replMode,
          capabilities: uiCapabilities,
          theme: uiTheme,
        })
      : createTuiIo(io, {
          workspace: workspaceRoot,
          mode: replMode,
          capabilities: uiCapabilities,
          theme: uiTheme,
        })
    : undefined
  if (tui && missingRequiredCredentials) {
    tui.setStatus('未配置模型')
  }
  const sessionIo = tui ?? io

  let session: CliSession
  try {
    session = await CliSession.open({
      workspaceRoot,
      settings,
      provider: resolution.provider,
      providerAuth: resolution,
      env,
      io: sessionIo,
      format,
      sqliteFile: stateFile,
      settingsPath: userSettingsPath(input.homeDir),
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
      logLevel: options.verbose ? 'debug' : 'warn',
      quietLogs: quietDiagnostics,
      hasTty: io.isTty,
      ...(options.stream === false ? { streaming: false } : {}),
      ...(input.now ? { now: input.now } : {}),
    })
  } catch (err) {
    // TUI 可能已切到备用屏幕，先还原终端
    tui?.close()
    throw err
  }
  logStartupStage('Runtime、SQLite 与 MCP 初始化完成')

  try {
    const budget = buildBudgetOverride(options)
    // --bare：无人值守最小面，不读仓库规则、不自动跑验证
    const bare = options.bare === true
    const runOptions = {
      ...(mode ? { mode } : {}),
      ...(budget ? { budget } : {}),
      ...(bare || options.noValidation ? { noValidation: true } : {}),
      ...(bare ? { skipProjectRules: true } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      resolveApproval: createInteractivePrompter(sessionIo),
    }

    if (options.resume) {
      return (await session.resumeTask(options.resume, runOptions)).exitCode
    }

    if (options.continue) {
      const taskId = await findResumableTask(session, workspaceRoot)
      if (!taskId) {
        io.err(`${palette.error('没有找到可继续的任务。')}\n`)
        return EXIT_ERROR
      }
      diag(`${palette.warn('[恢复]')} 继续任务 ${palette.accent(taskId)}\n`)
      return (await session.resumeTask(taskId, runOptions)).exitCode
    }

    const prompt = options.print ?? input.promptArgs.join(' ').trim()
    const headless = options.print !== undefined || input.promptArgs.length > 0

    if (headless) {
      if (prompt.length === 0) {
        io.err(`${palette.error('缺少需求：用 --print "<需求>" 或直接把需求作为参数传入。')}\n`)
        return EXIT_ERROR
      }
      return (await session.runOnce({ prompt, ...runOptions })).exitCode
    }

    return await runRepl({
      session,
      io: sessionIo,
      mode: replMode,
      theme: uiTheme,
      ...(options.ascii ? { ascii: true } : {}),
      ...(startupWarnings.length > 0 ? { startupWarnings } : {}),
      ...(tui ? { tui } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } finally {
    await session.close()
    if (worktree) {
      diag(
        `${palette.accent('[worktree]')} 改动保留在 ${palette.path(worktree.path)}；用 ${palette.accent(`git -C "${worktree.path}" diff`)} 查看。\n`,
      )
    }
  }
}
