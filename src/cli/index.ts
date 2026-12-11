/**
 * CLI 入口（ADR-7：CLI-first）。
 *
 * 这里是唯一把"命令行参数 → 配置 → runtime"串起来的地方，业务逻辑一律不写在本文件：
 * 参数解析归 commander，装配归 `session.ts`，推进归 `runtime/driver.ts`。
 * 这样同一套内核既能被 CLI 用，也能被 SDK 直接调（ADR-10）。
 *
 * 退出码（usage.md §4 / agent-loop.md §6.3）：0 成功、1 失败、2 被人打断或挡在审批上。
 */

import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { Command } from 'commander'

import { applyScalarSettingsPatch, loadSettings, type Settings } from '../config/settings'
import { migrateLegacyCredentials } from './config-migration'
import {
  OUTPUT_STYLES,
  OutputStyleSchema,
  PermissionModeSchema,
  TaskModeSchema,
  type Budget,
  type TaskMode,
} from '../shared/contracts'
import { AppError } from '../shared/errors'
import { isRecord, stringField } from '../shared/guards'
import { EXIT_BLOCKED, EXIT_ERROR, EXIT_OK } from '../runtime/driver'
import { createProcessIo, type CliIo } from './io'
import {
  CREDENTIAL_ENV,
  formatMissingCredentials,
  loadScriptFile,
  normalizeProviderId,
  resolveProvider,
} from './provider'
import { parseOutputFormat } from './render'
import { CliSession } from './session'
import { applyWorkspaceSandboxPolicy } from '../sandbox/index'
import { runRepl } from './repl'
import { createInteractivePrompter, resolveWorkspaceTrust } from './approval'
import { createScrollbackTuiIo, createTuiIo, restoreTerminal, type TuiIo } from './tui'
import { formatDoctorReport } from './doctor'
import { runFirstRunSetup } from './setup'
import { executeConfigSetKey } from './set-key'
import { registerModelCommands } from './models-command'
import { runWorktreeReview } from './worktree-review'
import { loadModelProfiles } from '../model/profiles'
import { loadCredentials } from './credentials'
import { SqliteStore } from '../store/sqlite'
import { TrustStore } from '../mcp/trust'
import { resolveContextWindowTokens, resolveModelProfile } from '../model/catalog'
import {
  createWorktree,
  findRepoRoot,
  listWorktrees,
  removeWorktree,
  worktreeDiff,
  worktreeDiffStructured,
  rejectWorktreeHunk,
  worktreeStatus,
  type WorktreeInfo,
} from '../worktree/index'

export interface CliContext {
  env?: NodeJS.ProcessEnv
  io?: CliIo
  cwd?: string
  homeDir?: string
  now?: () => Date
  /** Ctrl-C 用的中断信号；由 `main()` 注入，测试里可以自己控。 */
  signal?: AbortSignal
  /** 测试注入；默认取 `process.stdout.isTTY`，首次配置必须同时有可交互输出。 */
  isOutputTty?: boolean
}

interface GlobalOptions {
  print?: string
  outputFormat?: string
  mode?: string
  outputStyle?: string
  permissionMode?: string
  model?: string
  provider?: string
  baseUrl?: string
  settings?: string
  script?: string
  bare?: boolean
  cwd?: string
  resume?: string
  continue?: boolean
  worktree?: boolean
  trustWorkspace?: boolean
  noValidation?: boolean
  maxRounds?: string
  maxCost?: string
  /** `--no-stream` 时为 false；默认 true（provider 支持就流式）。 */
  stream?: boolean
  /** 交互模式下是否启用全屏 TUI；`--no-tui` 时为 false。 */
  tui?: boolean
  fullscreen?: boolean
  verbose?: boolean
}

