/**
 * AgentRuntime：把各模块装配成一个可跑的系统（development-guide.md §3 依赖顺序）。
 *
 * 依赖拓扑：
 *   shared → model → tools → policy → runtime → store
 *
 * `runtime` 不直接 import `fs` / `child_process` / 模型厂商 SDK，一律通过接口注入
 * （architecture.md §6 边界约束）。CLI 与 SDK 共用这一个内核（ADR-10），
 * 两前端只是入参与输出适配，避免同一 loop 因入口不同而行为漂移。
 */

import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import type {
  Budget,
  CommandRequest,
  CommandRequestInput,
  CommandResult,
  ExecutionPlan,
  NetworkProfile,
  PermissionMode,
  TaskEvent,
  TaskEventPayload,
  TaskEventType,
  TaskMode,
} from '../shared/contracts'
import { DEFAULT_BUDGET, isTerminalStatus } from '../shared/contracts'
import { AppError } from '../shared/errors'
import { newTaskId } from '../shared/ids'
import { sha256 } from '../shared/hash'
import { DEFAULT_SETTINGS, type Settings } from '../config/settings'
import { PathGuard, loadGitignorePatterns } from '../policy/pathguard'
import { PolicyEngine } from '../policy/engine'
import { createAutoClassifier } from '../policy/classifier'
import { EditEngine } from '../patch/edit'
import { ToolRegistry } from '../tools/registry'
import { ToolExecutor } from '../tools/executor'
import { HookManager, type HookDefinition } from '../tools/hooks'
import {
  createCommandRunTool,
  createTestRunTool,
  type DiscoveredCheck,
} from '../tools/builtin/command'
import { createEditFileTool, createWriteFileTool } from '../tools/builtin/edit'
import {
  createProjectSkillTool,
  discoverSkills,
  resolveSkillRoots,
  skillToolName,
  type ProjectSkill,
} from '../skills/loader'
import { discoverPlugins, mergeBundleMcpServers, type PluginBundle } from '../plugins/discovery'
import { createMcpConnection, createMcpTool, type McpConnection } from '../mcp/client'
import { resolveMcpServers } from '../mcp/presets'
import { createMcpServerStartupRequest, type McpServerStartupRequest } from '../mcp/trust'
import {
  createGitCommitTool,
  createGitStageTool,
  createGitStatusTool,
  createListFilesTool,
  createReadDiffTool,
  createReadFileTool,
  createSearchTextTool,
} from '../tools/builtin/repo'
import {
  createEnterPlanModeTool,
  createExitPlanModeTool,
  createToolSearchTool,
  planProgress,
  type DeferredToolEntry,
  type PlanController,
} from '../tools/builtin/plan'
import { createDefinitionTool, createSymbolsTool } from '../tools/builtin/symbols'
import { createRepoImpactTool } from '../tools/builtin/impact'
import {
  createSubagentTool,
  SUBAGENT_READ_ONLY_TOOLS,
  SUBAGENT_WORKTREE_TOOLS,
  type SubagentResult,
  type SpawnInput,
} from '../tools/builtin/subagent'
import { selectSandbox, type SandboxBackend } from '../sandbox/index'
import type { SandboxSelection } from '../sandbox/index'
import type { SandboxIsolationFacts } from '../sandbox/types'
import { mergeBudget } from './budget'
import { ModelGateway } from '../model/gateway'
import type { ModelMessage, ModelProvider } from '../model/types'
import { createStore } from '../store/sqlite'
import type { Store, TaskState } from '../store/types'
import { Logger, Metrics } from '../observability/logger'
import { bundleRules } from '../context/rules'
import {
  buildDynamicContext,
  buildProjectMemoryReminder,
  buildStaticSystemPrompt,
} from '../context/system-prompt'
import { loadRepoMap } from '../context/repo-map'
import type { ValidationCheck } from '../validation/runner'
import { discoverChecks } from '../tools/builtin/command'
import { runTask, type LoopDeps, type LoopOptions, type LoopOutcome } from './loop/index'
import { createUsage, type OutputStyle, type ToolExecutionContext } from '../shared/contracts'
import { canTransition, isResumable } from './state-machine'
import { updateTaskWithRetry } from './task-write'
import { redactSecrets, stripInvisibleCharacters } from '../shared/sanitize'
import { createWorktree, removeWorktree } from '../worktree/index'
import { SubagentConcurrencyGate } from './subagent-concurrency'

const TASK_LEASE_TTL_MS = 30_000
const TASK_LEASE_HEARTBEAT_MS = 10_000
/** A process may die without changing its last active task status. */
const INTERRUPTED_TASK_STATUSES = new Set([
  'initializing',
  'exploring',
  'planning',
  'executing',
  'validating',
  'repairing',
])

/**
 * 从已持久化的 transcript 恢复曾读取过的文件路径，仅用于动态规则发现。
 *
 * 不恢复 EditEngine 的 read-before-edit 授权：文件可能在任务暂停期间变化，
 * 不能把历史读取记录伪装成对当前磁盘内容的新鲜读取。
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
  /**
   * 工具钩子（观察 / 入参改写 / 安全拦截 / 审计）。
   *
   * 由调用方注入而不是从仓库文件加载：Hook 本质上是可执行代码，
   * 让工作区里的配置文件自动获得执行权，等于把"读代码"变成"跑代码"。
   * 加载外部 Hook 需要单独的信任与审批设计，不在这一层偷偷做。
   */
  hooks?: readonly HookDefinition[]
  /**
   * MCP 启动审批。未注入审批器或审批未通过时，server 不会启动。
   * CLI 负责提供交互审批与持久化信任；SDK 调用方必须显式提供自己的审批策略。
   */
  approveMcpServer?: (request: McpServerStartupRequest) => Promise<boolean>
  /** SQLite 文件路径；不传则用内存 store。 */
  sqliteFile?: string
  hasTty?: boolean
  /**
   * 关闭流式（`--no-stream`）。
   *
   * 只影响"这次运行用不用流式"，不改变 provider 的协议能力声明；
   * 网关会把两者取交集后交给主循环判断。
   */
  streaming?: boolean
  now?: () => Date
}

export interface CreateTaskInput {
  title: string
  userRequest: string
  mode?: TaskMode
  permissionMode?: PermissionMode
  budget?: Partial<Budget>
  acceptanceCriteria?: Array<{ id: string; description: string }>
}

