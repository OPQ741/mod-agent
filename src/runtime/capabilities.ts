/**
 * 能力装配：内置工具、计划工具、技能、插件 bundle 与 MCP server。
 *
 * 从 `AgentRuntime` 抽出（docs/development/architecture-layers.md §2.2）：runtime 推进任务，
 * 这一层装配能力面。依赖单向：装配会回调 runtime 的任务级状态与子代理派生，
 * runtime 不依赖装配的内部实现。
 *
 * `tools/` 只定义单个工具的契约与执行；哪些工具进表、注册顺序、外部扩展
 * （技能 / 插件 / MCP）如何合并由这里决定，属于编排。
 */

import { AppError } from '../shared/errors'
import type { ExecutionPlan, ToolExecutionContext } from '../shared/contracts'
import type { EditEngine } from '../patch/edit'
import type { Settings } from '../config/settings'
import type { PathGuard } from '../policy/pathguard'
import type { ToolRegistry } from '../tools/registry'
import type { Logger } from '../observability/logger'
import { createCommandRunTool, createTestRunTool } from '../tools/builtin/command'
import { createRepoDependenciesTool } from '../tools/builtin/dependencies'
import { createEditFileTool, createWriteFileTool } from '../tools/builtin/edit'
import { createApplyPatchTool } from '../tools/builtin/patch'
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
import { createSubagentTool, type SpawnInput, type SubagentResult } from '../tools/builtin/subagent'

export interface McpServerStatus {
  name: string
  connected: boolean
  /** 已注册的工具名；连接失败时为空。 */
  tools?: string[]
  error?: string
}

/** 单个任务独占的运行态；任务结束即销毁，不复用到下一个任务。 */
export interface TaskScopedState {
  /** 首次进入 run 时依据任务模式/检查点初始化一次。 */
  initialized: boolean
  planModeActive: boolean
  activatedDeferred: Set<string>
  /** 本任务已提交的计划。`plan.exit_plan_mode` 的修订判定与计划文件重写发生在工具执行期，此时主循环的 `s.activePlan` 还没更新。 */
  activePlan?: ExecutionPlan
  /** 随任务保留的编辑会话：审批暂停后恢复仍能看到已读表，执行时再核对 mtime。 */
  editEngine: EditEngine
}

/**
 * 装配层需要的宿主能力。四个回调（任务级运行态、子代理派生、计划落盘、
 * `package.json` 读取）是与 runtime 之间唯一的耦合面，它们带任务或文件系统语义，留在 runtime。
 */
interface CapabilityDeps {
  workspaceRoot: string
  settings: Settings
  registry: ToolRegistry
  pathGuard: PathGuard
  logger: Logger
  approveMcpServer?: (request: McpServerStartupRequest) => Promise<boolean>
  /** 任务级运行态（计划模式开关、已激活的延迟工具）。 */
  taskState: (taskId: string) => TaskScopedState
  /** 只读探测：不存在时返回 undefined，不创建条目（`isActive` / `hasPlan` 用）。 */
  peekTaskState: (taskId: string) => TaskScopedState | undefined
  /** 子代理派生：由 runtime 实现，装配层只把它注册成工具。 */
  spawnSubagent: (input: SpawnInput, ctx: ToolExecutionContext) => Promise<SubagentResult>
  /** 计划文件落盘（`.mod/plans/<taskId>.md`）。写盘要过 `node:fs` 白名单，装配层不碰文件系统。 */
  writePlanFile: (taskId: string, plan?: ExecutionPlan) => Promise<string>
  /** 读 `package.json`，供 `test.run` 发现检查命令。 */
  readPackageJson: (cwd: string) => Promise<unknown>
}

export class CapabilityAssembler {
  private readonly deps: CapabilityDeps
  private readonly workspaceRoot: string
  private readonly settings: Settings
  private readonly registry: ToolRegistry
  private readonly pathGuard: PathGuard
  private readonly logger: Logger
  private readonly approveMcpServer: CapabilityDeps['approveMcpServer']

  /**
   * 技能只扫描 / 注册一次；任何技能根（含 bundle）的变更都需要重启进程才生效。
   * 内容指纹在扫描时算好，用来区分"同名同内容"与"被影子覆盖"。
   */
  private skillsLoaded = false
  /** 供运行时装配静态提示词的技能索引读取。 */
  projectSkills: ProjectSkill[] = []
  /** 插件 bundle 的发现结果；undefined 表示还没扫过。 */
  private pluginBundles: PluginBundle[] | undefined
  /** MCP 连接与工具注册只做一次；连接失败的 server 不重试，避免阻塞每一轮。 */
  private mcpLoaded = false
  /** 并发任务共享同一次 MCP 审批与连接初始化，避免后来的任务拿到不完整工具表。 */
  private mcpLoading: Promise<void> | undefined
  /** 已建立的 MCP 连接，`close()` 时统一关闭。 */
  readonly mcpClients: McpConnection[] = []
  /** 每个 server 的连接结果，`doctor` 直接读取。 */
  readonly mcpServerStatus: McpServerStatus[] = []

