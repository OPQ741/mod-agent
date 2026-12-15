/**
 * 任务执行：单飞锁 + 一轮或多轮的完整推进（`run` / `runInternal`）。
 *
 * 从 `AgentRuntime` 抽出（docs/architecture-layers.md §2.2）。这一层是所有层真正相遇的地方：
 * 它同时读上下文、调模型、执行工具、落事件。搬出来的目的是让"一次任务执行"可以被单独构造——
 * 在此之前，任何与循环相关的测试都必须先起一个完整的 Runtime（连带 store、sandbox、MCP 装配）。
 *
 * 边界仍然是单向的：执行层持有 `TurnDeps`，runtime 不读执行层的内部状态。可变的东西
 * （网关、表达风格、技能索引）全部走 getter 回调——`/model` 换 provider 之后，
 * 执行层必须看到新网关，不能捕获一份旧引用。
 */

import path from 'node:path'

import { AppError } from '../shared/errors'
import type { OutputStyle, TaskEvent } from '../shared/contracts'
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
import type { TaskScopedState } from './capabilities'
import type { RunOptions } from './runtime'

/** 执行层需要的宿主能力；可变项一律是 getter，避免拿到过期引用。 */
export interface TurnDeps {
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
      state = { planModeActive: false, activatedDeferred: new Set<string>() }
      this.taskStates.set(taskId, state)
    }
    return state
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
    const assembled = this.registry.assemble({
      taskMode: state.mode,
      permissionMode: this.settings.permissionMode ?? 'default',
      activatedDeferred: scoped.activatedDeferred,
      ...(options.allowedTools ? { allowTools: options.allowedTools } : {}),
    })

    const systemPrompt = buildStaticSystemPrompt({
      outputStyle: this.deps.getOutputStyle(),
      toolNames: assembled.specs.map((spec) => spec.name),
      deferredToolNames: assembled.deferredNames,
      toolPrompts: assembled.executable
        .map((name) => this.registry.get(name)?.prompt?.())
        .filter((p): p is string => typeof p === 'string' && p.length > 0),
      ...(this.deps.getProjectSkills().length > 0
        ? {
            skillIndex: this.deps
              .getProjectSkills()
              .map((skill) => `${skill.name}: ${skill.description}`),
          }
        : {}),
    })

    const validationChecks = options.validationChecks ?? (await this.deps.autoDiscoverChecks())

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
}
