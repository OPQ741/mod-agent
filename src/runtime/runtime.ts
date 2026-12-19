/**
 * AgentRuntime：把各模块装配成一个可跑的系统（development-guide.md §3 依赖顺序）。
 *
 * 依赖拓扑：
 *   shared → model → tools → policy → runtime → store
 *
 * `runtime` 不直接 import `fs` / `child_process` / 模型厂商 SDK，一律通过接口注入
 * （architecture.md §6 边界约束）。CLI 与 SDK 共用这一个内核（ADR-10），
 * 两个前端只做入参与输出适配。
 */

import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import type {
  CommandRequest,
  CommandRequestInput,
  CommandResult,
  ExecutionPlan,
  NetworkProfile,
  TaskEvent,
  TaskEventPayload,
  TaskEventType,
  TransientUiEvent,
} from '../shared/contracts'
import { AppError } from '../shared/errors'
import { newTaskId } from '../shared/ids'
import { sha256 } from '../shared/hash'
import { DEFAULT_SETTINGS, type Settings } from '../config/settings'
import { PathGuard, loadGitignorePatterns } from '../policy/pathguard'
import { PolicyEngine } from '../policy/engine'
import { createAutoClassifier } from '../policy/classifier'
import { ToolRegistry } from '../tools/registry'
import { ToolExecutor } from '../tools/executor'
import { HookManager, type HookDefinition } from '../tools/hooks'
import { discoverChecks, type DiscoveredCheck } from '../tools/builtin/command'
import type { McpServerStartupRequest } from '../mcp/trust'
import { planProgress } from '../tools/builtin/plan'
import {
  SUBAGENT_READ_ONLY_TOOLS,
  SUBAGENT_WORKTREE_TOOLS,
  type SpawnInput,
  type SubagentResult,
} from '../tools/builtin/subagent'
import { selectSandbox, type SandboxBackend } from '../sandbox/index'
import type { SandboxSelection } from '../sandbox/index'
import type { SandboxIsolationFacts } from '../sandbox/types'
import { TaskLifecycle, type CreateTaskInput } from './lifecycle'
import { TaskRunner } from './turn'

export type { CreateTaskInput } from './lifecycle'
import { ModelGateway } from '../model/gateway'
import type { ModelMessage, ModelProvider } from '../model/types'
import { createStore } from '../store/sqlite'
import type { Store } from '../store/types'
import { Logger, Metrics } from '../observability/logger'
import type { ValidationCheck } from '../validation/runner'
import type { LoopOutcome } from './loop/index'
import { type OutputStyle, type ToolExecutionContext } from '../shared/contracts'
import { createWorktree, removeWorktree } from '../worktree/index'
import { EditEngine } from '../patch/edit'
import { SubagentConcurrencyGate } from './subagent-concurrency'
import { CapabilityAssembler, type McpServerStatus, type TaskScopedState } from './capabilities'

const TASK_LEASE_TTL_MS = 30_000
const TASK_LEASE_HEARTBEAT_MS = 10_000

/**
 * 从已持久化的 transcript 恢复曾读取过的文件路径，仅用于动态规则发现。
 *
 * 不恢复 EditEngine 的 read-before-edit 授权：文件可能在暂停期间变化，
 * 历史读取不能当作对当前磁盘内容的新鲜读取。
 */
async function collectPreviouslyReadPaths(
  messages: readonly ModelMessage[],
  workspaceRoot: string,
): Promise<string[]> {
  const root = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot))
  const paths = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type !== 'tool_use' || block.name !== 'repo.read_file') continue
      const requestedPath = block.input.path
      if (typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath)) continue

      const absolute = path.resolve(requestedPath)
      // Resolve the parent directory, not the file itself: a file may have been
      // deleted while the task was paused, but a symlinked parent must never let
      // historical reads pull rule files from outside the current workspace.
      const realParent = await fs.realpath(path.dirname(absolute)).catch(() => undefined)
      if (!realParent) continue
      const relative = path.relative(root, realParent)
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        continue
      }
      paths.add(path.join(realParent, path.basename(absolute)))
    }
  }
  return [...paths]
}

export interface RuntimeOptions {
  workspaceRoot: string
  settings?: Settings
  provider: ModelProvider
  store?: Store
  logger?: Logger
  metrics?: Metrics
  /** 工具钩子（观察 / 入参改写 / 安全拦截 / 审计），由调用方注入。Hook 是可执行代码，不从仓库文件自动加载；加载外部 Hook 需要单独的信任与审批设计。 */
  hooks?: readonly HookDefinition[]
  /**
   * MCP 启动审批。未注入审批器或审批未通过时，server 不会启动。
   * CLI 负责提供交互审批与持久化信任；SDK 调用方必须显式提供自己的审批策略。
   */
  approveMcpServer?: (request: McpServerStartupRequest) => Promise<boolean>
  /** SQLite 文件路径；不传则用内存 store。 */
  sqliteFile?: string
  hasTty?: boolean
  /** 关闭流式（`--no-stream`）。只影响本次运行，不改变 provider 的能力声明；网关取两者交集。 */
  streaming?: boolean
  now?: () => Date
}