export async function runCli(argv: string[], context: CliContext = {}): Promise<number> {
  const env = context.env ?? process.env
  const io =
    context.io ??
    createProcessIo({
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      input: process.stdin,
      isTty: Boolean(process.stdin.isTTY),
    })
  const cwd = context.cwd ?? process.cwd()

  let exitCode: number = EXIT_OK
  const program = new Command()

  program
    .name('mod')
    .description('mod-agent：人在环上的 AI Coding Agent CLI')
    .version(await readVersion(), '-V, --version', '输出版本号')
    .argument('[prompt...]', '需求；不给则进入交互模式')
    .option('-p, --print <prompt>', 'headless：单次跑到底，结果打到 stdout')
    .option('-o, --output-format <fmt>', 'text | json | stream-json（默认 text）', 'text')
    .option('-m, --mode <mode>', '任务模式：ask | plan | edit | autopilot')
    .option(
      '--output-style <style>',
      '输出风格：default | proactive | concise | explanatory | learning',
    )
    .option(
      '--permission-mode <mode>',
      '权限档位：default | acceptEdits | plan | auto | dontAsk | bypassPermissions',
    )
    .option('--model <id>', '指定模型（不写则用配置 / 后端默认模型）')
    .option('--provider <id>', '指定后端：anthropic | openai-compat（含所有 OpenAI 兼容端点）')
    .option(
      '--base-url <url>',
      '指定模型端点（代理 / 自建 / 兼容服务）；API Key 仍只走环境变量或 ~/.mod/credentials',
    )
    .option('--settings <file|json>', '额外一层配置（文件或内联 JSON）')
    .option('--script <file>', '离线回放：按文件里的决策序列跑，不联网')
    .option('--bare', '无人值守最小面：不加载项目规则、不自动发现验证命令')
    .option('--trust-workspace', '信任当前工作区并加载团队/项目设置')
    .option('-C, --cwd <dir>', '工作区目录')
    .option('--resume <id>', '从检查点恢复指定任务')
    .option('--continue', '接着本工作区最近一个任务跑')
    .option('--worktree / --no-worktree', '在独立 git worktree 中执行任务，改动不落在主检出')
    .option('--no-validation', '交付前不跑验证命令')
    /**
     * 只注册否定形式。commander 里 `--no-stream` 会自动把 `stream` 字段声明为
     * 默认 `true` 的布尔值；再额外注册一个 `--stream` 会与它争同一个字段，
     * 得不偿失。"能流就流"本来就是默认，不需要一个显式开启的开关。
     */
    .option('--no-stream', '关闭流式：等完整响应再输出（回放、排查不认 SSE 的兼容端点时用）')
    .option('--no-tui', '关闭交互式终端增强，退回普通行式 REPL')
    .option('--fullscreen', '使用全屏 TUI（实验性；默认使用保留终端滚动历史的交互界面）')
    .option('--max-rounds <n>', '覆盖预算：最大轮次')
    .option('--max-cost <usd>', '覆盖预算：最大花费')
    .option('-v, --verbose', '输出调试日志')
    .exitOverride()
    .configureOutput({ writeOut: (text) => io.out(text), writeErr: (text) => io.err(text) })
    .action(async (promptArgs: string[], options: GlobalOptions) => {
      /**
       * 只有用户**显式**写了 `--worktree` / `--no-worktree` 才把它当作用户意图；
       * 没写时交给配置里的 `worktree` 决定。用 `getOptionValueSource` 区分两者，
       * 否则"默认值 false"会覆盖项目配置里打开的 worktree。
       */
      const worktreeExplicit =
        program.getOptionValueSource('worktree') === 'cli' ? options.worktree === true : undefined
      exitCode = await executeMain({
        promptArgs,
        options,
        io,
        env,
        cwd,
        ...(worktreeExplicit !== undefined ? { worktreeExplicit } : {}),
        ...(context.homeDir ? { homeDir: context.homeDir } : {}),
        ...(context.now ? { now: context.now } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
        isOutputTty: context.isOutputTty ?? Boolean(process.stdout.isTTY),
      })
    })

  program
    .command('doctor')
    .description('只读诊断：配置、存储、沙箱、工具、凭证')
    .option('--json', '输出 JSON')
    .action(async (options: { json?: boolean }) => {
      const global = program.opts<GlobalOptions>()
      // `--settings` 与 `-C` 一样会被子命令吞掉，得回 program 上取
      const settings = program.opts<{ settings?: string }>().settings
      exitCode = await executeDoctor({
        io,
        env,
        cwd: resolveCwd(options, program, cwd),
        // 选项包声明成 `?: T`，所以只把"真的给了值"的键放进去
        ...(settings !== undefined ? { cliSettings: settings } : {}),
        ...(global.model !== undefined ? { model: global.model } : {}),
        ...(global.provider !== undefined ? { provider: global.provider } : {}),
        ...(global.baseUrl !== undefined ? { baseUrl: global.baseUrl } : {}),
        ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
        trustWorkspace: Boolean(global.trustWorkspace),
        asJson: Boolean(options.json),
      })
    })

  program
    .command('trust')
    .description('信任当前工作区，允许加载团队/项目配置')
    .option('--yes', '跳过确认（仅适用于明确的自动化调用）')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { yes?: boolean; cwd?: string }) => {
      exitCode = await executeWorkspaceTrust({
        io,
        cwd: resolveCwd(options, program, cwd),
        ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
        action: 'trust',
        yes: Boolean(options.yes),
      })
    })

  program
    .command('untrust')
    .description('撤销工作区信任，并清除该工作区的 MCP Server 信任记录')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { cwd?: string }) => {
      exitCode = await executeWorkspaceTrust({
        io,
        cwd: resolveCwd(options, program, cwd),
        ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
        action: 'untrust',
        yes: true,
      })
    })

  const config = program.command('config').description('查看生效配置与分层来源')
  config
    .command('show')
    .description('打印合并后的生效配置')
    .option('--json', '输出 JSON')
    .action(async (options: { json?: boolean }) => {
      const global = program.opts<GlobalOptions>()
      const settings = program.opts<{ settings?: string }>().settings
      exitCode = await executeConfig({
        io,
        env,
        cwd: resolveCwd(options, program, cwd),
        ...(settings !== undefined ? { cliSettings: settings } : {}),
        ...(global.model !== undefined ? { model: global.model } : {}),
        ...(global.provider !== undefined ? { provider: global.provider } : {}),
        ...(global.baseUrl !== undefined ? { baseUrl: global.baseUrl } : {}),
        ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
        trustWorkspace: Boolean(global.trustWorkspace),
        asJson: Boolean(options.json),
      })
    })
  config
    .command('path')
    .description('显示用户级配置、模型档案和凭证文件路径')
    .action(() => {
      io.out('settings     ~/.mod/settings.json\n')
      io.out('models       ~/.mod/models.json\n')
      io.out('credentials  ~/.mod/credentials（仅 API Key）\n')
      io.out('state        ~/.mod/state.sqlite\n')
    })

  config
    .command('set-key')
    .description('交互式写入本地凭证文件里的 API Key（不回显，不进命令行参数）')
    .option(
      '--provider <id>',
      '写入哪个后端的槽位：anthropic | openai-compat（默认取当前生效后端）',
    )
    .action(async (options: { provider?: string }) => {
      const global = program.opts<GlobalOptions>()
      /**
       * `--provider` 同时也是全局参数（本次运行覆盖）。commander 会把它归到
       * program 上，子命令自己那份通常收不到；两处取并集，写在 `config`
       * 前后的形式都能用。
       */
      const provider = options.provider ?? global.provider
      exitCode = await executeConfigSetKey({
        io,
        env,
        cwd: resolveCwd(options, program, cwd),
        ...(provider ? { provider } : {}),
        ...(context.homeDir ? { homeDir: context.homeDir } : {}),
        trustWorkspace: Boolean(global.trustWorkspace),
      })
    })

  config
    .command('validate')
    .description('校验当前可见配置层并报告字段错误')
    .action(async () => {
      const global = program.opts<GlobalOptions>()
      const workspaceRoot = path.resolve(resolveCwd({}, program, cwd))
      const trusted = await resolveWorkspaceTrust(io, {
        workspaceRoot,
        ...(context.homeDir ? { homeDir: context.homeDir } : {}),
        explicitTrust: Boolean(global.trustWorkspace),
      })
      try {
        const loaded = await loadSettings({
          cwd: workspaceRoot,
          workspaceTrusted: trusted,
          ...(global.settings ? { cliSettings: global.settings } : {}),
          ...(context.homeDir ? { homeDir: context.homeDir } : {}),
        })
        const modelProfiles = await loadModelProfiles(context.homeDir)
        const credentials = await loadCredentials(context.homeDir)
        if (credentials.error) throw new Error('凭证文件校验失败：' + credentials.error)
        io.out('模型档案：通过（' + modelProfiles.profiles.length + ' 个）\n')
        io.out('凭证文件：通过\n')
        for (const warning of loaded.warnings) io.err(`[配置] ${warning}\n`)
        if (loaded.warnings.length > 0) {
          io.err(`配置校验未通过：发现 ${loaded.warnings.length} 条警告或未验证配置层。\n`)
          io.out('请修复配置问题；若项目配置因工作区未信任而跳过，请先显式信任工作区后重新运行。\n')
          exitCode = EXIT_ERROR
        } else {
          io.out(`配置校验通过：已加载 ${loaded.layers.length} 个配置层。\n`)
        }
      } catch (error) {
        io.err(`配置校验失败：${error instanceof Error ? error.message : String(error)}\n`)
        exitCode = EXIT_ERROR
      }
    })

  registerModelCommands(program, {
    io,
    env,
    ...(context.homeDir ? { homeDir: context.homeDir } : {}),
    setExitCode: (code) => {
      exitCode = code
    },
  })

  const worktree = program
    .command('worktree')
    .description('管理 --worktree 创建的独立检出（只清理 .mod-worktrees 下的托管目录）')
  worktree
    .command('diff <task>')
    .description('查看某个托管检出里的未提交改动（任务 id / 分支名 / 目录名任选其一）')
    .option('--stat', '只看改动统计，不输出完整 diff')
    .option('--json', '输出文件 / Hunk 结构化 JSON，供审查工具使用')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (task: string, options: { stat?: boolean; json?: boolean; cwd?: string }) => {
      exitCode = await executeWorktreeDiff({
        io,
        cwd: resolveCwd(options, program, cwd),
        target: task,
        stat: Boolean(options.stat),
        asJson: Boolean(options.json),
      })
    })
  worktree
    .command('reject-hunk <task> <file> <hunk>')
    .description('拒绝一个已审查的 Hunk；必须提供 diff --json 返回的 patch hash')
    .requiredOption('--patch-hash <sha256>', '所审查 Hunk 的完整 SHA-256，防止误撤销新改动')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(
      async (
        task: string,
        file: string,
        hunk: string,
        options: { patchHash: string; cwd?: string },
      ) => {
        exitCode = await executeWorktreeRejectHunk({
          io,
          cwd: resolveCwd(options, program, cwd),
          target: task,
          filePath: file,
          hunkIndex: hunk,
          patchHash: options.patchHash,
        })
      },
    )
  worktree
    .command('review <task>')
    .description('交互式逐个审查托管检出中的 Diff Hunk')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (task: string, options: { cwd?: string }) => {
      exitCode = await runWorktreeReview({
        io,
        cwd: resolveCwd(options, program, cwd),
        target: task,
      })
    })
  worktree
    .command('list')
    .description('列出当前仓库托管的所有 worktree')
    .option('--json', '输出 JSON')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { json?: boolean; cwd?: string }) => {
      exitCode = await executeWorktreeList({
        io,
        cwd: resolveCwd(options, program, cwd),
        asJson: Boolean(options.json),
      })
    })
  worktree
    .command('clean')
    .description('删除托管 worktree；有未提交改动 / 未合并提交时默认跳过')
    .option('--force', '连同未提交改动、未合并分支一起删除（会丢工作）')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { force?: boolean; cwd?: string }) => {
      exitCode = await executeWorktreeClean({
        io,
        cwd: resolveCwd(options, program, cwd),
        force: Boolean(options.force),
      })
    })

  try {
    await program.parseAsync(argv, { from: 'user' })
    return exitCode
  } catch (err) {
    if (isCommanderError(err)) {
      // --help / --version 走的是"正常退出"，不该报成失败
      return typeof err.exitCode === 'number' ? err.exitCode : EXIT_ERROR
    }
    return reportFailure(io, err)
  }
}

