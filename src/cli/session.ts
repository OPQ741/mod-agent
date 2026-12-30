/**
 * CLI 会话：把 runtime 内核接到一个 I/O 上（ADR-7 CLI-first）。
 *
 * 三条输出纪律（usage.md §4 / agent-loop.md §6.3）：
 * 1. `--print` 的 stdout 只放结果，事件、日志、审批提示一律走 stderr，
 *    以免 `mod --print ... --output-format json | jq` 被诊断行打断；
 * 2. `stream-json` 每个事件一行，末尾补一行 `type:"result"` 作为终态；
 * 3. 退出码就是成败：0 成功、1 失败、2 被人打断或挡在审批上。
 */

import { Logger, Metrics, type LogLevel } from '../observability/logger'
import { AgentRuntime, type DoctorReport } from '../runtime/runtime'
import { driveTask, type DriveResult, type ApprovalResolver } from '../runtime/driver'
import type { Budget, OutputStyle, TaskMode, TransientUiEvent } from '../shared/contracts'
import type { ModelProvider } from '../model/types'
import type { Settings } from '../config/settings'
import type { CliIo } from './io'
import { createRenderer } from './ui/output/renderers/index'
import type { OutputFormat } from './ui/output/renderers/types'
import { createDenyResolver, createMcpStartupApprover } from './approval'
import {
  formatMissingCredentials,
  formatMissingModel,
  resolveProvider,
  type ProviderAuth,
} from './provider'
import { AppError } from '../shared/errors'
import { formatDoctorReport, styleDoctorReport } from './doctor'
import type { Palette } from './ui/shared/color'
import type { ModelProfile } from '../model/profiles'
import {
  activeProfileSettingsPatch,
  applyProfileToSettings,
  loadModelProfiles,
  saveUserSettings,
} from '../config/settings'

interface SessionOptions {
  workspaceRoot: string
  settings: Settings
  provider: ModelProvider
  /** 模型后端的凭证状态；只用于预检与诊断，不参与除错。 */
  providerAuth?: ProviderAuth | undefined
  io: CliIo
  format: OutputFormat
  /** 用户目录；用于读取和保存 MCP server 信任记录。 */
  homeDir?: string | undefined
  /** 用户级 settings.json 的绝对路径；缺模型提示里展示给用户。 */
  settingsPath?: string | undefined
  /** 解析凭证用的环境变量；默认 `process.env`，测试可注入。 */
  env?: NodeJS.ProcessEnv
  /** 存储文件；不给则用内存 store（进程一退就没了）。 */
  sqliteFile?: string
  logLevel?: LogLevel
  /** json / stream-json 默认不输出诊断日志（OUT-CHANNEL-3）；--verbose 时关闭本项。 */
  quietLogs?: boolean
  hasTty?: boolean
  /** `--no-stream`：本次运行不走流式（回放、排查兼容端点时用）。 */
  streaming?: boolean
  now?: () => Date
}

interface RunOnceOptions {
  prompt: string
  mode?: TaskMode
  budget?: Partial<Budget>
  signal?: AbortSignal
  resolveApproval?: ApprovalResolver
  /** 关闭交付前的验证（例如 CI 里只想改代码、验证另跑）。 */
  noValidation?: boolean
  /** `--bare`：不加载仓库自带的 AGENTS.md / CLAUDE.md。 */
  skipProjectRules?: boolean
}

export class CliSession {
  readonly runtime: AgentRuntime
  readonly metrics: Metrics
  private readonly io: CliIo
  private readonly format: OutputFormat
  private readonly settings: Settings
  /** `/model` 换后端时整包替换（凭证状态可能随之后端变化）。 */
  private providerAuth: ProviderAuth | undefined
  private readonly env: NodeJS.ProcessEnv
  private readonly homeDir: string | undefined
  /** 用户级 settings.json 的绝对路径；缺模型提示里展示给用户。 */
  private readonly settingsPath: string | undefined
  /** `--verbose`：投影上下文用；P2 行式文案尚不随它变化。 */
  private readonly verbose: boolean
  /** 正在执行的任务 id；运行中 `/status` 用它读取实时状态。 */
  private runningTaskId: string | undefined

  private constructor(
    runtime: AgentRuntime,
    metrics: Metrics,
    io: CliIo,
    format: OutputFormat,
    settings: Settings,
    providerAuth: ProviderAuth | undefined,
    env: NodeJS.ProcessEnv,
    homeDir: string | undefined,
    settingsPath: string | undefined,
    verbose: boolean,
  ) {
    this.runtime = runtime
    this.metrics = metrics
    this.io = io
    this.format = format
    this.settings = settings
    this.providerAuth = providerAuth
    this.env = env
    this.homeDir = homeDir
    this.settingsPath = settingsPath
    this.verbose = verbose
  }