export interface RunOptions {
  signal?: AbortSignal
  /** 交付前要跑的验证命令；不传则自动从 package.json 发现。 */
  validationChecks?: readonly ValidationCheck[]
  compactionEnabled?: boolean
  /** 不加载仓库的 AGENTS.md / CLAUDE.md（`--bare`），CI 无人值守时避免仓库规则影响结果。 */
  skipProjectRules?: boolean
  /** 额外工具白名单；子 Agent 用它将能力面收窄到只读工具。 */
  allowedTools?: ReadonlySet<string>
  /** 仅内存的临时 UI 事件出口；不落库，记录到事件流的是检查点事件。 */
  onTransientEvent?: (event: TransientUiEvent) => void
  /** 子 Agent 不启动 MCP，避免侦察任务拉起浏览器或远端 server。 */
  skipMcp?: boolean
  /**
   * 本任务使用的策略引擎（内部参数，非用户配置）。
   * 子 Agent 传 `policy.fork()` 的实例，拒绝配额按任务计（见 `PolicyEngine.fork`）；普通任务沿用 runtime 单例。
   */
  policy?: PolicyEngine
}

export class AgentRuntime {
  readonly settings: Settings
  readonly store: Store
  readonly registry: ToolRegistry
  readonly pathGuard: PathGuard
  readonly executor: ToolExecutor
  readonly policy: PolicyEngine
  readonly logger: Logger
  readonly metrics: Metrics
  readonly workspaceRoot: string
  private readonly providerForSubagents: ModelProvider

  /** 模型网关可被会话内换模型替换（`/model`），对外只暴露只读 getter。 */
  private gatewayInstance: ModelGateway
  /** 本次运行是否允许流式；换 provider 重建网关时必须沿用同一档位。 */
  private readonly streamingEnabled: boolean

  private readonly sandboxSelection: SandboxSelection
  private readonly sandbox: SandboxBackend
  /**
   * 任务级运行态：计划模式开关 + 已被 `tool_search` 激活的延迟工具。
   * 作用域是 taskId，同一个 Runtime 跑多个任务时互不影响。
   */
  private readonly taskStates = new Map<string, TaskScopedState>()
  /** 会话级表达偏好；每个新任务装配静态提示词时读取。 */
  private outputStyle: OutputStyle
  /** 能力装配：内置工具、计划工具、技能、插件 bundle、MCP server。可脱离任务单独构造与测试。 */
  private readonly capabilities: CapabilityAssembler
  /** 任务生命周期：创建 / 暂停 / 取消 / 恢复 / 审批（见 lifecycle.ts）。需晚于 `policy` 构造，审批决策要写会话级放行表。 */
  private readonly lifecycle: TaskLifecycle
  /** 任务执行：`run()` / `runInternal`（见 turn.ts）。依赖最多，最后构造。 */
  private readonly turn: TaskRunner
  /**
   * 正在运行的任务集合（单飞锁）。
   * 同一 taskId 同时跑两个循环会撞事件序号（`(task_id, seq)` 唯一）、重复副作用、
   * 互相覆盖状态，所以第一版直接拒绝并发。
   */
  private readonly runningTasks = new Set<string>()
  /** 每个 Runtime 实例使用独立 owner，避免旧实例释放新实例的租约。 */
  private readonly leaseOwnerId = randomUUID()
  /** taskId → 子 Agent 深度；父任务是 0，子 Agent 是 1，首版不允许更深。 */
  private readonly subagentDepth = new Map<string, number>()
  /** Bound concurrent children across tasks sharing this Runtime instance. */
  private readonly subagentGate = new SubagentConcurrencyGate(2)
  private readonly storeDegradedReason: string | undefined
  private readonly now: () => Date