  constructor(deps: CapabilityDeps) {
    this.deps = deps
    this.workspaceRoot = deps.workspaceRoot
    this.settings = deps.settings
    this.registry = deps.registry
    this.pathGuard = deps.pathGuard
    this.logger = deps.logger
    this.approveMcpServer = deps.approveMcpServer
  }

  registerBuiltinTools(): void {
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
    this.registry.register(
      createRepoDependenciesTool({
        pathGuard: this.pathGuard,
        excludeDirs: this.settings.excludeDirs,
      }),
    )
    this.registry.register(createGitStatusTool(repoCtx))
    this.registry.register(createReadDiffTool(repoCtx))
    this.registry.register(createGitStageTool(repoCtx))
    this.registry.register(createGitCommitTool(repoCtx))

    // 编辑工具从 `ctx.editEngine` 取当前任务的会话。工具在构造期注册，任务在运行期创建，
    // 这里不能绑定引擎实例，否则已读表会变成按 runtime 共享。
    const editDeps = {
      pathGuard: this.pathGuard,
    }
    this.registry.register(createEditFileTool(editDeps))
    this.registry.register(createWriteFileTool(editDeps))
    this.registry.register(createApplyPatchTool(editDeps))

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
        readPackageJson: this.deps.readPackageJson,
        // 验证命令的默认时长单独一档（300s），只让配置封顶，不把默认压回 120s
        limits: { maxTimeoutMs: this.settings.limits.commandMaxTimeoutMs },
      }),
    )

    const planController = this.planController()
    this.registry.registerWithLengthCheck(createEnterPlanModeTool(planController), 'builtin')
    this.registry.registerWithLengthCheck(createExitPlanModeTool(planController), 'builtin')
    this.registry.register(
      createSubagentTool({
        spawn: (input, ctx) => this.deps.spawnSubagent(input, ctx),
      }),
    )
    this.registry.register(
      createToolSearchTool({
        listDeferred: () => this.deferredToolEntries(),
        activate: (names, taskId) => {
          const state = this.deps.taskState(taskId)
          for (const name of names) state.activatedDeferred.add(name)
        },
      }),
    )
  }

  private planController(): PlanController {
    const taskState = (taskId: string) => this.deps.taskState(taskId)
    return {
      enter: async (taskId) => {
        taskState(taskId).planModeActive = true
        const planFilePath = await this.deps.writePlanFile(taskId, taskState(taskId).activePlan)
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
        // 不在计划模式且没有旧计划时拒绝。工具层 `validate` 已拦过一次，
        // 这里兜底是因为控制器也可能被其他调用方直接驱动。
        if (!state.planModeActive && !previous) {
          throw new AppError(
            'INVALID_INPUT',
            'Not in plan mode and this task has no plan yet. Enter plan mode first.',
          )
        }
        state.planModeActive = false
        const revision = (previous?.revision ?? 0) + 1
        // revision 由这里重新计算，不采用模型传入的值
        const normalized: ExecutionPlan = { ...plan, revision }
        state.activePlan = normalized
        const planFilePath = await this.deps.writePlanFile(taskId, normalized)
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
      isActive: (taskId) => this.deps.peekTaskState(taskId)?.planModeActive ?? false,
      hasPlan: (taskId) => this.deps.peekTaskState(taskId)?.activePlan !== undefined,
    }
  }

  /** 插件 bundle 只发现一次，技能与 MCP 共用结果。发现失败只告警，不阻塞启动。 */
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

  async loadProjectSkills(): Promise<void> {
    if (this.skillsLoaded) return
    this.skillsLoaded = true
    try {
      // 技能来自多个根，按优先级去重：project > user > MOD_AGENT_SKILLS_DIR > plugin。
      // `.mod/` 不入库，共享技能只能靠根目录。
      const plugins = await this.loadPluginBundles()
      const roots = resolveSkillRoots({
        workspaceRoot: this.workspaceRoot,
        pluginRoots: plugins.flatMap((bundle) =>
          bundle.skillRoots.map((dir) => ({ name: bundle.name, path: dir })),
        ),
      })
      const discovery = await discoverSkills(roots)
      for (const shadow of discovery.shadowed) {
        // 内容一致说明只是复制到多处，不用告警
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
        // 技能名过长等问题只丢掉这一个技能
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

  async loadMcpServers(): Promise<void> {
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
    // bundle 里的 server 只补空缺，settings 里的同名 server 优先，
    // 避免第三方配置替换用户手写的 command。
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
        // 限制单个 server 的工具数，避免撑大工具表和系统提示词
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
            // 超长工具名不能进工具表，记录下来供 doctor 查看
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

  deferredToolEntries(): DeferredToolEntry[] {
    return this.registry
      .entries()
      .filter((entry) => entry.tool.deferred)
      .map((entry) => ({
        name: entry.name,
        description: entry.tool.description,
        keywords: entry.name.split(/[._]/),
      }))
  }
}