  /** 当前会话使用的输出风格。 */
  get outputStyle(): OutputStyle {
    return this.runtime.getOutputStyle()
  }

  /** 正在执行的任务 id；没有任务在跑时为 undefined。 */
  get activeTaskId(): string | undefined {
    return this.runningTaskId
  }

  setOutputStyle(style: OutputStyle): void {
    this.runtime.setOutputStyle(style)
  }

  /** 当前模型名；undefined 表示交给后端默认模型。 */
  get modelName(): string | undefined {
    return this.runtime.model
  }

  /** 当前解析出的后端（/model 展示用；不含凭证内容）。 */
  get providerInfo(): ProviderAuth | undefined {
    return this.providerAuth
  }

  /** 当前启用的模型档案 ID（不包含 Key）。 */
  get activeProfile(): string | undefined {
    return this.settings.activeProfile
  }

  /** 列出用户级模型档案，供 REPL 的 /models 使用（附带 id 方便展示）。 */
  async listModelProfiles(): Promise<Array<ModelProfile & { id: string }>> {
    const file = await loadModelProfiles(this.homeDir)
    return Object.entries(file.profiles).map(([id, profile]) => ({ id, ...profile }))
  }

  /** 在当前 REPL 会话中切换完整 Profile，包括 Provider、端点与独立凭证。 */
  async switchProfile(id: string): Promise<ProviderAuth> {
    const file = await loadModelProfiles(this.homeDir)
    const profile = file.profiles[id]
    if (!profile) {
      throw new AppError('INVALID_INPUT', `找不到模型档案：${id}（运行 /models 查看可用档案）`)
    }

    const withActive: Settings = { ...this.settings, activeProfile: id }
    const nextSettings = applyProfileToSettings(withActive, profile)
    const resolution = await resolveProvider({
      settings: nextSettings,
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
    })

    // Persist first: if the settings file cannot be written, leave the live session unchanged.
    // 只写 activeProfile 指针并清掉顶层重复字段，档案本身保持唯一来源。
    await saveUserSettings(activeProfileSettingsPatch(id), this.homeDir)
    Object.assign(this.settings, nextSettings)
    this.runtime.setProvider(resolution.provider, profile.model, nextSettings)
    this.providerAuth = resolution
    return resolution
  }

  /**
   * 交互式 `/model <id>`：在同一后端内切换模型。
   *
   * 需要重跑 `resolveProvider`：计价器与端点挂在 provider 实例上，只改 model 字符串会沿用旧价格。
   *
   * 跨后端（Claude ↔ OpenAI 兼容）直接拒绝并给出重启命令，避免把 gpt-4o 发到 Anthropic 端点得到难懂的 4xx。
   */
  async switchModel(model: string): Promise<ProviderAuth> {
    const nextModel = model.trim()
    if (nextModel.length === 0) {
      throw new AppError('INVALID_INPUT', '用法：/model <模型 id>')
    }
    if (this.providerAuth?.id === 'scripted') {
      throw new AppError('INVALID_INPUT', '回放模式（--script）不联网，不能切换模型')
    }

    const resolution = await resolveProvider({
      settings: { ...this.settings, model: nextModel },
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
    })

    if (this.providerAuth && resolution.id !== this.providerAuth.id) {
      throw new AppError(
        'INVALID_INPUT',
        `会话内只能切换同一后端的模型：当前 ${this.providerAuth.id}，${nextModel} 属于 ${resolution.id}。\n` +
          `请退出后重启：mod --provider ${resolution.id} --model ${nextModel}` +
          (resolution.baseUrl ? ` --base-url ${resolution.baseUrl}` : ''),
      )
    }

    this.runtime.setProvider(resolution.provider, nextModel)
    this.providerAuth = resolution
    return resolution
  }

  /** 当前后端是否具备发起模型请求的最低条件。 */
  get modelReady(): boolean {
    if (!this.providerAuth) return true
    return !this.providerAuth.authRequired || this.providerAuth.credentialsPresent
  }

  /** 在创建任务前预检，避免缺 key 时留下失败的假任务记录。 */
  assertModelReady(): void {
    const auth = this.providerAuth
    if (auth && !this.modelReady) {
      throw new AppError('MODEL_AUTH_FAILED', formatMissingCredentials(auth), {
        details: {
          provider: auth.id,
          credentialEnv: auth.credentialEnv,
          reason: 'missing_credentials',
        },
      })
    }
    // 模型名缺失同样在任务创建前拦截：主循环会发 `default`，网关回 404 model_not_found，
    // 容易被误认为 Key 或 Base URL 配错。回放与 SDK 自带 provider 不读该字段，不拦截。
    if (this.requiresExplicitModel) {
      throw new AppError('INVALID_INPUT', formatMissingModel(auth, this.settingsPath), {
        details: { provider: auth?.id, baseUrl: auth?.baseUrl, reason: 'missing_model' },
      })
    }
  }