export interface RunOptions {
  signal?: AbortSignal
  /** 交付前要跑的验证命令；不传则自动从 package.json 发现。 */
  validationChecks?: readonly ValidationCheck[]
  compactionEnabled?: boolean
  /**
   * 不加载仓库的 AGENTS.md / CLAUDE.md（`--bare`）。
   * CI 里跑无人值守任务时，仓库自带的规则不该成为影响结果的隐藏变量。
   */
  skipProjectRules?: boolean
  /** 额外工具白名单；子 Agent 用它将能力面收窄到只读工具。 */
  allowedTools?: ReadonlySet<string>
  /** 子 Agent 不启动 MCP：避免侦察任务顺手拉起浏览器/远端 server。 */
  skipMcp?: boolean
  /**
   * 本任务使用的策略引擎（内部参数，非用户配置）。
   *
   * 子 Agent 必须拿 `policy.fork()` 的实例：拒绝配额要按任务算，不能和父任务共用一份
   * （详见 `PolicyEngine.fork` 的注释）。普通任务不传，沿用 runtime 单例。
   */
  policy?: PolicyEngine
}

/** 单个任务独占的运行态；任务结束即销毁，不复用到下一个任务。 */
interface TaskScopedState {
  planModeActive: boolean
  activatedDeferred: Set<string>
  /**
   * 本任务已经提交的计划。
   *
   * 存在 runtime 而不是只存在主循环里：`plan.exit_plan_mode` 的**修订**判定
   * 与计划文件重写都发生在工具执行期，那时主循环的 `s.activePlan` 还没更新。
   */
  activePlan?: ExecutionPlan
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

  /**
   * 模型网关可被会话内换模型替换（`/model`），所以不是 readonly 字段。
   * 对外仍只以只读 getter 暴露，避免调用方拿旧引用继续发请求。
   */
  private gatewayInstance: ModelGateway
  /** 本次运行是否允许流式；换 provider 重建网关时必须沿用同一档位。 */
  private readonly streamingEnabled: boolean

  private readonly sandboxSelection: SandboxSelection
  private readonly sandbox: SandboxBackend
  /**
   * **任务级**运行态：计划模式开关 + 已被 `tool_search` 激活的延迟工具。
   *
   * 曾经这里是两个 runtime 级字段（`planModeActive` 布尔 + 全局
   * `activatedDeferred` 集合）。只要上层把同一个 Runtime 交给两个任务
   * （SDK、调度器、并行 CLI），就会互相污染：任务 A 进了计划模式，
   * 任务 B 也被降成只读；A 激活的延迟工具，B 的上下文里也会多出 schema。
   * 计划模式与延迟加载本来都只对"当前这个任务"有意义，作用域必须是 taskId。
   */
  private readonly taskStates = new Map<string, TaskScopedState>()
  /** 会话级表达偏好；每个新任务装配静态提示词时读取。 */
  private outputStyle: OutputStyle
  /**
   * 技能只扫描 / 注册一次；任何技能根（含 bundle）的变更都需要重启进程才生效。
   * 内容指纹在扫描时算好，用来区分"同名同内容"与"被影子覆盖"。
   */
  private skillsLoaded = false
  private projectSkills: ProjectSkill[] = []
  /** 插件 bundle 的发现结果；undefined 表示还没扫过。 */
  private pluginBundles: PluginBundle[] | undefined
  /** MCP 连接与工具注册只做一次；连接失败的 server 不重试，避免阻塞每一轮。 */
  private mcpLoaded = false
  /** 并发任务共享同一次 MCP 审批与连接初始化，避免后来的任务拿到不完整工具表。 */
  private mcpLoading: Promise<void> | undefined
  private readonly mcpClients: McpConnection[] = []
  private readonly mcpServerStatus: McpServerStatus[] = []
  private readonly approveMcpServer:
    ((request: McpServerStartupRequest) => Promise<boolean>) | undefined
  /**
   * 正在运行的任务集合（单飞锁）。
   *
   * 主循环对同一个 taskId 跑两次会同时请求模型、同时执行工具，
   * 事件序号按"已有事件数 + 1"分配、`(task_id, seq)` 又是唯一约束：
   * 两个循环会撞序号、重复副作用、互相覆盖状态。Runtime 一旦暴露给 SDK，
   * 这是必须明确的并发契约 —— 第一版先拒绝，而不是"看起来能用"。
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
    this.approveMcpServer = options.approveMcpServer
    this.logger = options.logger ?? new Logger({ level: 'warn' })
    this.metrics = options.metrics ?? new Metrics()
    this.now = options.now ?? (() => new Date())

    this.pathGuard = new PathGuard({
      workspaceRoot: this.workspaceRoot,
      // 配置项可能没有值；`?: boolean` 不接受显式 undefined，所以只传"真配了"的键。
      ...(this.settings.respectGitignore !== undefined
        ? { respectGitignore: this.settings.respectGitignore }
        : {}),
    })
    /**
     * 这里**不再**建一个 runtime 级的 EditEngine。
     *
     * 已读表是 read-before-edit 的唯一依据，必须是任务级状态（见 `run()`）。
     * 曾经这里有 `this.editEngine = new EditEngine()`，整个 REPL 共用一张表：
     * 任务 A 读过 `src/a.ts` 之后，任务 B 不读直接改也会通过校验。
     */