/* ------------------------------------------------------------------ *
 * 主命令
 * ------------------------------------------------------------------ */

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

async function executeMain(input: ExecuteMainInput): Promise<number> {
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

/* ------------------------------------------------------------------ *
 * worktree
 * ------------------------------------------------------------------ */

async function executeWorktreeList(input: {
  io: CliIo
  cwd: string
  asJson: boolean
}): Promise<number> {
  let repoRoot: string
  try {
    repoRoot = await findRepoRoot(input.cwd)
  } catch (err) {
    input.io.err(`${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_ERROR
  }

  try {
    const items = await listWorktrees(repoRoot)
    /**
     * 列表要带上"敢不敢删"的信息：只有路径和分支的话，用户还得逐个 cd 进去
     * 跑 git status 才知道这个检出能不能清掉。
     */
    const enriched = await Promise.all(
      items.map(async (item) => ({ ...item, status: await worktreeStatus(item) })),
    )
    if (input.asJson) {
      input.io.out(`${JSON.stringify(enriched, null, 2)}\n`)
      return EXIT_OK
    }
    if (enriched.length === 0) {
      input.io.out('（没有由 mod-agent 创建的 worktree）\n')
      return EXIT_OK
    }
    for (const item of enriched) {
      input.io.out(`${item.path}\n`)
      const state: string[] = []
      if (item.status.dirty) state.push(`${item.status.changedFiles} 个未提交改动`)
      if (item.status.unmergedCommits > 0) state.push(`${item.status.unmergedCommits} 个未合并提交`)
      input.io.out(
        `  分支 ${item.branch} · HEAD ${item.baseCommit.slice(0, 12)}` +
          ` · ${state.length > 0 ? state.join(' / ') : '干净'}\n`,
      )
    }
    return EXIT_OK
  } catch (err) {
    input.io.err(`${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_ERROR
  }
}

async function executeWorktreeDiff(input: {
  io: CliIo
  cwd: string
  target: string
  stat: boolean
  asJson?: boolean
}): Promise<number> {
  let repoRoot: string
  try {
    repoRoot = await findRepoRoot(input.cwd)
    const target = input.target.trim()
    const candidates = (await listWorktrees(repoRoot)).filter(
      (info) =>
        info.branch === target ||
        info.branch.endsWith(`/${target}`) ||
        path.basename(info.path).endsWith(`-${target}`) ||
        path.resolve(info.path) === path.resolve(input.cwd, target),
    )
    if (candidates.length === 0) {
      input.io.err(`没有找到匹配 "${target}" 的托管检出（用 worktree list 查看）。\n`)
      return EXIT_ERROR
    }
    if (candidates.length > 1) {
      input.io.err(`"${target}" 匹配到多个检出，请改用完整分支名或目录：\n`)
      for (const info of candidates) input.io.err(`  ${info.branch} · ${info.path}\n`)
      return EXIT_ERROR
    }
    // 上面已排除 0 与 >1；`noUncheckedIndexedAccess` 下索引访问仍然是可能 undefined，
    // 所以这里再做一次显式判断，而不是用 `as` 把它说成一定存在。
    const info = candidates[0]
    if (!info) return EXIT_ERROR
    if (input.asJson && input.stat) {
      input.io.err('--json 与 --stat 不能同时使用。\n')
      return EXIT_ERROR
    }
    if (input.asJson) {
      const document = await worktreeDiffStructured(info)
      input.io.out(JSON.stringify(document, null, 2) + '\n')
      return EXIT_OK
    }
    const diff = await worktreeDiff(info, { stat: input.stat })
    input.io.out(diff.length > 0 ? `${diff}\n` : '(没有未提交改动)\n')
    return EXIT_OK
  } catch (err) {
    input.io.err(`${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_ERROR
  }
}

async function executeWorktreeRejectHunk(input: {
  io: CliIo
  cwd: string
  target: string
  filePath: string
  hunkIndex: string
  patchHash: string
}): Promise<number> {
  try {
    const repoRoot = await findRepoRoot(input.cwd)
    const target = input.target.trim()
    const candidates = (await listWorktrees(repoRoot)).filter(
      (info) =>
        info.branch === target ||
        info.branch.endsWith(`/${target}`) ||
        path.basename(info.path).endsWith(`-${target}`) ||
        path.resolve(info.path) === path.resolve(input.cwd, target),
    )
    if (candidates.length !== 1) {
      input.io.err(
        candidates.length === 0
          ? `没有找到匹配 "${target}" 的托管检出。\n`
          : `"${target}" 匹配到多个检出，请使用完整分支名或目录。\n`,
      )
      return EXIT_ERROR
    }
    const hunkIndex = Number(input.hunkIndex)
    if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
      input.io.err('Hunk index 必须是从 0 开始的非负整数。\n')
      return EXIT_ERROR
    }
    const info = candidates[0]
    if (!info) return EXIT_ERROR
    const document = await worktreeDiffStructured(info)
    const file = document.files.find((candidate) => candidate.path === input.filePath)
    const hunk = file?.hunks[hunkIndex]
    if (!hunk) {
      input.io.err(`找不到文件或 Hunk：${input.filePath} #${hunkIndex}。请刷新 diff。\n`)
      return EXIT_ERROR
    }
    if (hunk.patchHash !== input.patchHash) {
      input.io.err(
        'Hunk 已变化或 patch hash 不匹配；为避免误撤销，请重新查看 worktree diff --json。\n',
      )
      return EXIT_ERROR
    }
    await rejectWorktreeHunk(info, {
      filePath: input.filePath,
      hunkIndex,
      expectedPatch: hunk.patch,
    })
    input.io.out(`已拒绝 ${input.filePath} 的 Hunk #${hunkIndex}（仅撤销该补丁，不改动暂存区）。\n`)
    return EXIT_OK
  } catch (err) {
    input.io.err(`${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_ERROR
  }
}

async function executeWorktreeClean(input: {
  io: CliIo
  cwd: string
  force: boolean
}): Promise<number> {
  let repoRoot: string
  try {
    repoRoot = await findRepoRoot(input.cwd)
  } catch (err) {
    input.io.err(`${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_ERROR
  }

  try {
    const items = await listWorktrees(repoRoot)
    if (items.length === 0) {
      input.io.out('（没有需要清理的 worktree）\n')
      return EXIT_OK
    }

    let skipped = 0
    for (const info of items) {
      const status = await worktreeStatus(info)
      if ((status.dirty || status.unmergedCommits > 0) && !input.force) {
        skipped += 1
        const reasons: string[] = []
        if (status.dirty) reasons.push(`${status.changedFiles} 个未提交改动`)
        if (status.unmergedCommits > 0) reasons.push(`${status.unmergedCommits} 个未合并提交`)
        input.io.err(
          `[跳过] ${info.path}：${reasons.join('，')}。确认丢弃请加 --force（分支上已提交的内容会保留）。\n`,
        )
        continue
      }
      /** 有未合并提交时保留分支：删 checkout 可以，删提交不行。 */
      const removeBranch = status.unmergedCommits === 0
      await removeWorktree(info, { removeBranch })
      input.io.out(
        `已删除 ${info.path}${removeBranch ? `（分支 ${info.branch}）` : `（分支 ${info.branch} 保留，含未合并提交）`}\n`,
      )
    }

    if (skipped > 0) {
      input.io.err(`${skipped} 个 worktree 仍有改动，未删除。\n`)
      return EXIT_ERROR
    }
    return EXIT_OK
  } catch (err) {
    input.io.err(`${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_ERROR
  }
}

/* ------------------------------------------------------------------ *
 * doctor / config
 * ------------------------------------------------------------------ */

async function executeWorkspaceTrust(input: {
  io: CliIo
  cwd: string
  homeDir?: string
  action: 'trust' | 'untrust'
  yes: boolean
}): Promise<number> {
  const { io } = input
  const store = new TrustStore(input.homeDir)

  try {
    const canonical = await fs.realpath(path.resolve(input.cwd))
    if (input.action === 'trust' && !input.yes) {
      if (!io.isTty) {
        io.err('非交互环境下请显式运行 mod trust --yes。\n')
        return EXIT_BLOCKED
      }
      const answer = await io.ask(
        '信任工作区 ' +
          canonical +
          '？这将允许加载其中的团队/项目设置；MCP Server 仍需单独确认。[y/N] ',
      )
      if (answer === null || !/^(y|yes)$/i.test(answer.trim())) {
        io.err('未修改工作区信任状态。\n')
        return EXIT_BLOCKED
      }
    }

    if (input.action === 'trust') {
      const alreadyTrusted = await store.isWorkspaceTrusted(canonical)
      if (!alreadyTrusted) await store.trustWorkspace(canonical)
      io.out(
        alreadyTrusted
          ? '工作区已处于信任状态：' + canonical + '\n'
          : '已信任工作区：' + canonical + '\n',
      )
      return EXIT_OK
    }

    await store.revokeWorkspace(canonical)
    io.out('已撤销工作区信任，并清除该工作区的 MCP Server 信任记录：' + canonical + '\n')
    return EXIT_OK
  } catch (error) {
    io.err(
      '[工作区信任] 操作失败：' + (error instanceof Error ? error.message : String(error)) + '\n',
    )
    return EXIT_ERROR
  }
}

async function executeDoctor(input: {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  cliSettings?: string
  model?: string
  provider?: string
  baseUrl?: string
  homeDir?: string
  trustWorkspace?: boolean
  asJson: boolean
}): Promise<number> {
  const { io, env } = input
  const workspaceRoot = path.resolve(input.cwd)
  const workspaceTrusted = await resolveWorkspaceTrust(io, {
    workspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: input.trustWorkspace === true,
  })
  const loaded = await loadSettings({
    cwd: workspaceRoot,
    workspaceTrusted,
    ...(input.cliSettings ? { cliSettings: input.cliSettings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  /**
   * 全局的 `--model` / `--provider` / `--base-url` 在诊断命令上同样生效：
   * 用户排查"我传的参数到底有没有被读到"时，`doctor` 就是那个答案。
   */
  const overrides = applyModelOverrides(loaded.settings, {
    ...(input.model ? { model: input.model } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
  })
  if (!overrides.ok) {
    io.err(`${overrides.error}\n`)
    return EXIT_ERROR
  }
  const settings = applyWorkspaceSandboxPolicy(overrides.settings, workspaceTrusted)
  // doctor 只诊断，不真的去调模型：给一个不带凭证的 provider，避免误触发网络请求
  const resolution = await resolveProvider({
    settings,
    env,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  const session = await CliSession.open({
    workspaceRoot,
    settings,
    provider: resolution.provider,
    providerAuth: resolution,
    env,
    io,
    format: 'text',
    // doctor 要报告**真实**会用到的存储，所以指向与正式运行同一个状态文件
    sqliteFile: defaultStateFile(workspaceRoot, env, input.homeDir),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  try {
    const report = await session.doctor()
    const credentials = {
      provider: resolution.id,
      credentialsPresent: resolution.credentialsPresent,
      authRequired: resolution.authRequired,
      credentialSaved: Boolean(
        resolution.credentialSource && resolution.credentialSource !== 'none',
      ),
      credentialSource: resolution.credentialSource,
      credentialEnv: resolution.credentialEnv,
      baseUrl: resolution.baseUrl,
      notes: resolution.notes,
    }
    if (input.asJson) {
      /**
       * 实际生效的窗口与单价：压缩阈值与预算门禁都按这两个值算。
       * doctor 必须把"用的是配置还是画像"说清楚，否则用户看到 128k 的模型
       * 却以为还在按 200k 压缩，就无从判断该不该改配置。
       */
      const profile = resolveModelProfile(settings.model)
      const contextWindowTokens = resolveContextWindowTokens(
        settings.limits.contextWindowTokens,
        settings.model,
      )
      const pricing = settings.pricing ?? profile.pricing
      const model = {
        name: settings.model ?? '(provider default)',
        contextWindowTokens,
        windowSource: settings.limits.contextWindowTokens ? 'settings' : `profile:${profile.id}`,
        pricing,
        pricingSource: settings.pricing ? 'settings' : `profile:${profile.id}`,
      }
      io.out(
        `${JSON.stringify({ ...report, credentials, model, warnings: loaded.warnings }, null, 2)}\n`,
      )
    } else {
      io.out(formatDoctorReport(report, resolution, settings, loaded.warnings))
    }
    return EXIT_OK
  } finally {
    await session.close()
  }
}

async function executeConfig(input: {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  cliSettings?: string
  model?: string
  provider?: string
  baseUrl?: string
  homeDir?: string
  trustWorkspace?: boolean
  asJson: boolean
}): Promise<number> {
  const workspaceRoot = path.resolve(input.cwd)
  const workspaceTrusted = await resolveWorkspaceTrust(input.io, {
    workspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: input.trustWorkspace === true,
  })
  const loaded = await loadSettings({
    cwd: workspaceRoot,
    workspaceTrusted,
    ...(input.cliSettings ? { cliSettings: input.cliSettings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  /** 全局覆盖项同样体现在 `config show`：它展示的是"这次运行真正会用的值"。 */
  const overrides = applyModelOverrides(loaded.settings, {
    ...(input.model ? { model: input.model } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
  })
  if (!overrides.ok) {
    input.io.err(`${overrides.error}\n`)
    return EXIT_ERROR
  }
  const settings = overrides.settings
  if (input.asJson) {
    /**
     * 分层只输出"名字 + 来源"，**不带每层原始 values**。
     *
     * values 是文件原文：用户误把 apiKey / MCP args 里的 token 写进配置时，
     * 这里会把它们原样抄进 stdout（进而进日志、截图、issue）。生效值已经在
     * `settings` 里给出，且那是经过 schema 收敛、不含凭证字段的结果。
     */
    input.io.out(
      `${JSON.stringify(
        {
          settings,
          layers: loaded.layers.map((layer) => ({ name: layer.name, source: layer.source })),
          warnings: loaded.warnings,
        },
        null,
        2,
      )}\n`,
    )
  } else {
    input.io.out('生效分层（优先级从高到低）：\n')
    for (const layer of loaded.layers) input.io.out(`  ${layer.name.padEnd(8)} ${layer.source}\n`)
    if (loaded.layers.length === 0) input.io.out('  （没有找到任何配置层，全部使用默认值）\n')
    input.io.out('\n生效值：\n')
    input.io.out(`${JSON.stringify(settings, null, 2)}\n`)
    for (const warning of loaded.warnings) input.io.err(`[配置] ${warning}\n`)
  }
  return EXIT_OK
}

/* ------------------------------------------------------------------ *
 * 辅助
 * ------------------------------------------------------------------ */

/**
 * 解析子命令真正该用的工作区目录。
 *
 * commander 的一个坑：`-C` 声明在 program 上时，写 `mod doctor -C <dir>` 会**被子命令
 * 吞掉** —— 子命令的 options 里是空的，值跑到 `program.opts()` 里去了。
 * 于是 doctor/config 会一直诊断当前目录：看起来在查工作区 A，实际查的是 B，
 * 而输出里那行"工作区"还会让人误以为生效了。两处都取一遍才不会漏。
 */
function resolveCwd(subOptions: unknown, program: Command, fallback: string): string {
  const own = isRecord(subOptions) ? stringField(subOptions, 'cwd') : undefined
  const global = program.opts<{ cwd?: string }>().cwd
  return own ?? global ?? fallback
}

/** 状态文件落在工作区外：不要把会话数据库写进用户的仓库。 */
function defaultStateFile(
  _workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): string {
  const home = homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir()
  return path.join(home, '.mod', 'state.sqlite')
}

async function findResumableTask(
  session: CliSession,
  workspaceRoot: string,
): Promise<string | undefined> {
  const tasks = await session.runtime.store.listTasks()
  const candidates = tasks
    .filter((task) => path.resolve(task.workspaceRoot) === path.resolve(workspaceRoot))
    .filter((task) => !['completed', 'failed', 'cancelled', 'expired'].includes(task.status))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
  return candidates[0]?.id
}

interface ModelOverrideInput {
  model?: string
  provider?: string
  baseUrl?: string
}

type ModelOverrideResult = { ok: true; settings: Settings } | { ok: false; error: string }

/**
 * 命令行上的模型选择：`--model` / `--provider` / `--base-url`。
 *
 * 三者都只覆盖**本次进程**的生效值，不写回任何配置文件；想长期生效写进
 * `settings.json`（`model` / `provider` / `baseUrl`）。凭证绝不在这里出现，
 * 否则会进进程列表与 shell history（security.md §5）。
 */
function applyModelOverrides(
  settings: Settings,
  overrides: ModelOverrideInput,
): ModelOverrideResult {
  let next = settings
  if (overrides.provider !== undefined) {
    const provider = normalizeProviderId(overrides.provider)
    if (!provider) {
      return {
        ok: false,
        error: `--provider 非法：${overrides.provider}（可选 anthropic | openai-compat）`,
      }
    }
    next = { ...next, provider }
  }
  if (overrides.baseUrl !== undefined) {
    const parsed = parseBaseUrl(overrides.baseUrl)
    if (!parsed.ok) return parsed
    next = { ...next, baseUrl: parsed.value }
  }
  if (overrides.model !== undefined) {
    const model = overrides.model.trim()
    if (model.length === 0) return { ok: false, error: '--model 不能为空' }
    next = { ...next, model }
  }
  return { ok: true, settings: next }
}

/** 端点只接受 http(s)：别的协议到不了任何模型服务，早点报错好过 30 秒超时。 */
function parseBaseUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, error: '--base-url 不能为空' }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/iu.exec(trimmed)?.[1]
  if (authority?.includes('@')) {
    return {
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials',
    }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    // 不回显原文：用户可能把 user:pass 拼在地址里，错误信息不该抄一遍
    return { ok: false, error: '--base-url 不是合法地址（需要 http(s) URL）' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '--base-url 必须是 http(s) 地址' }
  }
  if (url.username || url.password) {
    return {
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials',
    }
  }
  return { ok: true, value: trimmed.replace(/\/+$/, '') }
}

function buildBudgetOverride(options: GlobalOptions): Partial<Budget> | undefined {
  const budget: Partial<Budget> = {}
  if (options.maxRounds !== undefined) {
    const parsed = Number(options.maxRounds)
    if (!Number.isFinite(parsed) || parsed <= 0)
      throw new Error(`--max-rounds 非法：${options.maxRounds}`)
    budget.maxRounds = Math.floor(parsed)
  }
  if (options.maxCost !== undefined) {
    const parsed = Number(options.maxCost)
    if (!Number.isFinite(parsed) || parsed < 0)
      throw new Error(`--max-cost 非法：${options.maxCost}`)
    budget.maxCostUsd = parsed
  }
  return Object.keys(budget).length > 0 ? budget : undefined
}

function reportFailure(io: CliIo, err: unknown): number {
  const appError = err instanceof AppError ? err : undefined
  const message = err instanceof Error ? err.message : String(err)
  /**
   * 凭证缺失的 message 已经是完整的人读说明（含设置命令与自检入口），
   * 再套一层 `[失败] MODEL_AUTH_FAILED` 只会把它压成一行。
   */
  if (appError?.details?.reason === 'missing_model') {
    // 未指定模型同样是"还没开始"，整段说明直接给用户，不压成一行错误码
    io.err(`${message}\n`)
    return EXIT_ERROR
  }
  if (
    appError?.code === 'MODEL_AUTH_FAILED' &&
    appError.details?.reason === 'missing_credentials'
  ) {
    io.err(`${message}\n`)
    return EXIT_ERROR
  }
  if (appError?.code === 'MODEL_AUTH_FAILED') {
    io.err(`[失败] ${appError.code} ${message}\n`)
    io.err('提示：运行 /doctor 查看当前后端与凭证状态；401/403 通常是 Key 无效、过期或无权限。\n')
    return EXIT_ERROR
  }
  io.err(`[失败]${appError ? ` ${appError.code}` : ''} ${message}\n`)
  return EXIT_ERROR
}

function isCommanderError(err: unknown): err is { exitCode: number; code: string } {
  return (
    typeof err === 'object' && err !== null && 'exitCode' in err && typeof err.exitCode === 'number'
  )
}

/**
 * 版本号由构建期注入（`scripts/build.mjs` 读 `package.json` 的 version）。
 *
 * 不保留"运行时按 `import.meta.url` 找 package.json"的写法：打包后入口可能被挪到
 * `dist/cli/` 之外的层级，相对路径会指向不存在的位置，而失败又是静默降级成
 * `0.0.0-dev`，等于版本号悄悄错掉。未注入时（vitest 之外的裸跑）退回占位值。
 */
declare const __MOD_AGENT_VERSION__: string

async function readVersion(): Promise<string> {
  return typeof __MOD_AGENT_VERSION__ === 'string' && __MOD_AGENT_VERSION__ !== ''
    ? __MOD_AGENT_VERSION__
    : '0.0.0-dev'
}

/** 进程入口：只在真正作为 CLI 运行时注册信号与退出。 */
/**
 * 进程入口。
 *
 * 注意 argv 要去掉 node 与脚本路径两位：`runCli` 内部用的是 commander 的
 * `from: "user"` 模式，多传这两位会把 node 的路径当成子命令名，
 * 结果是 `mod doctor` 落到默认分支去跑任务 —— 症状很怪，但原因就在这两位上。
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const io = createProcessIo()
  const controller = new AbortController()
  let interrupted = false
  const onSignal = (): void => {
    if (interrupted) {
      // 第二次 Ctrl-C：用户明确要求立刻退出；先尽力还原终端，再硬退出
      restoreTerminal()
      io.close()
      process.exit(130)
    }
    interrupted = true
    controller.abort()
    // 关键：关闭输入流，让正在等待的 `io.ask()` 立刻拿到 null。
    // 只 abort 任务而不关输入，Ctrl-C 会停在提示符上，看起来像“没反应”。
    io.close()
  }
  process.on('SIGINT', onSignal)

  let code: number
  try {
    code = await runCli(argv, { io, signal: controller.signal })
  } catch (err) {
    code = reportFailure(io, err)
  } finally {
    process.off('SIGINT', onSignal)
    // 交还终端；不要在这里 process.exit，否则 stdout 里未刷出的
    // ALT_SCREEN_OFF / SHOW_CURSOR 可能被截断，终端会卡在备用屏幕。
    restoreTerminal()
    io.close()
  }
  process.exitCode = interrupted ? 130 : code
}

export { CREDENTIAL_ENV }