  private constructor(
    options: RuntimeOptions,
    assembled: {
      store: Store
      settings: Settings
      sandboxSelection: SandboxSelection
      degradedReason?: string
    },
  ) {
    this.workspaceRoot = path.resolve(options.workspaceRoot)
    this.providerForSubagents = options.provider
    this.settings = assembled.settings
    this.outputStyle = this.settings.outputStyle
    this.store = assembled.store
    this.sandboxSelection = assembled.sandboxSelection
    this.sandbox = assembled.sandboxSelection.backend
    this.storeDegradedReason = assembled.degradedReason
    this.logger = options.logger ?? new Logger({ level: 'warn' })
    this.metrics = options.metrics ?? new Metrics()
    this.now = options.now ?? (() => new Date())

    this.pathGuard = new PathGuard({
      workspaceRoot: this.workspaceRoot,
      // `?: boolean` 不接受显式 undefined，只传配置了的键。
      ...(this.settings.respectGitignore !== undefined
        ? { respectGitignore: this.settings.respectGitignore }
        : {}),
    })
    // EditEngine 的已读表是 read-before-edit 的依据，按任务创建（见 turn.ts `run()`），这里不建 runtime 级实例。

    // auto 档的裁决器：确定性、fail-closed（见 `policy/classifier.ts`），只在 `permissionMode: "auto"` 时调用。
    this.policy = new PolicyEngine({
      settings: this.settings,
      cwd: this.workspaceRoot,
      hasTty: options.hasTty ?? false,
      classifier: createAutoClassifier(),
    })

    this.gatewayInstance = new ModelGateway({
      provider: options.provider,
      timeoutMs: this.settings.limits.modelTimeoutMs,
      maxRetries: this.settings.limits.modelMaxRetries,
      ...(options.streaming === false ? { streaming: false } : {}),
      onRetry: (event) => {
        this.metrics.increment('model.retry')
        this.logger.info('retry.api', { ...event })
      },
    })
    this.streamingEnabled = options.streaming !== false

    this.registry = new ToolRegistry()
    // 装配器在 registry 之后、executor 之前构造：内置工具要在 executor 拿快照前进表。
    // 四个回调都指向 Runtime 自身方法，装配层可以问任务状态，Runtime 不读装配层内部状态。
    this.capabilities = new CapabilityAssembler({
      workspaceRoot: this.workspaceRoot,
      settings: this.settings,
      registry: this.registry,
      pathGuard: this.pathGuard,
      logger: this.logger,
      ...(options.approveMcpServer ? { approveMcpServer: options.approveMcpServer } : {}),
      taskState: (taskId) => this.taskState(taskId),
      peekTaskState: (taskId) => this.taskStates.get(taskId),
      spawnSubagent: (input, ctx) => this.spawnSubagent(input, ctx),
      writePlanFile: (taskId, plan) => this.writePlanFile(taskId, plan),
      readPackageJson: (cwd) => readPackageJson(cwd),
    })
    this.capabilities.registerBuiltinTools()

    this.lifecycle = new TaskLifecycle({
      store: this.store,
      settings: this.settings,
      workspaceRoot: this.workspaceRoot,
      logger: this.logger,
      policy: this.policy,
      leaseOwnerId: this.leaseOwnerId,
      now: this.now,
      leaseTtlMs: TASK_LEASE_TTL_MS,
      assertModelConfigured: () => this.assertModelConfigured(),
      appendEvent: <K extends TaskEventType>(
        taskId: string,
        type: K,
        payload: TaskEventPayload<K>,
      ) => this.appendEvent(taskId, type, payload),
    })
    this.executor = new ToolExecutor({
      registry: this.registry,
      ...(options.hooks && options.hooks.length > 0
        ? {
            hooks: new HookManager({ hooks: options.hooks, logger: this.logger }).toToolHooks(),
          }
        : {}),
      policyVersion: this.policyVersion(),
      persistThresholdTokens: Math.floor(this.settings.limits.readMaxOutputTokens / 3),
    })

    // 执行层最后构造，依赖 store / sandbox / executor / policy。
    // 可变项（网关、表达风格、技能索引）传 getter 而非快照，/model 换 provider 后才能看到新网关。
    this.turn = new TaskRunner({
      store: this.store,
      settings: this.settings,
      workspaceRoot: this.workspaceRoot,
      registry: this.registry,
      executor: this.executor,
      sandbox: this.sandbox,
      pathGuard: this.pathGuard,
      policy: this.policy,
      logger: this.logger,
      metrics: this.metrics,
      now: this.now,
      leaseOwnerId: this.leaseOwnerId,
      leaseTtlMs: TASK_LEASE_TTL_MS,
      heartbeatMs: TASK_LEASE_HEARTBEAT_MS,
      runningTasks: this.runningTasks,
      taskStates: this.taskStates,
      getGateway: () => this.gateway,
      getOutputStyle: () => this.outputStyle,
      getProjectSkills: () => this.capabilities.projectSkills,
      getMcpServers: () => this.capabilities.mcpServerStatus,
      getPolicyVersion: () => this.policyVersion(),
      assertModelConfigured: () => this.assertModelConfigured(),
      loadProjectSkills: () => this.capabilities.loadProjectSkills(),
      loadMcpServers: () => this.capabilities.loadMcpServers(),
      autoDiscoverChecks: () => this.autoDiscoverChecks(),
      collectPreviouslyReadPaths: (messages, workspaceRoot) =>
        collectPreviouslyReadPaths(messages, workspaceRoot),
      inferRuleTarget: (request, workspaceRoot) => inferRuleTarget(request, workspaceRoot),
    })
  }

  /* ---------------- 构造 ---------------- */

  static async create(options: RuntimeOptions): Promise<AgentRuntime> {
    const settings = options.settings ?? structuredClone(DEFAULT_SETTINGS)
    // `createStore` 降级时会带回 `degradedReason`，注入 store 时没有，所以写成可选属性。
    const storeResult: { store: Store; degradedReason?: string } = options.store
      ? { store: options.store }
      : await createStore(options.sqliteFile ? { sqliteFile: options.sqliteFile } : {})
    const sandboxSelection = await selectSandbox({
      settings,
      workspaceRoot: path.resolve(options.workspaceRoot),
      assertCwd: (cwd) =>
        new PathGuard({ workspaceRoot: path.resolve(options.workspaceRoot) }).assertCwd(cwd),
    })
    const runtime = new AgentRuntime(options, {
      store: storeResult.store,
      settings,
      sandboxSelection,
      ...(storeResult.degradedReason ? { degradedReason: storeResult.degradedReason } : {}),
    })
    // `PathGuard` 构造是同步的，读 `.gitignore` 是异步的，所以在这里补进去。
    // `respectGitignore` 关闭时不读盘。
    if (settings.respectGitignore) {
      runtime.pathGuard.setGitignorePatterns(await loadGitignorePatterns(runtime.workspaceRoot))
    }
    // 启动时清一次过期审批，避免 `--resume` 把进程重启前的 `pending` 当成仍在等待。
    await runtime.store.expireApprovals(runtime.now())
    return runtime
  }

