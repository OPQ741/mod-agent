/**
 * 任务执行：单飞锁 + 一轮或多轮的完整推进（`run` / `runInternal`）。
 *
 * 从 `AgentRuntime` 抽出（docs/development/architecture-layers.md §2.2）。这一层同时读上下文、
 * 调模型、执行工具、落事件。抽出后一次任务执行可以单独构造，
 * 循环相关的测试不必先起完整的 Runtime（store、sandbox、MCP 装配）。
 *
 * 边界单向：执行层持有 `TurnDeps`，runtime 不读执行层的内部状态。可变项
 * （网关、表达风格、技能索引）都走 getter，`/model` 换 provider 后能拿到新网关。
 */

import path from 'node:path'

import { AppError } from '../shared/errors'
import type { OutputStyle, TaskEvent, TaskMode } from '../shared/contracts'
import type { ModelMessage } from '../model/types'
import { EditEngine } from '../patch/edit'
import type { Settings } from '../config/settings'
import type { PathGuard } from '../policy/pathguard'
import type { PolicyEngine } from '../policy/engine'
import type { ToolRegistry } from '../tools/registry'
import type { ToolExecutor } from '../tools/executor'
import type { SandboxBackend } from '../sandbox/index'
import type { Store, TaskState } from '../store/types'
import type { Logger, Metrics } from '../observability/logger'
import type { ModelGateway } from '../model/gateway'
import type { ProjectSkill } from '../skills/loader'
import type { ValidationCheck } from '../validation/runner'
import { bundleRules } from '../context/rules'
import {
  buildDynamicContext,
  buildProjectMemoryReminder,
  buildStaticSystemPrompt,
} from '../context/system-prompt'
import { loadRepoMap } from '../context/repo-map'
import { runTask, type LoopDeps, type LoopOptions, type LoopOutcome } from './loop/index'
import { redactSecrets } from '../shared/sanitize'
import { readAgentVersion } from '../shared/version'
import { buildTaskEnvironment } from '../observability/fingerprint'
import type { McpServerStatus, TaskScopedState } from './capabilities'
import type { RunOptions } from './runtime'

/** 执行层需要的宿主能力；可变项一律是 getter，避免拿到过期引用。 */
interface TurnDeps {
  store: Store
  settings: Settings
  workspaceRoot: string
  registry: ToolRegistry
  executor: ToolExecutor
  sandbox: SandboxBackend
  pathGuard: PathGuard
  policy: PolicyEngine
  logger: Logger
  metrics: Metrics
  now: () => Date
  leaseOwnerId: string
  /** 租约 TTL 与心跳；两者必须与 lifecycle 用同一组值。 */
  leaseTtlMs: number
  heartbeatMs: number
  /** 单飞锁：同一个 taskId 不允许两个循环同时跑。 */
  runningTasks: Set<string>
  taskStates: Map<string, TaskScopedState>
  getGateway: () => ModelGateway
  getOutputStyle: () => OutputStyle
  getProjectSkills: () => readonly ProjectSkill[]
  /** 已加载的 MCP server 状态（运行指纹记录已连接的 server 名）。 */
  getMcpServers: () => readonly McpServerStatus[]
  /** 策略版本（权限规则 / permissionMode 的哈希），进运行指纹。 */
  getPolicyVersion: () => string
  assertModelConfigured: () => void
  loadProjectSkills: () => Promise<void>
  loadMcpServers: () => Promise<void>
  autoDiscoverChecks: () => Promise<ValidationCheck[]>
  /** 从已持久化的 transcript 恢复已读路径，仅用于动态规则发现。 */
  collectPreviouslyReadPaths: (
    messages: readonly ModelMessage[],
    workspaceRoot: string,
  ) => Promise<string[]>
  /** 从用户请求里推断要读哪个目录的规则文件。 */
  inferRuleTarget: (request: string, workspaceRoot: string) => Promise<string | undefined>
}

export class TaskRunner {
  private readonly deps: TurnDeps
  private readonly store: Store
  private readonly settings: Settings
  private readonly workspaceRoot: string
  private readonly registry: ToolRegistry
  private readonly executor: ToolExecutor
  private readonly sandbox: SandboxBackend
  private readonly pathGuard: PathGuard
  private readonly policy: PolicyEngine
  private readonly logger: Logger
  private readonly metrics: Metrics
  private readonly now: () => Date
  private readonly leaseOwnerId: string
  private readonly runningTasks: Set<string>
  private readonly taskStates: Map<string, TaskScopedState>

