/**
 * 主命令（根命令 `mod [prompt...]`）的执行体。
 *
 * 命令注册在 `../commands/main.ts`；这里只负责"参数 → 配置 → session → 执行"，
 * 不碰 commander。拆开的原因见 docs/codebase-map.md §6.3。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'

import { applyScalarSettingsPatch, loadSettings } from '../../config/settings'
import { migrateLegacyCredentials } from '../config-migration'
import {
  OUTPUT_STYLES,
  OutputStyleSchema,
  PermissionModeSchema,
  TaskModeSchema,
  type TaskMode,
} from '../../shared/contracts'
import { EXIT_ERROR } from '../../runtime/driver'
import type { CliIo } from '../io'
import { formatMissingCredentials, loadScriptFile, resolveProvider } from '../provider'
import { parseOutputFormat } from '../render'
import { CliSession } from '../session'
import { applyWorkspaceSandboxPolicy } from '../../sandbox/index'
import { runRepl } from '../repl'
import { createInteractivePrompter, resolveWorkspaceTrust } from '../approval'
import { createScrollbackTuiIo, createTuiIo, type TuiIo } from '../tui'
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

export interface ExecuteMainInput {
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
  let startupStageAt = Date.now()
  const logStartupStage = (stage: string): void => {
    if (!options.verbose) return
    const now = Date.now()
    io.err('[启动] ' + stage + ': ' + (now - startupStageAt) + 'ms\n')
    startupStageAt = now
  }
  const workspaceTrusted = await resolveWorkspaceTrust(io, {
    workspaceRoot: baseWorkspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: options.trustWorkspace === true,
  })

  /**
   * 旧配置迁移必须在读 settings 之前跑：它把凭证文件里的 provider/baseUrl
   * 补进 `~/.mod/settings.json` 并删掉旧字段，先读后迁会让本次运行读到
   * "字段刚被删、settings 还没带上"的中间态。
   */
  const migration = await migrateLegacyCredentials(input.homeDir)
  for (const note of migration.notes) io.err(`[配置] ${note}\n`)

  const loaded = await loadSettings({
    cwd: baseWorkspaceRoot,
    workspaceTrusted,
    ...(options.settings ? { cliSettings: options.settings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  for (const warning of loaded.warnings) io.err(`[配置] ${warning}\n`)
  logStartupStage('信任检查、旧配置迁移与配置加载')

  let settings = loaded.settings
  const modelOverrides = applyModelOverrides(settings, {
    ...(options.model ? { model: options.model } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
  })
  if (!modelOverrides.ok) {
    io.err(`${modelOverrides.error}\n`)
    return EXIT_ERROR
  }
  settings = applyWorkspaceSandboxPolicy(modelOverrides.settings, workspaceTrusted)
  if (!workspaceTrusted && settings.sandbox.requireIsolationForUntrustedWorkspace) {
    io.err('[安全] 当前工作区未信任，已强制启用 Docker 隔离；Docker 不可用时将拒绝执行。\n')
  }
  if (options.permissionMode) {
    const parsed = PermissionModeSchema.safeParse(options.permissionMode)
    if (!parsed.success) {
      io.err(`--permission-mode 非法：${options.permissionMode}\n`)
      return EXIT_ERROR
    }
    settings = { ...settings, permissionMode: parsed.data }
  }

  if (options.outputStyle) {
    const parsed = OutputStyleSchema.safeParse(options.outputStyle.toLowerCase())
    if (!parsed.success) {
      io.err(`--output-style 非法：${options.outputStyle}（可选 ${OUTPUT_STYLES.join(' | ')}）\n`)
      return EXIT_ERROR
    }
    settings = { ...settings, outputStyle: parsed.data }
  }

  let mode: TaskMode | undefined
  if (options.mode) {
    const parsed = TaskModeSchema.safeParse(options.mode)
    if (!parsed.success) {
      io.err(`--mode 非法：${options.mode}（可选 ask | plan | edit | autopilot）\n`)
      return EXIT_ERROR
    }
    mode = parsed.data
  }

  /**
   * 独立 worktree：CLI 显式开关优先，其次读项目配置。
   *
   * 会话与任务都跑在 worktree 里，但**状态文件留在主检出**：
   * worktree 随时可能被删除，把任务历史写进去等于把历史一起删掉。
   */
  const stateFile = defaultStateFile(baseWorkspaceRoot, env, input.homeDir)
  let workspaceRoot = baseWorkspaceRoot
  let worktree: WorktreeInfo | undefined
  const wantWorktree = input.worktreeExplicit ?? settings.worktree ?? false
  const resuming = Boolean(options.resume || options.continue)

  /**
   * 恢复必须回到**任务自己的**工作区，而不是当前 shell 所在目录。
   *
   * 状态库在主检出（或 ~/.mod），任务记录里有 `workspaceRoot`；用主检出开
   * runtime 去恢复一个 worktree 任务，会让所有路径守卫、验证命令与 diff
   * 全部落到错误目录。这里先读记录，再决定 session 的 workspaceRoot。
   */
  if (options.resume) {
    const opened = await SqliteStore.open(stateFile)
    if (!opened.store) {
      io.err(`无法打开状态库：${opened.reason}\n`)
      return EXIT_ERROR
    }
    try {
      const task = await opened.store.getTask(options.resume)
      if (!task) {
        io.err(`找不到任务 ${options.resume}（用 --resume 需要同一个状态库）\n`)
        return EXIT_ERROR
      }
      const recorded = path.resolve(task.workspaceRoot)
      try {
        await fs.access(recorded)
      } catch {
        io.err(
          `任务 ${options.resume} 的工作区已不存在：${recorded}\n` +
            '（可能已被 worktree clean 删除；请用原 worktree 路径恢复或重新创建任务）\n',
        )
        return EXIT_ERROR
      }
      if (recorded !== path.resolve(baseWorkspaceRoot)) {
        io.err(`[恢复] 使用任务原工作区：${recorded}\n`)
      }
      workspaceRoot = recorded
    } finally {
      await opened.store.close()
    }
  }

  if (wantWorktree && resuming) {
    io.err('[恢复] 忽略 --worktree：恢复任务必须使用它原本的工作区。\n')
  }

  const replMode: TaskMode = mode ?? settings.mode ?? 'plan'
  const interactive =
    options.print === undefined &&
    input.promptArgs.length === 0 &&
    !options.resume &&
    !options.continue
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
   * 首次运行引导只发生在“真实 TTY + 交互模式 + 必需凭证缺失”三者同时成立时。
   * 引导放在建 worktree / 建 session 之前：用户中途取消不会留下空检出。
   * 非 TTY 与 headless 继续走原来的快速失败，不弹任何问题。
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
      // 引导把 provider/baseUrl/model 写进了 settings，本次运行也要立刻生效
      settings = applyScalarSettingsPatch(settings, firstRun.patch)
      missingRequiredCredentials = resolution.authRequired && !resolution.credentialsPresent
    }
  }

  for (const note of resolution.notes) {
    // 缺必需凭证时，下面会打印完整的人读说明；这里不再重复一行"缺少凭证"
    if (missingRequiredCredentials && note.startsWith('缺少模型凭证')) continue
    io.err(`[模型] ${note}\n`)
  }

  /**
   * 非交互路径（headless / resume / continue）在创建 worktree 前就预检凭证：
   * 缺 key 时任务根本发不出去，先建一个空检出只会留下垃圾目录。
   *
   * 交互模式不能在这里退出：用户还需要 `/help`、`/doctor`、`/diff` 这些
   * 不需要模型凭证的本地命令来排查。
   *
   * 空 prompt 先不拦：那属于参数错误，应该由后面的"缺少需求"提示处理。
   */
  if (
    !interactive &&
    (requestedPrompt.length > 0 || continuesExistingTask) &&
    missingRequiredCredentials
  ) {
    io.err(`${formatMissingCredentials(resolution)}\n`)
    return EXIT_ERROR
  }

  // 模型解析成功后再建 worktree：前面的失败不该在仓库旁边留下一个空检出
  if (wantWorktree && !resuming) {
    try {
      worktree = await createWorktree({ cwd: baseWorkspaceRoot })
    } catch (err) {
      io.err(`${err instanceof Error ? err.message : String(err)}\n`)
      return EXIT_ERROR
    }
    workspaceRoot = worktree.path
    io.err(`[worktree] 独立工作区：${worktree.path}\n`)
    io.err(`[worktree] 分支 ${worktree.branch}（基于 ${worktree.baseCommit.slice(0, 12)}）\n`)
  }

  /**
   * 交互模式默认使用 scrollback-first transcript：保留终端历史、方便复制与滚动；
   * 全屏替代屏幕仍可通过 --fullscreen 显式启用。非 TTY / --no-tui 不写控制序列。
   */
  const tuiEnabled =
    interactive && options.tui !== false && io.isTty && process.stdout.isTTY === true
  const tui: TuiIo | undefined = tuiEnabled
    ? options.fullscreen
      ? createTuiIo(io, { workspace: workspaceRoot, mode: replMode })
      : createScrollbackTuiIo(io, { workspace: workspaceRoot, mode: replMode })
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
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
      logLevel: options.verbose ? 'debug' : 'warn',
      hasTty: io.isTty,
      ...(options.stream === false ? { streaming: false } : {}),
      ...(input.now ? { now: input.now } : {}),
    })
  } catch (err) {
    // TUI 已经切到备用屏幕；open 失败必须先把终端还原，再让上层报错
    tui?.close()
    throw err
  }
  logStartupStage('Runtime、SQLite 与 MCP 初始化完成')

  try {
    const budget = buildBudgetOverride(options)
    // --bare：无人值守最小面 —— 不读仓库规则、不自动跑验证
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
        io.err('没有找到可继续的任务。\n')
        return EXIT_ERROR
      }
      io.err(`[恢复] 继续任务 ${taskId}\n`)
      return (await session.resumeTask(taskId, runOptions)).exitCode
    }

    const prompt = options.print ?? input.promptArgs.join(' ').trim()
    const headless = options.print !== undefined || input.promptArgs.length > 0

    if (headless) {
      if (prompt.length === 0) {
        io.err('缺少需求：用 --print "<需求>" 或直接把需求作为参数传入。\n')
        return EXIT_ERROR
      }
      return (await session.runOnce({ prompt, ...runOptions })).exitCode
    }

    return await runRepl({
      session,
      io: sessionIo,
      mode: replMode,
      ...(tui ? { tui } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } finally {
    await session.close()
    if (worktree) {
      io.err(`[worktree] 改动保留在 ${worktree.path}；用 git -C "${worktree.path}" diff 查看。\n`)
    }
  }
}