  /** 取（必要时创建）某个任务的运行态。`run()` 结束时会删掉条目，Map 大小与活跃任务数成正比。 */
  private taskState(taskId: string): TaskScopedState {
    let state = this.taskStates.get(taskId)
    if (!state) {
      state = {
        initialized: false,
        planModeActive: false,
        activatedDeferred: new Set<string>(),
        editEngine: new EditEngine(),
      }
      this.taskStates.set(taskId, state)
    }
    return state
  }

  /* ---------------- 能力装配：实现见 capabilities.ts ---------------- */

  /** 启动装配的转发点，覆盖 `doctor()` 的调用面。装配顺序（内置工具 → 技能 → MCP）属于启动契约，集中在这里。 */
  private async loadMcpServers(): Promise<void> {
    return this.capabilities.loadMcpServers()
  }
  /**
   * 把计划写到工作区的 `.mod/plans/<taskId>.md`。
   *
   * 放在 `.mod` 是因为它是运行时产物（已被 `.gitignore` 忽略），不是源码改动。
   * 由 runtime 落盘而不经过工具，计划工具的能力声明仍是 read。
   * 进入时写骨架，提交时覆盖为完整计划，任务结束后可直接打开 review。
   */
  private async writePlanFile(taskId: string, plan?: ExecutionPlan): Promise<string> {
    const dir = path.join(this.workspaceRoot, '.mod', 'plans')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, `${taskId.replace(/[^A-Za-z0-9_-]/g, '_')}.md`)
    await fs.writeFile(file, renderPlanMarkdown(taskId, plan, this.now()), 'utf8')
    return file
  }

  /** 策略版本：配置变化时版本号随之变化，审批因此不会跨策略复用。 */
  policyVersion(): string {
    return sha256(
      JSON.stringify({
        allow: this.settings.permissions.allow,
        ask: this.settings.permissions.ask,
        deny: this.settings.permissions.deny,
        mode: this.settings.permissionMode,
      }),
    ).slice(0, 16)
  }

  /** 当前 CLI / SDK 会话正在使用的输出风格。 */
  getOutputStyle(): OutputStyle {
    return this.outputStyle
  }

  /** 只改变后续任务的系统提示词，不修改权限或任务模式。 */
  setOutputStyle(style: OutputStyle): void {
    this.outputStyle = style
    this.logger.info('output_style.changed', { style })
  }

  get gateway(): ModelGateway {
    return this.gatewayInstance
  }

  /** 当前模型名：主循环每轮都从 settings 读它，换模型只改这一处。 */
  get model(): string | undefined {
    return this.settings.model
  }

  /**
   * 真实后端不能没有模型名（缺省时主循环会发 "default"，网关只会回 404）。
   * CLI 开会话时已预检过；这里兜住不走 CLI 预检的入口（SDK 的 `query()`、直接调用 `resume`）。
   * 回放 provider 不读模型字段，不拦。
   */
  private assertModelConfigured(): void {
    const providerId = this.gateway.providerId
    if (providerId !== 'anthropic' && providerId !== 'openai-compat') return
    if (this.settings.model?.trim()) return
    throw new AppError(
      'INVALID_INPUT',
      '[missing model] settings.model is not set; the real provider needs an explicit model id ' +
        '(CLI: --model <id>, or settings.model). Without it the request falls back to "default".',
      { details: { provider: providerId, reason: 'missing_model' } },
    )
  }

  /**
   * 会话内切换模型 / 后端（交互式 `/model`）。
   * 网关持有 provider 实例（地址、凭证、计价器），所以要连 provider 一起换并重建网关；
   * 只改 `settings.model` 会让请求继续打到旧端点。
   */
  setProvider(provider: ModelProvider, model: string, settings?: Settings): void {
    if (settings) Object.assign(this.settings, settings)
    this.settings.model = model
    this.gatewayInstance = new ModelGateway({
      provider,
      timeoutMs: this.settings.limits.modelTimeoutMs,
      maxRetries: this.settings.limits.modelMaxRetries,
      ...(this.streamingEnabled ? {} : { streaming: false }),
      onRetry: (event) => {
        this.metrics.increment('model.retry')
        this.logger.info('retry.api', { ...event })
      },
    })
    this.logger.info('model.changed', { model, provider: provider.id })
  }

  /* ---------------- 任务生命周期：实现见 lifecycle.ts ---------------- */

  async createTask(input: CreateTaskInput): Promise<string> {
    return this.lifecycle.createTask(input)
  }

  async pause(taskId: string): Promise<void> {
    return this.lifecycle.pause(taskId)
  }

  async cancel(taskId: string, reason = 'cancelled by user'): Promise<void> {
    return this.lifecycle.cancel(taskId, reason)
  }

  async resume(
    taskId: string,
  ): Promise<{ resumed: boolean; openCalls: number; unknownOutcomes: string[] }> {
    return this.lifecycle.resume(taskId)
  }

  async decideApproval(
    approvalId: string,
    decision: 'allowed' | 'denied',
    by: string,
    options?: { parameterHash?: string; reason?: string },
  ): Promise<'allowed' | 'denied' | 'expired'> {
    return this.lifecycle.decideApproval(approvalId, decision, by, options)
  }

  async isApproved(toolName: string, args: Record<string, unknown>): Promise<boolean> {
    return this.lifecycle.isApproved(toolName, args)
  }

  /**
   * 只读侦察子 Agent。
   *
   * 复用同一条 `run()`，不另起循环：子任务有自己的 taskId、消息、检查点与预算，
   * 与父任务共享 store、workspace、模型网关。父循环在工具调用里等待它，
   * 同一时刻只有一个活跃循环，不会产生两套事件序号。
   *
   * 首版边界：mode 固定 plan、工具白名单只读、不能再 spawn、跳过 MCP。
   */
  private async spawnSubagent(
    input: SpawnInput,
    ctx: ToolExecutionContext,
  ): Promise<SubagentResult> {
    const release = this.subagentGate.acquire()
    try {
      return await this.runSubagent(input, ctx)
    } finally {
      release()
    }
  }

  private async runSubagent(input: SpawnInput, ctx: ToolExecutionContext): Promise<SubagentResult> {
    const parentDepth = this.subagentDepth.get(ctx.taskId) ?? 0
    if (parentDepth >= 1) {
      throw new AppError(
        'SUBAGENT_DEPTH_EXCEEDED',
        'sub-agents cannot spawn another sub-agent in this version (max depth 1)',
      )
    }
    if (ctx.signal.aborted)
      throw new AppError('TOOL_CANCELLED', 'sub-agent was cancelled before it started')

    if (input.mode === 'worktree') {
      return this.spawnWorktreeSubagent(input, ctx, parentDepth)
    }

    const childTaskId = await this.createTask({
      title: `subagent: ${input.task.slice(0, 80)}`,
      userRequest: input.task,
      mode: 'plan',
      budget: {
        maxRounds: input.maxRounds,
        maxToolCalls: 40,
        maxCostUsd: 0.25,
        maxWallClockMs: 5 * 60_000,
        maxNoProgressRounds: 2,
        maxRepairRounds: 0,
      },
    })
    this.subagentDepth.set(childTaskId, parentDepth + 1)
    this.logger.info('subagent.started', { parentTaskId: ctx.taskId, childTaskId })

    try {
      const run = this.run(childTaskId, {
        signal: ctx.signal,
        validationChecks: [],
        skipMcp: true,
        allowedTools: new Set(SUBAGENT_READ_ONLY_TOOLS),
        // 子 Agent 用独立拒绝配额，不消耗父任务的额度；会话级放行仍继承。
        policy: this.policy.fork(),
      })
      let outcome: LoopOutcome
      for (;;) {
        const next = await run.next()
        if (next.done) {
          outcome = next.value
          break
        }
        // 子 Agent 的事件留在自己的任务里；父工具只拿回摘要，避免 transcript 污染父上下文
      }

      const state = await this.store.getTask(childTaskId)
      const status: SubagentResult['status'] =
        outcome.status === 'completed'
          ? 'completed'
          : outcome.status === 'failed'
            ? 'failed'
            : 'blocked'
      this.logger.info('subagent.finished', { childTaskId, status })
      return {
        childTaskId,
        status,
        summary: outcome.summary ?? '',
        changedFiles: outcome.changedFiles,
        turns: outcome.turns,
        ...(state?.usage
          ? {
              usage: {
                inputTokens: state.usage.inputTokens,
                outputTokens: state.usage.outputTokens,
                costUsd: state.usage.costUsd,
              },
            }
          : {}),
      }
    } catch (err) {
      if (err instanceof AppError) throw err
      throw new AppError('TOOL_FAILED', err instanceof Error ? err.message : String(err), {
        cause: err,
      })
    } finally {
      this.subagentDepth.delete(childTaskId)
    }
  }

  /**
   * Run a writable Subagent in a dedicated Git worktree. The worktree is retained
   * after completion so the parent/user can inspect the diff; it is never merged.
   */
  private async spawnWorktreeSubagent(
    input: SpawnInput,
    ctx: ToolExecutionContext,
    parentDepth: number,
  ): Promise<SubagentResult> {
    const worktree = await createWorktree({
      cwd: this.workspaceRoot,
      taskId: `subagent-${ctx.taskId}-${newTaskId().slice(0, 8)}`,
    })
    let childRuntime: AgentRuntime | undefined
    let childTaskCreated = false
    try {
      if (ctx.signal.aborted) {
        throw new AppError('TOOL_CANCELLED', 'sub-agent was cancelled before it started')
      }
      childRuntime = await AgentRuntime.create({
        workspaceRoot: worktree.path,
        settings: this.settings,
        provider: this.providerForSubagents,
        store: this.store,
        logger: this.logger,
        metrics: this.metrics,
        streaming: this.streamingEnabled,
      })
      const childTaskId = await childRuntime.createTask({
        title: `subagent: ${input.task.slice(0, 80)}`,
        userRequest: input.task,
        mode: 'edit',
        budget: {
          maxRounds: input.maxRounds,
          maxToolCalls: 40,
          maxCostUsd: 0.25,
          maxWallClockMs: 5 * 60_000,
          maxNoProgressRounds: 2,
          maxRepairRounds: 0,
        },
      })
      childTaskCreated = true
      this.subagentDepth.set(childTaskId, parentDepth + 1)
      this.logger.info('subagent.worktree_started', {
        parentTaskId: ctx.taskId,
        childTaskId,
        worktreePath: worktree.path,
        branch: worktree.branch,
        baseCommit: worktree.baseCommit,
      })
      childRuntime.subagentDepth.set(childTaskId, parentDepth + 1)

      const run = childRuntime.run(childTaskId, {
        signal: ctx.signal,
        validationChecks: [],
        skipMcp: true,
        allowedTools: new Set(SUBAGENT_WORKTREE_TOOLS),
        policy: childRuntime.policy.fork(),
      })
      let outcome: LoopOutcome
      for (;;) {
        const next = await run.next()
        if (next.done) {
          outcome = next.value
          break
        }
      }

      const state = await this.store.getTask(childTaskId)
      const status: SubagentResult['status'] =
        outcome.status === 'completed'
          ? 'completed'
          : outcome.status === 'failed'
            ? 'failed'
            : 'blocked'
      this.logger.info('subagent.worktree_finished', {
        childTaskId,
        status,
        changedFiles: outcome.changedFiles.length,
        worktreePath: worktree.path,
      })
      return {
        childTaskId,
        status,
        summary: outcome.summary ?? '',
        changedFiles: outcome.changedFiles,
        turns: outcome.turns,
        worktree: {
          path: worktree.path,
          branch: worktree.branch,
          baseCommit: worktree.baseCommit,
        },
        ...(state?.usage
          ? {
              usage: {
                inputTokens: state.usage.inputTokens,
                outputTokens: state.usage.outputTokens,
                costUsd: state.usage.costUsd,
              },
            }
          : {}),
      }
    } catch (error) {
      if (!childTaskCreated) await removeWorktree(worktree).catch(() => undefined)
      throw error
    } finally {
      if (childRuntime) await childRuntime.close({ closeStore: false })
    }
  }

  /** 运行任务。返回 async generator，消费端不消费就不会继续跑（背压）。实现见 turn.ts。 */
  async *run(
    taskId: string,
    options: RunOptions = {},
  ): AsyncGenerator<TaskEvent, LoopOutcome, void> {
    // `return yield*` 把 generator 的返回值（LoopOutcome）沿委托链透出。
    return yield* this.turn.run(taskId, options)
  }

  /** 只读取回工作区 diff（`/diff`、交付报告用）。走同一个沙箱通道，不另开 exec 路径，避免绕过策略与审计。 */
  async diff(options: { statOnly?: boolean; cwd?: string } = {}): Promise<CommandResult> {
    return this.sandbox.exec(
      normalize(
        {
          executable: 'git',
          args: options.statOnly ? ['diff', '--stat'] : ['diff'],
          cwd: options.cwd ?? this.workspaceRoot,
          timeoutMs: 30_000,
          networkProfile: 'none',
          reason: 'Show the current workspace diff to the user',
        },
        this.sandbox.defaultNetworkProfile,
      ),
    )
  }

  /** 自动发现验证命令（verification-and-multiagent.md §2）。 */
  async autoDiscoverChecks(): Promise<ValidationCheck[]> {
    const packageJson = await readPackageJson(this.workspaceRoot)
    const checks: DiscoveredCheck[] = discoverChecks(packageJson)
    return checks.map((check) => ({
      id: check.id,
      kind: toKind(check.id),
      command: check.command,
      required: check.id === 'test' || check.id === 'typecheck',
      cwd: this.workspaceRoot,
      // 命令来自仓库里的 `package.json`，属于仓库内容，不能自己授权执行，判定见 `PolicyEngine.evaluateValidation`。
      source: 'discovered' as const,
    }))
  }

  /**
   * 探测文本搜索引擎，走沙箱后端而不是在宿主上 spawn rg：容器里有没有 rg 是容器的事。
   * 探测失败按"回退内置索引"报告，与 `repo.search_text` 的实际行为一致。
   */
  private async probeSearchEngine(): Promise<NonNullable<DoctorReport['search']>> {
    try {
      const result = await this.sandbox.exec({
        executable: 'rg',
        args: ['--version'],
        cwd: this.workspaceRoot,
        timeoutMs: 5_000,
        networkProfile: 'none',
        reason: 'probe ripgrep availability for doctor',
      })
      const version = /^ripgrep\s+(\S+)/u.exec(result.stdout.trim())?.[1]
      return result.exitCode === 0 && version
        ? { engine: 'ripgrep', version }
        : { engine: 'builtin' }
    } catch {
      return { engine: 'builtin' }
    }
  }

  /** 环境自检（CLI 的 `doctor` 子命令）。 */
  async doctor(): Promise<DoctorReport> {
    const packageJson = await readPackageJson(this.workspaceRoot)
    // 诊断要看到真实连接状态，连不上也要给出原因
    await this.loadMcpServers()
    // 后端自述只读现成事实，不在这条路径上启容器；没有自述能力就只给 coverage 文本
    const sandboxFacts = await this.sandbox.describeIsolation?.()
    const search = await this.probeSearchEngine()
    return {
      workspaceRoot: this.workspaceRoot,
      node: process.version,
      platform: process.platform,
      storeKind: this.store.kind,
      ...(this.storeDegradedReason ? { storeDegradedReason: this.storeDegradedReason } : {}),
      sandbox: {
        backend: this.sandbox.id,
        degraded: this.sandboxSelection.degraded,
        coverage: this.sandboxSelection.coverage,
        ...(sandboxFacts ? { facts: sandboxFacts } : {}),
      },
      search,
      tools: this.registry.names(),
      mcpServers: [...this.capabilities.mcpServerStatus],
      discoveredChecks: discoverChecks(packageJson).map((c) => ({ id: c.id, command: c.command })),
      settingsLayers: {
        ...(this.settings.mode ? { mode: this.settings.mode } : {}),
        ...(this.settings.permissionMode ? { permissionMode: this.settings.permissionMode } : {}),
        allowRules: this.settings.permissions.allow.length,
        denyRules: this.settings.permissions.deny.length,
        askRules: this.settings.permissions.ask.length,
      },
      policyVersion: this.policyVersion(),
    }
  }

  async appendEvent<K extends TaskEventType>(
    taskId: string,
    type: K,
    payload: TaskEventPayload<K>,
  ): Promise<void> {
    const events = await this.store.readAllEvents(taskId)
    const seq = events.length + 1
    await this.store.appendEvents(taskId, [
      {
        eventId: `${taskId}:${seq}`,
        taskId,
        seq,
        type,
        timestamp: this.now().toISOString(),
        payload,
        parentCallId: null,
      },
    ])
  }

  async close(options: { closeStore?: boolean } = {}): Promise<void> {
    for (const client of this.capabilities.mcpClients) await client.close()
    this.capabilities.mcpClients.length = 0
    if (options.closeStore !== false) await this.store.close()
  }
}
export interface DoctorReport {
  workspaceRoot: string
  node: string
  platform: NodeJS.Platform
  storeKind: 'memory' | 'sqlite'
  storeDegradedReason?: string
  sandbox: {
    backend: string
    degraded: boolean
    coverage: string[]
    /** 后端的结构化自述；没有自述能力时省略，读取方必须能只靠 coverage 工作。 */
    facts?: SandboxIsolationFacts
  }
  /**
   * 文本搜索引擎的实际状态：`ripgrep` 表示走 ADR 决策 2 的探测式加速，
   * `builtin` 表示回退到内置 walk + Worker（大仓库明显更慢，doctor 要提示换 rg）。
   */
  search?: { engine: 'ripgrep' | 'builtin'; version?: string }
  tools: string[]
  mcpServers: McpServerStatus[]
  discoveredChecks: Array<{ id: string; command: string[] }>
  settingsLayers: {
    mode?: string
    permissionMode?: string
    allowRules: number
    denyRules: number
    askRules: number
  }
  policyVersion: string
}

