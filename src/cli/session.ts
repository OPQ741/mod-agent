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
import type { Budget, OutputStyle, TaskMode, TaskEvent } from '../shared/contracts'
import type { ModelProvider } from '../model/types'
import type { Settings } from '../config/settings'
import type { CliIo } from './io'
import { buildJsonResult, renderEventText, renderFinalText, type OutputFormat } from './ui/render'
import { createDenyResolver, createMcpStartupApprover } from './approval'
import {
  formatMissingCredentials,
  formatMissingModel,
  resolveProvider,
  type ProviderAuth,
} from './provider'
import { AppError } from '../shared/errors'
import { isRecord, stringField } from '../shared/guards'
import { formatDoctorReport } from './doctor'
import { profileToSettingsPatch, type ModelProfile } from '../model/profiles'
import { loadModelProfiles } from '../config/settings'
import { saveUserSettings } from '../config/settings'
import { defaultAuthStyle } from '../shared/transport'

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
  /**
   * 本次任务已流式写到 stdout 的正文。
   *
   * 收尾时据此决定是否再打印 summary：流式场景下答案已逐段输出，
   * 再重复整段会让 `--print` 的输出重复一遍。
   * 中途取消也走这条判断，stdout 已有半句话，不再补完整摘要。
   */
  private streamedText = ''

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
  }

  /** 当前会话使用的输出风格。 */
  get outputStyle(): OutputStyle {
    return this.runtime.getOutputStyle()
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

  /** 当前生效的模型 Profile 凭证引用（不包含 Key）。 */
  get activeCredentialRef(): string | undefined {
    return this.settings.credentialRef
  }

  /** 列出用户级模型档案，供 REPL 的 /models 使用。 */
  async listModelProfiles(): Promise<ModelProfile[]> {
    const file = await loadModelProfiles(this.homeDir)
    return file.profiles
  }

  /** 在当前 REPL 会话中切换完整 Profile，包括 Provider、端点与独立凭证。 */
  async switchProfile(id: string): Promise<ProviderAuth> {
    const file = await loadModelProfiles(this.homeDir)
    const profile = file.profiles.find((item) => item.id === id)
    if (!profile) {
      throw new AppError('INVALID_INPUT', `找不到模型档案：${id}（运行 /models 查看可用档案）`)
    }

    const nextSettings: Settings = {
      ...this.settings,
      model: profile.model,
      provider: profile.provider,
      baseUrl: profile.baseUrl,
      authRequired: profile.authRequired,
      credentialRef: profile.credentialRef ?? profile.id,
      // 传输层整体跟着档案走，旧档案的 `api-key` 鉴权风格或 `api-version` 套到新端点会被拒收。
      authStyle: profile.authStyle ?? defaultAuthStyle(profile.provider),
      ...(profile.contextWindowTokens
        ? {
            limits: {
              ...this.settings.limits,
              contextWindowTokens: profile.contextWindowTokens,
            },
          }
        : {}),
      ...(profile.pricing ? { pricing: profile.pricing } : {}),
    }
    // 档案没声明的附加头/query 要删掉，`...this.settings` 会带入上一个档案的 `api-version`。
    if (profile.extraHeaders) nextSettings.extraHeaders = profile.extraHeaders
    else delete nextSettings.extraHeaders
    if (profile.extraQuery) nextSettings.extraQuery = profile.extraQuery
    else delete nextSettings.extraQuery
    const resolution = await resolveProvider({
      settings: nextSettings,
      env: this.env,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
    })

    // Persist first: if the settings file cannot be written, leave the live session unchanged.
    // 落盘在 cli 这一侧：model 只负责把画像翻译成设置字段（见 profileToSettingsPatch）。
    await saveUserSettings(profileToSettingsPatch(profile), this.homeDir)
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
    const logger = new Logger({
      level: options.logLevel ?? 'warn',
      sink: (line: string) => options.io.err(line),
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
    this.streamedText = ''
    const result = await driveTask(this.runtime, taskId, {
      ...(options.signal ? { signal: options.signal } : {}),
      onEvent: (event) => this.emitEvent(event),
      // 不传求解器 = 停在审批点（fail-closed）；交互场景由调用方注入
      resolveApproval: options.resolveApproval ?? createDenyResolver(this.io),
      ...(options.noValidation ? { validationChecks: [] } : {}),
      ...(options.skipProjectRules ? { skipProjectRules: true } : {}),
    })
    this.emitFinal(taskId, result)
    await this.io.drain?.()
    return result
  }

  private async emitEvent(event: TaskEvent): Promise<void> {
    try {
      if (this.format === 'stream-json') {
        this.io.out(`${JSON.stringify(event)}\\n`)
        return
      }
      if (this.format === 'text') {
        // 全屏 TUI 消费结构化事件并维护稳定的 message / tool-call 生命周期；
        // 行式 CLI 没有 event 通道，继续使用原有的人读文本渲染。
        if (this.io.event) {
          this.io.event(event)
          return
        }
        /**
         * 流式正文写 stdout（它就是结果本身），其余事件写 stderr，
         * 这样 `mod --print "..."` 重定向得到的是干净的答案。
         */
        if (event.type === 'agent.message_delta') {
          const text = deltaText(event)
          if (text.length > 0) {
            this.streamedText += text
            this.io.out(text)
          }
          return
        }
        const line = renderEventText(event)
        if (line !== undefined) this.io.err(`${line}\\n`)
      }
    } finally {
      // The driver awaits this callback, so slow terminal writes apply backpressure
      // to event production instead of allowing an unbounded stdout buffer.
      await this.io.drain?.()
    }
  }

  private emitFinal(taskId: string, result: DriveResult): void {
    if (this.format === 'json') {
      const payload = buildJsonResult({
        taskId,
        ...(result.outcome ? { outcome: result.outcome } : {}),
        durationMs: result.durationMs,
        ...(result.usage ? { usage: result.usage } : {}),
        metrics: result.metrics,
        ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
      })
      this.io.out(`${JSON.stringify(payload, null, 2)}\n`)
      return
    }
    if (this.format === 'stream-json') {
      const payload = buildJsonResult({
        taskId,
        ...(result.outcome ? { outcome: result.outcome } : {}),
        durationMs: result.durationMs,
        ...(result.usage ? { usage: result.usage } : {}),
        metrics: result.metrics,
        ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
      })
      this.io.out(`${JSON.stringify(payload)}\n`)
      return
    }
    // 流式正文没以换行结尾时先补一个，避免摘要与正文粘成一行
    if (this.streamedText.length > 0) this.io.out('\n')
    const text = renderFinalText({
      ...(result.outcome ? { outcome: result.outcome } : {}),
      durationMs: result.durationMs,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
      // 正文已流式输出，末尾不再重复 summary
      omitSummary: this.streamedText.length > 0,
    })
    if (text.length > 0) this.io.out(`${text}\n`)
  }

  async doctor(): Promise<DoctorReport> {
    return this.runtime.doctor()
  }

  /** 交互式 `/doctor` 的人读输出；与 `mod doctor` 共用同一套字段。 */
  async doctorText(): Promise<string> {
    const report = await this.doctor()
    const auth: ProviderAuth = this.providerAuth ?? {
      id: 'scripted',
      credentialsPresent: true,
      authRequired: false,
      notes: ['no provider auth information'],
    }
    return formatDoctorReport(report, auth, this.settings)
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

/** `agent.message_delta` 的 payload 只有 `{ turn, text }`，缺字段时按空串处理。 */
function deltaText(event: TaskEvent): string {
  const payload = event.payload
  return isRecord(payload) ? (stringField(payload, 'text') ?? '') : ''
}