    /**
     * auto 档的裁决器：确定性、fail-closed（见 `policy/classifier.ts`）。
     *
     * 只在 `permissionMode: "auto"` 时被调用；之前这里不传 classifier，
     * 于是 auto 档恒回落 ask —— 非交互环境下等于"什么都不能做"，档位名存实亡。
     */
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
    this.registerBuiltinTools()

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
  }

  /* ---------------- 构造 ---------------- */

  static async create(options: RuntimeOptions): Promise<AgentRuntime> {
    const settings = options.settings ?? structuredClone(DEFAULT_SETTINGS)
    // 显式标注形状：`createStore` 在降级时会带回 `degradedReason`，
    // 注入 store 时没有——写成可选属性，两边的分支才不用 `undefined as string`。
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
    /**
     * gitignore 规则必须在这里补进去：`PathGuard` 的构造是同步的，
     * 读 `.gitignore` 是异步的，只能分两步。
     * `respectGitignore` 关掉时不必读盘 —— 读来的规则也不会被用到。
     */
    if (settings.respectGitignore) {
      runtime.pathGuard.setGitignorePatterns(await loadGitignorePatterns(runtime.workspaceRoot))
    }
    /**
     * 启动时清一次过期审批：否则进程重启后，上周那条 `pending` 还会被 `--resume`
     * 当成"还等着批"，用户直到点击才发现它早已失效。
     */
    await runtime.store.expireApprovals(runtime.now())
    return runtime
  }

  private registerBuiltinTools(): void {
    const repoCtx = {
      pathGuard: this.pathGuard,
      excludeDirs: this.settings.excludeDirs,
      priorityDirs: this.settings.search.priorityDirs,
    }

    this.registry.register(createListFilesTool(repoCtx))
    this.registry.register(
      createReadFileTool(repoCtx, {
        maxBytes: this.settings.limits.readMaxBytes,
        maxOutputTokens: this.settings.limits.readMaxOutputTokens,
      }),
    )
    this.registry.register(createSearchTextTool(repoCtx))
    this.registry.register(createSymbolsTool({ workspaceRoot: this.workspaceRoot, ...repoCtx }))
    this.registry.register(createDefinitionTool({ workspaceRoot: this.workspaceRoot, ...repoCtx }))
    this.registry.register(
      createRepoImpactTool({
        workspaceRoot: this.workspaceRoot,
        excludeDirs: this.settings.excludeDirs,
      }),
    )
    this.registry.register(createGitStatusTool(repoCtx))
    this.registry.register(createReadDiffTool(repoCtx))
    this.registry.register(createGitStageTool(repoCtx))
    this.registry.register(createGitCommitTool(repoCtx))

    /**
     * 编辑工具不再持有引擎：它从 `ctx.editEngine` 取**当前任务**的会话。
     * 工具是在 runtime 构造期注册的、任务是在运行期创建的，若在这里绑定一个
     * 引擎实例，就等于把"一个任务一套已读表"变成"一个 runtime 一套"。
     */
    const editDeps = {
      pathGuard: this.pathGuard,
    }
    this.registry.register(createEditFileTool(editDeps))
    this.registry.register(createWriteFileTool(editDeps))

    this.registry.register(
      createCommandRunTool({
        pathGuard: this.pathGuard,
        limits: {
          defaultTimeoutMs: this.settings.limits.commandTimeoutMs,
          maxTimeoutMs: this.settings.limits.commandMaxTimeoutMs,
        },
      }),
    )
    this.registry.register(
      createTestRunTool({
        pathGuard: this.pathGuard,
        readPackageJson: async (cwd) => readPackageJson(cwd),
        // 验证命令的默认时长单独一档（300s），只让配置封顶，不把默认压回 120s
        limits: { maxTimeoutMs: this.settings.limits.commandMaxTimeoutMs },
      }),
    )

    const planController = this.planController()
    this.registry.registerWithLengthCheck(createEnterPlanModeTool(planController), 'builtin')
    this.registry.registerWithLengthCheck(createExitPlanModeTool(planController), 'builtin')
    this.registry.register(
      createSubagentTool({
        spawn: (input, ctx) => this.spawnSubagent(input, ctx),
      }),
    )
    this.registry.register(
      createToolSearchTool({
        listDeferred: () => this.deferredToolEntries(),
        activate: (names, taskId) => {
          const state = this.taskState(taskId)
          for (const name of names) state.activatedDeferred.add(name)
        },
      }),
    )
  }

  /**
   * 取（必要时创建）某个任务的运行态。
   *
   * 只有真正跑起来的任务才会走到这里；`run()` 结束时会删掉对应条目，
   * 所以 Map 的大小与"当前活跃任务数"成正比，不会随历史任务无限增长。
   */
  private taskState(taskId: string): TaskScopedState {
    let state = this.taskStates.get(taskId)
    if (!state) {
      state = { planModeActive: false, activatedDeferred: new Set<string>() }
      this.taskStates.set(taskId, state)
    }
    return state
  }

  private planController(): PlanController {
    const taskState = (taskId: string) => this.taskState(taskId)
    return {
      enter: async (taskId) => {
        taskState(taskId).planModeActive = true
        const planFilePath = await this.writePlanFile(taskId, taskState(taskId).activePlan)
        this.logger.info('plan.entered', {
          taskId,
          workspaceRoot: this.workspaceRoot,
          planFilePath,
        })
        return { active: true as const, planFilePath }
      },
      submit: async (plan, taskId) => {
        const state = taskState(taskId)
        const previous = state.activePlan
        /**
         * 不在计划模式、也没有旧计划时拒绝：这条路径不是"执行中更新"，
         * 而是想跳过读代码直接拿到计划态。工具层的 `validate` 会先拦一次，
         * 这里再兜一次是因为控制器也可能被别的调用方直接驱动。
         */
        if (!state.planModeActive && !previous) {
          throw new AppError(
            'INVALID_INPUT',
            'Not in plan mode and this task has no plan yet. Enter plan mode first.',
          )
        }
        state.planModeActive = false
        const revision = (previous?.revision ?? 0) + 1
        // 修订号与"步骤状态"都由这里归一化，不信模型传上来的 revision
        const normalized: ExecutionPlan = { ...plan, revision }
        state.activePlan = normalized
        const planFilePath = await this.writePlanFile(taskId, normalized)
        const progress = planProgress(normalized)
        this.logger.info('plan.submitted', {
          taskId,
          revision,
          steps: progress.steps,
          done: progress.done,
          blocked: progress.blocked,
          planFilePath,
        })
        return {
          status: revision === 1 ? ('submitted' as const) : ('revised' as const),
          revision,
          steps: progress.steps,
          done: progress.done,
          plan: normalized,
          planFilePath,
        }
      },
      isActive: (taskId) => this.taskStates.get(taskId)?.planModeActive ?? false,
      hasPlan: (taskId) => this.taskStates.get(taskId)?.activePlan !== undefined,
    }
  }

  /**
   * 把计划写到工作区的 `.mod/plans/<taskId>.md`。
   *
   * 为什么放在 `.mod`：它是运行时产物（`.gitignore` 已忽略），不是源码改动；
   * 计划模式"只读"约束的是仓库内容，不允许模型借计划工具去写源码。这里由
   * runtime 落盘，不经过工具，工具的能力声明仍然是 read。
   *
   * 进入时写骨架、提交时覆盖为完整计划：用户不需要模型把计划贴一遍，
   * 任务结束后直接打开这个文件就能 review。
   */
  private async writePlanFile(taskId: string, plan?: ExecutionPlan): Promise<string> {
    const dir = path.join(this.workspaceRoot, '.mod', 'plans')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, `${taskId.replace(/[^A-Za-z0-9_-]/g, '_')}.md`)
    await fs.writeFile(file, renderPlanMarkdown(taskId, plan, this.now()), 'utf8')
    return file
  }

  /**
   * 插件 bundle 只发现一次，技能与 MCP 两条装配路径共用同一份结果。
   *
   * 发现失败不阻塞启动：bundle 是可选扩展，坏掉的 manifest 只该出现在告警里，
   * 不该让一个能正常工作的仓库起不来。
   */
  private async loadPluginBundles(): Promise<PluginBundle[]> {
    if (this.pluginBundles) return this.pluginBundles
    try {
      const discovery = await discoverPlugins({ workspaceRoot: this.workspaceRoot })
      for (const warning of discovery.warnings) this.logger.warn('plugins.warning', { warning })
      this.pluginBundles = discovery.bundles
      if (discovery.bundles.length > 0) {
        this.logger.info('plugins.loaded', {
          count: discovery.bundles.length,
          names: discovery.bundles.map((bundle) => bundle.name),
        })
      }
    } catch (err) {
      this.logger.warn('plugins.discovery_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      this.pluginBundles = []
    }
    return this.pluginBundles
  }

  private async loadProjectSkills(): Promise<void> {
    if (this.skillsLoaded) return
    this.skillsLoaded = true
    try {
      /**
       * 技能来自多个根，按优先级去重：project > user > MOD_AGENT_SKILLS_DIR > plugin。
       * `.mod/` 不入库是有意为之，所以"共享技能"只能靠根目录，不能靠 `git add`。
       */
      const plugins = await this.loadPluginBundles()
      const roots = resolveSkillRoots({
        workspaceRoot: this.workspaceRoot,
        pluginRoots: plugins.flatMap((bundle) =>
          bundle.skillRoots.map((dir) => ({ name: bundle.name, path: dir })),
        ),
      })
      const discovery = await discoverSkills(roots)
      for (const shadow of discovery.shadowed) {
        // 内容一致 = 同一份技能被复制到多处，静默即可；内容不同必须留痕
        if (shadow.sameContent) continue
        this.logger.warn('skills.shadowed', {
          name: shadow.name,
          winner: shadow.winner,
          shadowed: shadow.shadowed,
        })
      }
      this.projectSkills = discovery.skills
    } catch (err) {
      this.logger.warn('skills.discovery_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      this.projectSkills = []
      return
    }
    for (const skill of this.projectSkills) {
      const name = skillToolName(skill)
      if (this.registry.get(name)) {
        this.logger.warn('skills.duplicate_tool_name', { name })
        continue
      }
      try {
        this.registry.registerWithLengthCheck(createProjectSkillTool(skill), 'skill')
      } catch (err) {
        // 技能名过长等问题只丢掉这一个技能，不能让启动失败
        this.logger.warn('skills.register_failed', {
          name,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (this.projectSkills.length > 0) {
      this.logger.info('skills.loaded', { count: this.projectSkills.length })
    }
  }

  private async loadMcpServers(): Promise<void> {
    if (this.mcpLoaded) return
    if (this.mcpLoading) return this.mcpLoading

    const loading = this.loadMcpServersOnce()
    this.mcpLoading = loading
    try {
      await loading
      this.mcpLoaded = true
    } finally {
      if (this.mcpLoading === loading) this.mcpLoading = undefined
    }
  }

  private async loadMcpServersOnce(): Promise<void> {
    const resolved = resolveMcpServers(
      this.settings.mcpServers ?? {},
      this.settings.mcpPresets ?? [],
    )
    for (const warning of resolved.warnings) {
      this.logger.warn('mcp.preset_skipped', { reason: warning })
    }
    /**
     * bundle 里的 server 只能**补空**：settings 显式声明的同名 server 永远优先。
     * 反向合并等于让安装进来的第三方配置替换用户手写的 command，那是提权路径。
     */
    const merged = mergeBundleMcpServers(await this.loadPluginBundles(), resolved.servers)
    for (const conflict of merged.conflicts) {
      this.logger.warn('mcp.bundle_conflict', { reason: conflict })
    }
    const servers = merged.servers
    for (const [serverName, config] of Object.entries(servers)) {
      const request = createMcpServerStartupRequest(serverName, config)
      let approved: boolean
      try {
        approved = (await this.approveMcpServer?.(request)) === true
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        this.mcpServerStatus.push({
          name: serverName,
          connected: false,
          error: `MCP startup approval failed: ${reason}`,
        })
        this.logger.warn('mcp.startup_approval_failed', { server: serverName, error: reason })
        continue
      }
      if (!approved) {
        const reason = this.approveMcpServer
          ? 'MCP server startup was not approved'
          : 'No MCP startup approval handler was provided; server was not started'
        this.mcpServerStatus.push({ name: serverName, connected: false, error: reason })
        this.logger.warn('mcp.startup_denied', { server: serverName, transport: request.transport })
        continue
      }

      // Approval happens before creating the client: denied stdio servers are never spawned,
      // and denied HTTP servers never receive a request.
      const client = createMcpConnection(serverName, config, this.workspaceRoot)
      try {
        const definitions = await client.connect()
        this.mcpClients.push(client)
        const registered: string[] = []
        // 一个 server 声明的工具数不设上限会把工具表和系统提示词一起撑爆
        const limit = 100
        if (definitions.length > limit) {
          this.logger.warn('mcp.too_many_tools', {
            server: serverName,
            declared: definitions.length,
            limit,
          })
        }
        for (const definition of definitions.slice(0, limit)) {
          const tool = createMcpTool({ serverName, definition, client })
          if (this.registry.get(tool.name)) {
            this.logger.warn('mcp.duplicate_tool_name', { server: serverName, tool: tool.name })
            continue
          }
          try {
            this.registry.registerWithLengthCheck(tool, 'mcp')
            registered.push(tool.name)
          } catch (err) {
            // 超长工具名不能进工具表；显式记录，doctor 里能看到，而不是静默消失
            this.logger.error('mcp.tool_registration_failed', {
              server: serverName,
              tool: tool.name,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
        this.mcpServerStatus.push({
          name: serverName,
          connected: true,
          tools: registered,
        })
        this.logger.info('mcp.connected', { server: serverName, tools: registered.length })
      } catch (err) {
        await client.close()
        const reason = err instanceof Error ? err.message : String(err)
        this.mcpServerStatus.push({ name: serverName, connected: false, error: reason })
        this.logger.warn('mcp.connection_failed', {
          server: serverName,
          error: reason,
          stderr: client.lastStderr,
        })
      }
    }
  }

  private deferredToolEntries(): DeferredToolEntry[] {
    return this.registry
      .entries()
      .filter((entry) => entry.tool.deferred)
      .map((entry) => ({
        name: entry.name,
        description: entry.tool.description,
        keywords: entry.name.split(/[._]/),
      }))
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
   *
   * CLI 在开会话时已经拦过一次、并给出完整设置指引；这里兜住不走 CLI 预检的入口
   * （SDK 的 `query()`、直接调用 `resume`），否则同一个错误会以"认证失败"的样子
   * 出现在最难排查的位置。回放 provider 不读模型字段，不能一起拦。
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
   *
   * **必须连 provider 一起换、并重建网关**：网关持有 provider 实例（地址、凭证、
   * 计价器）。只改 `settings.model` 会让下一轮请求继续打到旧端点，却报"模型不存在"，
   * 排查方向会被彻底带偏。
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

  /* ---------------- 任务生命周期 ---------------- */

  async createTask(input: CreateTaskInput): Promise<string> {
    this.assertModelConfigured()
    const sanitized = stripInvisibleCharacters(input.userRequest)
    const taskId = newTaskId()
    await this.store.createTask({
      id: taskId,
      title: input.title,
      userRequest: sanitized.text,
      mode: input.mode ?? this.settings.mode ?? 'plan',
      status: 'queued',
      workspaceRoot: this.workspaceRoot,
      // 三层来源，后者覆盖前者：schema 默认值 → 配置文件 budget → 调用方显式预算。
      // 之前只合并了后两者，`settings.budget`（配置文件里写的 maxRounds / maxCostUsd）
      // 从来没被读过，等于一份沉默的配置。
      budget: mergeBudget(DEFAULT_BUDGET, this.settings.budget, input.budget),
      usage: createUsage(this.now().getTime()),
    })
    this.logger.info('task.created', { taskId, mode: input.mode })
    return taskId
  }

  /**
   * 只读侦察子 Agent。
   *
   * 复用同一条 `run()`，不另起循环：子任务有自己的 taskId、消息、检查点与预算，
   * 但和父任务共享 store、workspace、模型网关。父循环在工具调用里等待它，
   * 所以同一时刻只会有一个活跃的父/子循环，不会产生两套事件序号。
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
        /**
         * 子 Agent 用独立配额：只读侦察被拒的探查不能消耗父任务的 20 次额度。
         * 会话级放行仍然继承（同一会话里用户批准过的参数不必再问一遍）。
         */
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

  /**
   * 运行任务。返回 async generator —— 消费端不消费就不会继续跑（背压）。
   *
   * 这一层只负责两件事：**单飞锁**与**任务级状态的生命周期**。
   * 真正的循环逻辑在 `runInternal`；把锁放在生成器体里（而不是 `run()` 调用时），
   * 保证"创建了生成器但从未消费"不会占用锁，也不会残留计划模式状态。
   */
  async *run(
    taskId: string,
    options: RunOptions = {},
  ): AsyncGenerator<TaskEvent, LoopOutcome, void> {
    const existing = await this.store.getTask(taskId)
    if (!existing) throw new AppError('INVALID_INPUT', `Task not found: ${taskId}`)
    if (this.runningTasks.has(taskId)) {
      throw new AppError(
        'INVALID_INPUT',
        `Task ${taskId} is already running in this runtime. ` +
          'Two concurrent loops on the same task would duplicate tool side effects and collide on event seq. ' +
          'Wait for the current run to finish (or cancel it) before starting another.',
        { details: { taskId } },
      )
    }

    this.runningTasks.add(taskId)
    let leaseAcquired = false
    let heartbeatTimer: NodeJS.Timeout | undefined
    let heartbeatInFlight: Promise<void> | undefined
    let leaseController: AbortController | undefined

    try {
      leaseAcquired = await this.store.acquireTaskLease(
        taskId,
        this.leaseOwnerId,
        TASK_LEASE_TTL_MS,
        this.now(),
      )
      if (!leaseAcquired) {
        throw new AppError(
          'INVALID_INPUT',
          `Task ${taskId} is already leased by another Runtime. Wait for its lease to expire or finish before retrying.`,
          { details: { taskId } },
        )
      }

      leaseController = new AbortController()
      const signal = options.signal
        ? AbortSignal.any([options.signal, leaseController.signal])
        : leaseController.signal

      heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight) return
        heartbeatInFlight = this.store
          .renewTaskLease(taskId, this.leaseOwnerId, TASK_LEASE_TTL_MS, this.now())
          .then((renewed) => {
            if (renewed) return
            const error = new AppError(
              'INVALID_INPUT',
              `Runtime lost the execution lease for task ${taskId}; stopping this run to avoid duplicate side effects.`,
              { details: { taskId } },
            )
            this.logger.warn('runtime.task_lease_lost', { taskId, ownerId: this.leaseOwnerId })
            leaseController?.abort(error)
          })
          .catch((cause: unknown) => {
            const error = new AppError(
              'INTERNAL_ERROR',
              `Could not renew the execution lease for task ${taskId}; stopping this run.`,
              { cause, details: { taskId } },
            )
            this.logger.error('runtime.task_lease_renew_failed', {
              taskId,
              ownerId: this.leaseOwnerId,
              error: cause instanceof Error ? cause.message : String(cause),
            })
            leaseController?.abort(error)
          })
          .finally(() => {
            heartbeatInFlight = undefined
          })
      }, TASK_LEASE_HEARTBEAT_MS)
      heartbeatTimer.unref?.()

      const scoped = this.taskState(taskId)
      return yield* this.runInternal(taskId, existing, { ...options, signal }, scoped)
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      await heartbeatInFlight
      if (leaseAcquired) {
        try {
          await this.store.releaseTaskLease(taskId, this.leaseOwnerId)
        } catch (error) {
          this.logger.warn('runtime.task_lease_release_failed', {
            taskId,
            ownerId: this.leaseOwnerId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      /**
       * 任务收尾即销毁任务级状态。
       *
       * 计划模式是"这个任务此刻只读"的表达，不是会话设置：任务以取消、失败、
       * 预算耗尽等任何方式结束时，都必须把开关收回去。否则一个没来得及调用
       * `exit_plan_mode` 的任务会让**下一个**任务也变成只读 —— 而且是静默的。
       */
      this.runningTasks.delete(taskId)
      this.taskStates.delete(taskId)
    }
  }

  private async *runInternal(
    taskId: string,
    state: TaskState,
    options: RunOptions,
    scoped: TaskScopedState,
  ): AsyncGenerator<TaskEvent, LoopOutcome, void> {
    // 规则只注入一次：审批后 `--resume` 会再次调用 run()，
    // 若每次都拼一份规则提醒，上下文里会攒出 N 份同样的 AGENTS.md。
    //
    // 注意：这里**不能**先把规则写进 store 再交给循环 —— 循环用
    // `state.messages.length === 0` 判断"是否全新任务"，一旦 store 里先有了
    // 规则消息，它就再也不会 seed 用户请求，模型只看到规则、不知道要做什么。
    // 所以规则作为参数传下去，由循环在种子消息里一起写入。
    const existingMessages = await this.store.getMessages(taskId)
    const isFirstRun = existingMessages.length === 0
    const resumedReadPaths = await collectPreviouslyReadPaths(existingMessages, this.workspaceRoot)
    const wantRules = isFirstRun && options.skipProjectRules !== true
    const ruleTarget = wantRules
      ? await inferRuleTarget(state.userRequest, this.workspaceRoot)
      : undefined
    const rules = wantRules
      ? await bundleRules(this.workspaceRoot, ruleTarget)
      : { combined: '', files: [], memory: undefined }
    if (wantRules) await this.loadProjectSkills()
    if (options.skipMcp !== true) await this.loadMcpServers()
    const assembled = this.registry.assemble({
      taskMode: state.mode,
      permissionMode: this.settings.permissionMode ?? 'default',
      activatedDeferred: scoped.activatedDeferred,
      ...(options.allowedTools ? { allowTools: options.allowedTools } : {}),
    })

    const systemPrompt = buildStaticSystemPrompt({
      outputStyle: this.outputStyle,
      toolNames: assembled.specs.map((spec) => spec.name),
      deferredToolNames: assembled.deferredNames,
      toolPrompts: assembled.executable
        .map((name) => this.registry.get(name)?.prompt?.())
        .filter((p): p is string => typeof p === 'string' && p.length > 0),
      ...(this.projectSkills.length > 0
        ? {
            skillIndex: this.projectSkills.map((skill) => `${skill.name}: ${skill.description}`),
          }
        : {}),
    })

    const validationChecks = options.validationChecks ?? (await this.autoDiscoverChecks())

    /**
     * 仓库地图：**每个任务构建一次**，任务内保持不变。
     *
     * 每轮重算会让动态块不断变化、前缀缓存全部失效；而地图的用途本就是
     * "开局知道有哪些入口"，中途新增的文件让模型用 `repo.read_file` 去看。
     * `loadRepoMap` 内部吞掉扫描失败（地图是增强项，不是运行前提）。
     */
    const repoMap = await loadRepoMap(this.workspaceRoot, {
      excludeDirs: this.settings.excludeDirs,
      logger: this.logger,
    })

    /**
     * **每个任务一套编辑会话。**
     *
     * 已读表、mtime 记录都挂在这里，任务结束即弃。同一 Runtime 连续跑多个任务时，
     * 后一个任务不会继承前一个任务的"已读"状态 —— read-before-edit 才是真的
     * 按任务生效，而不是按进程生效。
     */
    const editEngine = new EditEngine()

    /**
     * 交付报告里的隔离声明取一次真事实。
     *
     * `describeIsolation()` 不跑容器（五项都由构造参数决定），所以这里不额外
     * 付探测成本；取不到（后端没实现）就不传，报告里会写"未报告"而不是假装有隔离。
     */
    const sandboxFacts = await this.sandbox.describeIsolation?.()

    const deps: LoopDeps = {
      store: this.store,
      registry: this.registry,
      executor: this.executor,
      gateway: this.gateway,
      policy: options.policy ?? this.policy,
      pathGuard: this.pathGuard,
      editEngine,
      settings: this.settings,
      logger: this.logger,
      metrics: this.metrics,
      ...(sandboxFacts ? { sandboxFacts } : {}),
      runCommand: (req, runOptions) =>
        this.sandbox.exec(
          /**
           * 这里**不**替所有命令补默认网络档位：默认值由各后端按自己的能力补齐
           * （受限子进程 → `inherit`，Docker → `none`）。分层沙箱要靠"未指定"这个
           * 信息把只读 git 检查留在宿主；提前填成 `none` 会把它们全部送进容器。
           */
          req,
          options.signal,
          /**
           * 增量输出在离开内核前就脱敏。
           *
           * 这条路径直接通往用户终端（`tool.progress`），不经过"工具结果回灌模型"
           * 那一步的脱敏处理。若把 `npm run deploy` 打出来的 token 原样转发，
           * 它就会同时出现在终端和事件表里 —— 两份都是不该留的副本。
           */
          {
            ...(runOptions?.onOutput
              ? {
                  onOutput: (chunk) =>
                    runOptions.onOutput?.({
                      stream: chunk.stream,
                      text: redactSecrets(chunk.text).text,
                    }),
                }
              : {}),
          },
        ),
      isPlanModeActive: () => scoped.planModeActive,
      activatedDeferred: () => scoped.activatedDeferred,
    }

    // 记录开局已注入的规则版本。后续读取到更深目录的文件时，动态补充新增或变化的规则。
    const knownRuleHashes = new Map(rules.files.map((file) => [file.path, file.sha256]))

    const loopOptions: LoopOptions = {
      taskId,
      mode: state.mode,
      permissionMode: this.settings.permissionMode ?? 'default',
      systemPrompt,
      dynamicContext: (round, plan) =>
        buildDynamicContext({
          cwd: this.workspaceRoot,
          workspaceRoot: this.workspaceRoot,
          platform: process.platform,
          mode: state.mode,
          // `round` 是**累计**轮次（主循环从 `state.usage.rounds` 接着数），
          // 所以这里不能再加一遍 `state.usage.rounds`：那会把剩余轮次算少一半，
          // 恢复续跑时表现为"模型突然觉得只剩几轮了"，开始草率收尾。
          roundsLeft: Math.max(0, state.budget.maxRounds - round),
          changedFiles: editEngine.trackedFiles,
          // 计划提交后每轮都带上待办步骤，计划才真正驱动执行：模型不用回头翻
          // 历史里的那次工具调用，就能看到还剩哪几步。已完成的步骤不再列出，
          // 阻塞/进行中的带状态标记 —— "卡在哪"是这一步最需要的信息。
          ...(plan && plan.steps.length > 0
            ? {
                pendingSteps: plan.steps
                  .filter((step) => step.status !== 'done')
                  .map((step) =>
                    step.status === 'pending'
                      ? `${step.id}: ${step.objective}`
                      : `${step.id} (${step.status}): ${step.objective}`,
                  ),
              }
            : {}),
          now: this.now().toISOString(),
        }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(validationChecks.length > 0 ? { validationChecks } : {}),
      ...(rules.combined.length > 0 ? { projectRules: rules.combined } : {}),
      ...(rules.memory ? { projectMemory: buildProjectMemoryReminder(rules.memory) } : {}),
      dynamicProjectRules: async () => {
        const targetDirs = new Set(
          [...resumedReadPaths, ...editEngine.trackedFiles].map((file) =>
            path.dirname(path.resolve(file)),
          ),
        )
        if (targetDirs.size === 0) return ''
        const current = new Map<string, (typeof rules.files)[number]>()
        let refreshComplete = true
        for (const targetDir of targetDirs) {
          try {
            const bundle = await bundleRules(this.workspaceRoot, targetDir)
            for (const file of bundle.files) current.set(file.path, file)
          } catch (error) {
            refreshComplete = false
            this.logger.warn('rules.refresh_failed', {
              targetDir,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }

        const updates: string[] = []
        for (const [filePath, file] of current) {
          if (knownRuleHashes.get(filePath) === file.sha256) continue
          updates.push(
            `<project-rules-update source="${file.path}">\n${file.content.trim()}\n</project-rules-update>`,
          )
          knownRuleHashes.set(filePath, file.sha256)
        }
        if (refreshComplete) {
          for (const filePath of [...knownRuleHashes.keys()]) {
            if (current.has(filePath)) continue
            updates.push(`<!-- project rule no longer applies or is unavailable: ${filePath} -->`)
            knownRuleHashes.delete(filePath)
          }
        }
        return updates.join('\n\n')
      },
      ...(options.compactionEnabled !== undefined
        ? { compactionEnabled: options.compactionEnabled }
        : {}),
      ...(repoMap?.text ? { repoMap: repoMap.text } : {}),
    }

    // `return yield*`：把内层生成器的返回值透传为本生成器的返回值，
    // 这样消费端 `await gen.next()` 拿到的 done.value 就是 LoopOutcome。
    return yield* runTask(deps, loopOptions)
  }

  /**
   * 暂停：不再开始新的工具调用，保存现场后退出。
   *
   * 三条纪律与 `cancel()` 相同：走状态机（不是硬写）、幂等、冲突重试。
   * 之前这里既没校验迁移合法性（`completed → paused` 会写进去，破坏状态机），
   * 也没重试（与循环收尾竞争时把 `VersionConflictError` 抛给调用方）。
   */
  async pause(taskId: string): Promise<void> {
    const result = await updateTaskWithRetry(
      this.store,
      taskId,
      { status: 'paused' },
      {
        stopIf: (state) =>
          state.status === 'paused' || !canTransition(state.status, 'paused').allowed,
      },
    )
    if (!result.applied) {
      await this.appendEvent(taskId, 'task.warning', {
        reason: 'pause_ignored',
        status: result.state.status,
        detail: result.reason,
      })
      return
    }
    await this.appendEvent(taskId, 'task.status_changed', {
      from: result.previous?.status ?? result.state.status,
      to: 'paused',
    })
  }

  /**
   * 取消：记录"取消请求"并把状态推进到 `cancelling`，由主循环收口为 `cancelled`。
   *
   * 为什么不直接写 `cancelled`：`executing → cancelled` **不在状态机迁移表里**
   * （必须经 `cancelling`）。直接写会让库停在 executing、而调用方以为已取消；
   * 之后 `--continue` 还会把它当成可恢复任务再跑一遍。
   *
   * 取消是**幂等**的：任务已在 `cancelling` 或已到终态时不再改状态，只留一条告警，
   * 不抛错 —— 用户连点两次取消不该收到一个异常。
   */
  async cancel(taskId: string, reason = 'cancelled by user'): Promise<void> {
    const result = await updateTaskWithRetry(
      this.store,
      taskId,
      { status: 'cancelling', cancelRequestedAt: this.now().toISOString() },
      {
        stopIf: (state) =>
          isTerminalStatus(state.status) ||
          state.status === 'cancelling' ||
          !canTransition(state.status, 'cancelling').allowed,
      },
    )
    if (!result.applied) {
      await this.appendEvent(taskId, 'task.warning', {
        reason: 'cancel_ignored',
        status: result.state.status,
        detail: result.reason,
      })
      return
    }
    await this.appendEvent(taskId, 'task.cancelled', { reason, phase: 'requested' })
  }

  /** 恢复：先检查未闭合的工具调用，再决定重跑 / 查证 / 标记未知。 */
  async resume(
    taskId: string,
  ): Promise<{ resumed: boolean; openCalls: number; unknownOutcomes: string[] }> {
    this.assertModelConfigured()
    const initial = await this.store.getTask(taskId)
    if (!initial) throw new AppError('INVALID_INPUT', `Task not found: ${taskId}`)
    if (!sameWorkspace(initial.workspaceRoot, this.workspaceRoot)) {
      throw new AppError(
        'INVALID_INPUT',
        `Task ${taskId} belongs to workspace ${initial.workspaceRoot}, not ${this.workspaceRoot}. ` +
          `Resume it from that directory (for example \`mod -C "${initial.workspaceRoot}" --resume ${taskId}\`).`,
      )
    }

    /**
     * A stale status is not proof that the previous process is gone. Acquire the
     * same lease used by run() before mutating anything; this prevents a second
     * runtime from re-queueing a task whose original executor is still alive.
     *
     * Keep the lease after a successful resume. run() uses this runtime's owner
     * id, so it can adopt the lease without opening a race between resume and run.
     */
    const acquired = await this.store.acquireTaskLease(
      taskId,
      this.leaseOwnerId,
      TASK_LEASE_TTL_MS,
      this.now(),
    )
    if (!acquired) {
      throw new AppError(
        'INVALID_INPUT',
        `Task ${taskId} is still leased by another Runtime. Wait for it to finish or its lease to expire before resuming.`,
        { details: { taskId, reason: 'active_task_lease' } },
      )
    }

    let keepLease = false
    try {
      const state = await this.store.getTask(taskId)
      if (!state) throw new AppError('INVALID_INPUT', `Task not found: ${taskId}`)

      /**
       * A killed process leaves the task in an active state. The lease above
       * proves no live Runtime owns it, so these states can now safely re-enter
       * the queue. Terminal states remain non-resumable.
       */
      const interrupted = INTERRUPTED_TASK_STATUSES.has(state.status)
      if (state.status === 'cancelling') {
        await updateTaskWithRetry(
          this.store,
          taskId,
          { status: 'cancelled' },
          { stopIf: (current) => isTerminalStatus(current.status) },
        )
        await this.appendEvent(taskId, 'task.status_changed', {
          from: 'cancelling',
          to: 'cancelled',
          reason: 'closed_dangling_cancelling',
        })
        throw new AppError(
          'INVALID_INPUT',
          `Task ${taskId} had a pending cancel request; it is now closed as cancelled`,
        )
      }
      if (!isResumable(state.status) && !interrupted) {
        throw new AppError(
          'INVALID_INPUT',
          `Task ${taskId} is in status "${state.status}" and cannot be resumed`,
        )
      }

      await this.store.expireApprovals(this.now())
      const openCalls = await this.store.openToolCalls(taskId)
      const unknownOutcomes: string[] = []
      for (const call of openCalls) {
        if (call.idempotency === 'safe') {
          // Read-only tools may be replayed safely after the process restart.
          continue
        }
        // Never replay an external side effect whose outcome cannot be established.
        await this.store.finishToolCall(call.id, {
          status: 'outcome_unknown',
          finishedAt: this.now().toISOString(),
          errorCode: 'PROCESS_INTERRUPTED',
        })
        unknownOutcomes.push(call.id)
      }

      const requeued = await updateTaskWithRetry(
        this.store,
        taskId,
        { status: 'queued' },
        {
          stopIf: (current) =>
            isTerminalStatus(current.status) ||
            current.status === 'cancelling' ||
            (!isResumable(current.status) && !INTERRUPTED_TASK_STATUSES.has(current.status)),
        },
      )
      await this.appendEvent(taskId, 'task.status_changed', {
        from: state.status,
        to: 'queued',
        reason: interrupted ? 'recovered_after_process_exit' : 'resume_requested',
        openCalls: openCalls.length,
        unknownOutcomes,
      })
      keepLease = requeued.applied
      return { resumed: requeued.applied, openCalls: openCalls.length, unknownOutcomes }
    } finally {
      if (!keepLease) {
        await this.store.releaseTaskLease(taskId, this.leaseOwnerId).catch(() => false)
      }
    }
  }

  /**
   * 审批决策。
   *
   * 审批**只生效一次**且与 `parameterHash` 绑定：批准 `npm test` 不等于批准
   * `npm install lodash`。参数变了必须重新问。
   *
   * 过期判定放在**决策这一刻**做，而不是只依赖后台清理：`expireApprovals()`
   * 之前没有任何调用方，30 分钟的 TTL 等于一句注释。用户半夜批了、用户第二天
   * 才回来点允许，这个动作已经不该再被执行了。
   *
   * @returns `expired` 表示审批已过期、什么都没生效；调用方应停在审批点让用户重发。
   */
  async decideApproval(
    approvalId: string,
    decision: 'allowed' | 'denied',
    by: string,
    options?: { parameterHash?: string; reason?: string },
  ): Promise<'allowed' | 'denied' | 'expired'> {
    await this.store.expireApprovals(this.now())
    const approval = await this.store.getApproval(approvalId)
    if (!approval) throw new AppError('INVALID_INPUT', `Approval not found: ${approvalId}`)
    if (approval.status === 'expired') {
      await this.appendEvent(approval.taskId, 'approval.expired', {
        approvalId,
        tool: approval.toolName,
        expiresAt: approval.expiresAt,
      })
      return 'expired'
    }
    if (options?.parameterHash && options.parameterHash !== approval.parameterHash) {
      throw new AppError(
        'APPROVAL_DENIED',
        'Parameter hash mismatch: the action changed since it was requested. Re-approval is required.',
      )
    }
    const record = await this.store.decideApproval(approvalId, decision, by, options?.reason)
    if (decision === 'allowed') {
      // 会话级放行：只在本会话有效、不写回配置，且按 parameterHash 记账
      this.policy.grantSessionAllowHash(approval.toolName, approval.parameterHash)
    }
    await this.appendEvent(approval.taskId, 'approval.decided', {
      approvalId,
      tool: approval.toolName,
      decision,
      by,
      parameterHash: approval.parameterHash,
    })
    void record
    return decision
  }

  /**
   * 校验一次带参数的动作是否已被批准（审批绑定参数的具体落点）。
   *
   * 只查「会话级放行表」：批准动作在 `decideApproval` 里已经写入该表，
   * 而 store 层保证审批**只生效一次**（重复 decide 直接报错），
   * 所以这里不需要再去查审批记录 —— 查到 `pending` 恰恰说明还没批。
   * 判定按 `parameterHash` 而非参数对象，换键序不能绕过（shared/hash.ts）。
   */
  async isApproved(toolName: string, args: Record<string, unknown>): Promise<boolean> {
    return this.policy.hasSessionAllow(toolName, args)
  }

  /**
   * 只读取回工作区 diff（`/diff`、交付报告用）。
   *
   * 走的是**同一个沙箱通道**，不另外开一条 exec 路径 —— 否则"给 CLI 看一眼 diff"
   * 就会变成绕过策略与审计的第二条命令通道，这是最容易在后期被滥用的口子。
   */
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
      /**
       * 来源必须标出来。这些命令来自仓库里的 `package.json`，属于**仓库内容**，
       * 不能自己授权自己去执行 —— 判定见 `PolicyEngine.evaluateValidation`。
       */
      source: 'discovered' as const,
    }))
  }

  /**
   * 探测文本搜索引擎，**走沙箱后端**而不是在宿主上直接 `spawn('rg')`。
   *
   * 为什么必须走后端：容器档里 `rg` 装没装是容器的事，宿主有没有 rg 说明不了任何问题。
   * 探测失败一律按"回退内置索引"报告 —— 这是 `repo.search_text` 的真实行为，不是猜测。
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
    // 诊断要看到真实连接状态：连不上也要给出原因，而不是"配置里写了就算有"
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
      mcpServers: [...this.mcpServerStatus],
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
    for (const client of this.mcpClients) await client.close()
    this.mcpClients.length = 0
    if (options.closeStore !== false) await this.store.close()
  }
}

export interface McpServerStatus {
  name: string
  connected: boolean
  /** 已注册的工具名；连接失败时为空。 */
  tools?: string[]
  error?: string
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
 * 两个工作区根是否指向同一处。
 *
 * Windows 的盘符与路径大小写不敏感，而 `TaskState.workspaceRoot` 可能来自
 * 上一个会话的 `path.resolve` 结果；直接字符串比较会把同一个目录判成两处，
 * 把本来能续跑的任务挡掉。
 */
function sameWorkspace(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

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
    // 这里曾经直接插值 `item`，写进计划文件的是 `[object Object]`：
    // 验证项是对象（command / purpose / required），必须显式摊平。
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

/**
 * 从用户请求里提到的路径推断"就近规则"的目标目录。
 *
 * 为什么不做全仓库扫描：把所有子目录的 AGENTS.md 一次性塞进上下文，
 * 等于用无关部门的约定污染当前任务，还会挤掉真正的任务信息。用户明确
 * 点名了 `src/cli/index.ts`，才有理由去读 `src/AGENTS.md`。
 *
 * 规则：
 * - 只认带路径分隔符的 token（`src/a.ts`、`docs/guide.md`），避免把
 *   `README.md` 这类根目录文件名当成子目录线索（反正根规则一定会读）；
 * - 路径必须落在工作区内，`../` 一律忽略，不因为一句请求就把目标目录
 *   推到仓库外面；
 * - 文件不存在也接受（新建文件的场景），此时用它的父目录；
 * - 多个路径取**公共祖先**：改 `src/a.ts` 与 `src/b.ts` 时读 `src/AGENTS.md`，
 *   跨 `src/` 与 `docs/` 时退回根规则，不拼一份互相矛盾的混合规则。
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
    /**
     * 默认档位来自**后端能力**，不是写死的常量：
     * Docker 后端能真的断网 → 默认 `none`；受限子进程断不了 → 默认 `inherit`。
     */
    networkProfile: req.networkProfile ?? defaultNetworkProfile,
    reason: req.reason,
    ...(req.env ? { env: req.env } : {}),
  }
}

async function readPackageJson(cwd: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(path.join(cwd, 'package.json'), 'utf8')
    // `JSON.parse` 返回 `any`；这里直接落到 `unknown`，让下游必须自己判断形状。
    const parsed: unknown = JSON.parse(raw)
    return parsed
  } catch {
    return {}
  }
}

export { os }