/**
 * 从用户请求里提到的路径推断"就近规则"的目标目录。不扫全仓库，只有用户点名了
 * `src/cli/index.ts` 才去读 `src/AGENTS.md`，免得无关目录的约定挤占上下文。
 *
 * - 只认带路径分隔符的 token（`src/a.ts`），根目录文件名不算线索，根规则本来就会读。
 * - 路径必须在工作区内，`../` 忽略。
 * - 文件不存在也接受（新建文件），取它的父目录。
 * - 多个路径取公共祖先，跨 `src/` 与 `docs/` 时退回根规则。
 */
async function inferRuleTarget(
  request: string,
  workspaceRoot: string,
): Promise<string | undefined> {
  const root = path.resolve(workspaceRoot)
  const tokenPattern = /(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+/g
  const dirs: string[] = []
  for (const match of request.matchAll(tokenPattern)) {
    const candidate = path.resolve(root, match[0])
    if (!sameWorkspaceOrInside(candidate, root)) continue
    try {
      const stat = await fs.stat(candidate)
      dirs.push(stat.isDirectory() ? candidate : path.dirname(candidate))
    } catch {
      // 新建文件：父目录存在才认为是有效线索
      const parent = path.dirname(candidate)
      try {
        if ((await fs.stat(parent)).isDirectory()) dirs.push(parent)
      } catch {
        // 这条 token 不是真的路径，跳过
      }
    }
  }
  if (dirs.length === 0) return undefined
  const first = dirs[0]
  if (first === undefined) return undefined
  let common = first
  for (const dir of dirs.slice(1)) common = commonAncestor(common, dir)
  return sameWorkspaceOrInside(common, root) ? common : undefined
}

/** `candidate` 是否等于根或位于根内部（大小写按平台语义）。 */
function sameWorkspaceOrInside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function commonAncestor(left: string, right: string): string {
  const a = path.resolve(left).split(path.sep)
  const b = path.resolve(right).split(path.sep)
  const shared: string[] = []
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const segmentA = process.platform === 'win32' ? a[i]?.toLowerCase() : a[i]
    const segmentB = process.platform === 'win32' ? b[i]?.toLowerCase() : b[i]
    if (segmentA !== segmentB) break
    const segment = a[i]
    if (segment === undefined) break
    shared.push(segment)
  }
  const joined = shared.join(path.sep)
  return joined.length > 0 ? joined : path.parse(left).root
}