  constructor(deps: TurnDeps) {
    this.deps = deps
    this.store = deps.store
    this.settings = deps.settings
    this.workspaceRoot = deps.workspaceRoot
    this.registry = deps.registry
    this.executor = deps.executor
    this.sandbox = deps.sandbox
    this.pathGuard = deps.pathGuard
    this.policy = deps.policy
    this.logger = deps.logger
    this.metrics = deps.metrics
    this.now = deps.now
    this.leaseOwnerId = deps.leaseOwnerId
    this.runningTasks = deps.runningTasks
    this.taskStates = deps.taskStates
  }

  /** 取（必要时创建）某个任务的运行态；与 `AgentRuntime.taskState` 共用同一张表。 */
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

  /**
   * 运行任务，返回 async generator，消费端不消费就不继续跑。
   * 这里只管单飞锁和任务级状态的生命周期，循环逻辑在 `runInternal`。
   * 锁放在生成器体内，创建了生成器但未消费时不会占锁，也不会残留计划模式状态。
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
        this.deps.leaseTtlMs,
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
          .renewTaskLease(taskId, this.leaseOwnerId, this.deps.leaseTtlMs, this.now())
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
      }, this.deps.heartbeatMs)
      heartbeatTimer.unref?.()

      const scoped = this.taskState(taskId)
      // 任务级状态首次初始化：以 plan 模式创建的任务从一开始就在计划模式里，
      // 这样 `plan.exit_plan_mode` 可以直接提交计划并退出；恢复时则从检查点继承已有计划。
      // 审批暂停（awaiting_approval）不会销毁 scoped，见 finally。
      if (!scoped.initialized) {
        const latestCheckpoint = await this.store.latestCheckpoint(taskId)
        if (latestCheckpoint?.plan) scoped.activePlan = latestCheckpoint.plan
        scoped.planModeActive = existing.mode === 'plan' && latestCheckpoint?.plan === undefined
        scoped.initialized = true
      }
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
      // 任务收尾即销毁任务级状态；审批暂停（awaiting_approval）例外：
      // 恢复后要继续沿用同一套已读表与计划模式状态，否则批准编辑后会因新 EditEngine
      // 没读过文件而报 READ_BEFORE_EDIT。
      this.runningTasks.delete(taskId)
      const latestTask = await this.store.getTask(taskId).catch(() => undefined)
      if (latestTask?.status !== 'awaiting_approval') this.taskStates.delete(taskId)
    }
  }

  private async *runInternal(
    taskId: string,
    state: TaskState,
    options: RunOptions,
    scoped: TaskScopedState,
  ): AsyncGenerator<TaskEvent, LoopOutcome, void> {
    // 规则只注入一次：审批后 `--resume` 会再次调用 run()，每次都拼会在上下文里堆出多份 AGENTS.md。
    // 规则不能先写进 store：循环用 `state.messages.length === 0` 判断是否全新任务，
    // store 里先有规则消息就不会再 seed 用户请求。所以规则作为参数传下去，由循环写入种子消息。
    const existingMessages = await this.store.getMessages(taskId)
    const isFirstRun = existingMessages.length === 0
    const resumedReadPaths = await this.deps.collectPreviouslyReadPaths(
      existingMessages,
      this.workspaceRoot,
    )
    const wantRules = isFirstRun && options.skipProjectRules !== true
    const ruleTarget = wantRules
      ? await this.deps.inferRuleTarget(state.userRequest, this.workspaceRoot)
      : undefined
    const rules = wantRules
      ? await bundleRules(this.workspaceRoot, ruleTarget)
      : { combined: '', files: [], memory: undefined }
    if (wantRules) await this.deps.loadProjectSkills()
    if (options.skipMcp !== true) await this.deps.loadMcpServers()
    const initialTaskMode: TaskMode = scoped.planModeActive
      ? 'plan'
      : state.mode === 'plan'
        ? 'edit'
        : state.mode
    const assembled = this.registry.assemble({
      taskMode: initialTaskMode,
      permissionMode: this.settings.permissionMode ?? 'default',
      activatedDeferred: scoped.activatedDeferred,
      ...(options.allowedTools ? { allowTools: options.allowedTools } : {}),
    })

    const outputStyle = this.deps.getOutputStyle()
    const toolPrompts = assembled.executable
      .map((name) => this.registry.get(name)?.prompt?.())
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
    const projectSkills = this.deps.getProjectSkills()
    const systemPrompt = buildStaticSystemPrompt({
      outputStyle,
      toolNames: assembled.specs.map((spec) => spec.name),
      deferredToolNames: assembled.deferredNames,
      toolPrompts,
      ...(projectSkills.length > 0
        ? { skillIndex: projectSkills.map((skill) => `${skill.name}: ${skill.description}`) }
        : {}),
    })

    const validationChecks = options.validationChecks ?? (await this.deps.autoDiscoverChecks())

    // 运行指纹：记录本段 run 实际生效的提示词 / 工具集 / 技能 / 规则 / 模型配置。
    // 与 `task.started` 同事务落库（见 loop/index.ts），续跑会重新记一条；
    // 只放指纹与元数据，系统提示词、规则和技能正文不进事件。
    const gateway = this.deps.getGateway()
    const environment = buildTaskEnvironment({
      agentVersion: readAgentVersion(),
      model: this.settings.model ?? 'default',
      provider: gateway.providerId,
      mode: initialTaskMode,
      permissionMode: this.settings.permissionMode ?? 'default',
      outputStyle,
      streaming: gateway.capabilities.streaming === true,
      policyVersion: this.deps.getPolicyVersion(),
      systemPrompt,
      tools: assembled.specs,
      deferredTools: assembled.deferredNames,
      skills: projectSkills.map((skill) => ({ name: skill.name, fingerprint: skill.fingerprint })),
      rules: rules.files.map((file) => ({
        path: relativeRulePath(this.workspaceRoot, file.path),
        sha256: file.sha256,
      })),
      ...(rules.memory !== undefined ? { projectMemorySha256: rules.memory.sha256 } : {}),
      mcpServers: this.deps
        .getMcpServers()
        .filter((server) => server.connected)
        .map((server) => server.name),
      sandbox: this.sandbox.id,
      checks: validationChecks.map((check) => check.id),
    })

    // 仓库地图每个任务构建一次。每轮重算会让动态块变化、前缀缓存失效；
    // 中途新增的文件让模型用 `repo.read_file` 看。`loadRepoMap` 内部吞掉扫描失败。
    const repoMap = await loadRepoMap(this.workspaceRoot, {
      excludeDirs: this.settings.excludeDirs,
      logger: this.logger,
    })

    // 每个任务一套编辑会话：已读表、mtime 记录挂在任务级状态里，审批暂停后恢复仍可继续使用；
    // 写盘前仍按 mtime 核对，暂停期间文件被外部修改会要求重读。
    const editEngine = scoped.editEngine

    // 交付报告里的隔离声明取一次。describeIsolation() 只读构造参数，不跑容器；后端没实现就不传，报告里写"未报告"。
    const sandboxFacts = await this.sandbox.describeIsolation?.()

    const deps: LoopDeps = {
      store: this.store,
      registry: this.registry,
      executor: this.executor,
      gateway: this.deps.getGateway(),
      policy: options.policy ?? this.policy,
      pathGuard: this.pathGuard,
      editEngine,
      settings: this.settings,
      logger: this.logger,
      metrics: this.metrics,
      ...(sandboxFacts ? { sandboxFacts } : {}),
      runCommand: (req, runOptions) =>
        this.sandbox.exec(
          // 不在这里补默认网络档位，由各后端按能力补（受限子进程 inherit，Docker none）。
          // 分层沙箱靠"未指定"把只读 git 检查留在宿主。
          req,
          options.signal,
          // 增量输出在离开内核前脱敏：tool.progress 直通用户终端，不经过工具结果回灌模型时的脱敏。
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
          mode: scoped.planModeActive ? 'plan' : state.mode === 'plan' ? 'edit' : state.mode,
          // `round` 已是累计轮次（主循环从 `state.usage.rounds` 接着数），不要再加 `state.usage.rounds`，
          // 否则恢复续跑时剩余轮次会算少。
          roundsLeft: Math.max(0, state.budget.maxRounds - round),
          changedFiles: editEngine.trackedFiles,
          // 计划提交后每轮带上待办步骤，已完成的不列，阻塞/进行中的带状态标记。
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
      ...(options.onTransientEvent ? { onTransientEvent: options.onTransientEvent } : {}),
      ...(repoMap?.text ? { repoMap: repoMap.text } : {}),
      environment,
    }

    // `return yield*` 透传内层生成器的返回值，消费端 done.value 即 LoopOutcome。
    return yield* runTask(deps, loopOptions)
  }
}

/**
 * 规则文件路径归一化为相对工作区根的 POSIX 路径，事件里不带宿主机绝对路径。
 * 规则发现本身限定在工作区内（见 context/rules.ts）；万一路径在工作区外，只留文件名。
 */
function relativeRulePath(workspaceRoot: string, filePath: string): string {
  const relative = path.relative(workspaceRoot, filePath)
  if (relative === '') return path.basename(filePath)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return path.basename(filePath)
  return relative.split(path.sep).join('/')
}