  /** 真实后端必须有模型名，`loop` 不会选默认模型。 */
  private get requiresExplicitModel(): boolean {
    const id = this.providerAuth?.id
    if (id !== 'anthropic' && id !== 'openai-compat') return false
    return !this.runtime.model
  }

  static async open(options: SessionOptions): Promise<CliSession> {
    const metrics = new Metrics()
    const logLevel: LogLevel = options.logLevel ?? 'warn'
    const logger = new Logger({
      level: logLevel,
      sink: options.quietLogs ? () => {} : (line: string) => options.io.err(line),
    })
    const runtime = await AgentRuntime.create({
      workspaceRoot: options.workspaceRoot,
      settings: options.settings,
      provider: options.provider,
      logger,
      metrics,
      approveMcpServer: createMcpStartupApprover(options.io, {
        workspaceRoot: options.workspaceRoot,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      }),
      hasTty: options.hasTty ?? options.io.isTty,
      ...(options.streaming === false ? { streaming: false } : {}),
      ...(options.sqliteFile ? { sqliteFile: options.sqliteFile } : {}),
      ...(options.now ? { now: options.now } : {}),
    })
    return new CliSession(
      runtime,
      metrics,
      options.io,
      options.format,
      options.settings,
      options.providerAuth,
      options.env ?? process.env,
      options.homeDir,
      options.settingsPath,
      logLevel === 'debug',
    )
  }

  /** 跑一个新任务（headless 与交互共用这一条路径）。 */
  async runOnce(options: RunOnceOptions): Promise<DriveResult & { taskId: string }> {
    this.assertModelReady()
    const taskId = await this.runtime.createTask({
      title: titleFromPrompt(options.prompt),
      userRequest: options.prompt,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.budget ? { budget: options.budget } : {}),
    })
    const result = await this.drive(taskId, options)
    return { ...result, taskId }
  }

  /** 从检查点继续跑一个既有任务。 */
  async resumeTask(
    taskId: string,
    options: Omit<RunOnceOptions, 'prompt'> = {},
  ): Promise<DriveResult> {
    this.assertModelReady()
    const state = await this.runtime.store.getTask(taskId)
    if (!state) throw new Error(`找不到任务 ${taskId}（用 --resume 需要同一个存储文件）`)
    await this.runtime.resume(taskId)
    return this.drive(taskId, options)
  }

  private async drive(
    taskId: string,
    options: Omit<RunOnceOptions, 'prompt'>,
  ): Promise<DriveResult> {
    this.runningTaskId = taskId
    // 渲染器每次任务新建：流式正文累计与 TUI 临时事件序号都只属于本次任务。
    const renderer = createRenderer(this.format, this.io, {
      mode: options.mode ?? this.settings.mode ?? 'plan',
      verbose: this.verbose,
    })
    try {
      const result = await driveTask(this.runtime, taskId, {
        ...(options.signal ? { signal: options.signal } : {}),
        onEvent: (event) => renderer.onEvent(event),
        // 逐块正文只走内存通道；事件表由 runtime 在整句 / 定时检查点写一条。
        ...(this.format === 'text'
          ? { onTransientEvent: (event: TransientUiEvent) => renderer.onTransient?.(event) }
          : {}),
        // 不传求解器 = 停在审批点（fail-closed）；交互场景由调用方注入
        resolveApproval: options.resolveApproval ?? createDenyResolver(this.io),
        ...(options.noValidation ? { validationChecks: [] } : {}),
        ...(options.skipProjectRules ? { skipProjectRules: true } : {}),
      })
      renderer.final(taskId, result)
      // 等显示队列排空（底层流背压解除或已降级）再返回；不接入信号处理（OUT-FLOW-6）。
      await renderer.flush?.()
      return result
    } finally {
      if (this.runningTaskId === taskId) this.runningTaskId = undefined
    }
  }

  async doctor(): Promise<DoctorReport> {
    return this.runtime.doctor()
  }

  /** 交互式 `/doctor` 的人读输出；与 `mod doctor` 共用同一套字段。传 palette 则上色 + 图标。 */
  async doctorText(palette?: Palette): Promise<string> {
    const report = await this.doctor()
    const auth: ProviderAuth = this.providerAuth ?? {
      id: 'scripted',
      credentialsPresent: true,
      authRequired: false,
      notes: ['no provider auth information'],
    }
    const plain = formatDoctorReport(report, auth, this.settings)
    return palette ? styleDoctorReport(plain, palette) : plain
  }

  async diff(statOnly = true): Promise<string> {
    const result = await this.runtime.diff({ statOnly })
    return result.stdout || result.stderr
  }

  async close(): Promise<void> {
    await this.runtime.close()
    this.io.close()
  }
}

function titleFromPrompt(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? prompt
  return firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine
}