function toKind(id: string): ValidationCheck['kind'] {
  switch (id) {
    case 'typecheck':
      return 'typecheck'
    case 'lint':
      return 'lint'
    case 'build':
      return 'build'
    default:
      return 'test'
  }
}

function normalize(
  req: CommandRequestInput,
  defaultNetworkProfile: NetworkProfile,
): CommandRequest {
  return {
    executable: req.executable,
    args: req.args ?? [],
    cwd: req.cwd,
    timeoutMs: req.timeoutMs ?? DEFAULT_SETTINGS.limits.commandTimeoutMs,
    // 默认档位由后端能力决定：Docker 能断网则为 `none`，受限子进程断不了则为 `inherit`。
    networkProfile: req.networkProfile ?? defaultNetworkProfile,
    reason: req.reason,
    ...(req.env ? { env: req.env } : {}),
  }
}

async function readPackageJson(cwd: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(path.join(cwd, 'package.json'), 'utf8')
    // `JSON.parse` 返回 `any`，落到 `unknown` 让下游自行判断形状。
    const parsed: unknown = JSON.parse(raw)
    return parsed
  } catch {
    return {}
  }
}

export { os }
/** 计划文件的人类可读渲染；骨架与完整计划共用一套格式，diff 更直观。 */
function renderPlanMarkdown(taskId: string, plan: ExecutionPlan | undefined, now: Date): string {
  const progress = plan ? planProgress(plan) : undefined
  const lines = [
    `# 执行计划 · ${taskId}`,
    '',
    `- 状态：${plan ? (progress?.done === progress?.steps ? '已完成' : '执行中') : '草拟中'}`,
    ...(plan
      ? [`- 修订：v${plan.revision}`, `- 进度：${progress?.done}/${progress?.steps} 完成`]
      : []),
    `- 更新时间：${now.toISOString()}`,
    '',
  ]
  if (!plan) {
    lines.push(
      '## 摘要',
      '',
      '（等待模型提交：`plan.exit_plan_mode`）',
      '',
      '## 步骤',
      '',
      '- [ ] 提交后会在这里列出步骤、依赖、完成标准与风险',
      '',
    )
    return lines.join('\n')
  }
  lines.push('## 摘要', '', plan.summary || '（未填写）', '')
  if (plan.assumptions.length > 0) {
    lines.push('## 假设', '', ...plan.assumptions.map((item) => `- ${item}`), '')
  }
  lines.push('## 步骤', '')
  for (const step of plan.steps) {
    // 计划文件是给人 review 的：勾选框直接反映步骤状态，不用再去翻事件流
    const box = step.status === 'done' ? '[x]' : step.status === 'blocked' ? '[!]' : '[ ]'
    const marker = step.status === 'in_progress' ? '（进行中）' : ''
    lines.push(`- ${box} ${step.id}：${step.objective}${marker}`)
    if (step.dependencies.length > 0) lines.push(`  - 依赖：${step.dependencies.join(', ')}`)
    lines.push(`  - 风险：${step.risk}`)
    if (step.status !== 'pending') lines.push(`  - 状态：${step.status}`)
    if (step.note) lines.push(`  - 备注：${step.note}`)
    if (step.filesLikelyAffected.length > 0)
      lines.push(`  - 可能改动：${step.filesLikelyAffected.join(', ')}`)
    if (step.toolsAllowed.length > 0) lines.push(`  - 工具：${step.toolsAllowed.join(', ')}`)
    for (const criterion of step.doneWhen) lines.push(`  - 完成标准：${criterion}`)
  }
  lines.push('')
  if (plan.validation.length > 0) {
    // 验证项是对象（command / purpose / required），需要显式摊平，不能直接插值。
    lines.push(
      '## 验证',
      '',
      ...plan.validation.map((item) => {
        const optional = item.required ? '' : '（可选）'
        return `- \`${item.command.join(' ')}\`${optional} — ${item.purpose}`
      }),
      '',
    )
  }
  return lines.join('\n')
}
