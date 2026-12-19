/**
 * 任务生命周期：创建、暂停、取消、恢复、审批决策。
 *
 * 从 `AgentRuntime` 抽出（docs/development/architecture-layers.md §2.2）。这一层只改任务状态
 * 与事件，不推进循环；拿租约、跑循环由 `run()` 负责。
 * 事件写入和模型配置校验仍由 runtime 提供，`appendEvent` 是 L7 唯一的事件写入口。
 */

import path from 'node:path'

import {
  DEFAULT_BUDGET,
  createUsage,
  isTerminalStatus,
  type Budget,
  type PermissionMode,
  type TaskEventPayload,
  type TaskEventType,
  type TaskMode,
} from '../shared/contracts'
import { AppError } from '../shared/errors'
import { newTaskId } from '../shared/ids'
import { stripInvisibleCharacters } from '../shared/sanitize'
import type { Settings } from '../config/settings'
import type { PolicyEngine } from '../policy/engine'
import type { Logger } from '../observability/logger'
import type { Store } from '../store/types'
import { mergeBudget } from './budget'
import { EventSink } from './loop/events'
import { canTransition, isResumable } from './state-machine'
import { updateTaskWithRetry } from './task-write'

/** A process may die without changing its last active task status. */
const INTERRUPTED_TASK_STATUSES = new Set([
  'initializing',
  'exploring',
  'planning',
  'executing',
  'validating',
  'repairing',
])

export interface CreateTaskInput {
  title: string
  userRequest: string
  mode?: TaskMode
  permissionMode?: PermissionMode
  budget?: Partial<Budget>
  acceptanceCriteria?: Array<{ id: string; description: string }>
}

/**
 * 生命周期层需要的宿主能力。模型配置校验、事件写入、租约 TTL 这三项
 * 分属别的层（L3 / L7 / 并发契约），所以留在 runtime。
 */
interface LifecycleDeps {
  store: Store
  settings: Settings
  workspaceRoot: string
  logger: Logger
  policy: PolicyEngine
  leaseOwnerId: string
  now: () => Date
  /** 统一租约 TTL；与 `run()` 的心跳必须用同一个值。 */
  leaseTtlMs: number
  assertModelConfigured: () => void
  appendEvent: <K extends TaskEventType>(
    taskId: string,
    type: K,
    payload: TaskEventPayload<K>,
  ) => Promise<void>
}

export class TaskLifecycle {
  private readonly deps: LifecycleDeps
  private readonly store: Store
  private readonly settings: Settings
  private readonly workspaceRoot: string
  private readonly logger: Logger
  private readonly policy: PolicyEngine
  private readonly leaseOwnerId: string
  private readonly now: () => Date

  constructor(deps: LifecycleDeps) {
    this.deps = deps
    this.store = deps.store
    this.settings = deps.settings
    this.workspaceRoot = deps.workspaceRoot
    this.logger = deps.logger
    this.policy = deps.policy
    this.leaseOwnerId = deps.leaseOwnerId
    this.now = deps.now
  }

  async createTask(input: CreateTaskInput): Promise<string> {
    this.deps.assertModelConfigured()
    const sanitized = stripInvisibleCharacters(input.userRequest)
    const taskId = newTaskId()
    const mode = input.mode ?? this.settings.mode ?? 'plan'
    // 任务行与 task.created / task.queued 同事务落库：外部客户端从 seq=1 起就能
    // 还原"任务已创建并进入队列"，不会出现任务已存在但事件流为空的状态。
    const sink = new EventSink(this.store, taskId, 0)
    const events = sink.reserveMany([
      {
        type: 'task.created',
        payload: { title: input.title, mode, workspaceRoot: this.workspaceRoot },
      },
      { type: 'task.queued', payload: { reason: 'created' } },
    ])
    await this.store.createTask(
      {
        id: taskId,
        title: input.title,
        userRequest: sanitized.text,
        mode,
        status: 'queued',
        workspaceRoot: this.workspaceRoot,
        // 三层来源，后者覆盖前者：schema 默认值 → 配置文件 budget → 调用方显式预算。
        budget: mergeBudget(DEFAULT_BUDGET, this.settings.budget, input.budget),
        usage: createUsage(this.now().getTime()),
      },
      events,
    )
    for (const event of events) sink.commit(event)
    this.logger.info('task.created', { taskId, mode })
    return taskId
  }

  /** 暂停：不再开始新的工具调用，保存现场后退出。与 `cancel()` 一样走状态机、幂等、冲突重试。 */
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
      await this.deps.appendEvent(taskId, 'task.warning', {
        reason: 'pause_ignored',
        status: result.state.status,
        detail: result.reason,
      })
      return
    }
    const from = result.previous?.status ?? result.state.status
    await this.deps.appendEvent(taskId, 'task.status_changed', { from, to: 'paused' })
    await this.deps.appendEvent(taskId, 'task.paused', { from })
  }

  /**
   * 取消：记录取消请求并把状态推进到 `cancelling`，由主循环收口为 `cancelled`。
   * 不直接写 `cancelled`，因为 `executing → cancelled` 不在迁移表里。
   *
   * 幂等：任务已在 `cancelling` 或终态时只留一条告警，不抛错。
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
      await this.deps.appendEvent(taskId, 'task.warning', {
        reason: 'cancel_ignored',
        status: result.state.status,
        detail: result.reason,
      })
      return
    }
    await this.deps.appendEvent(taskId, 'task.cancelled', { reason, phase: 'requested' })
  }

  /** 恢复：先检查未闭合的工具调用，再决定重跑 / 查证 / 标记未知。 */
  async resume(
    taskId: string,
  ): Promise<{ resumed: boolean; openCalls: number; unknownOutcomes: string[] }> {
    this.deps.assertModelConfigured()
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
      this.deps.leaseTtlMs,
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
        await this.deps.appendEvent(taskId, 'task.status_changed', {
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
      const queueReason = interrupted ? 'recovered_after_process_exit' : 'resume_requested'
      await this.deps.appendEvent(taskId, 'task.status_changed', {
        from: state.status,
        to: 'queued',
        reason: queueReason,
        openCalls: openCalls.length,
        unknownOutcomes,
      })
      await this.deps.appendEvent(taskId, 'task.queued', { reason: queueReason })
      keepLease = requeued.applied
      return { resumed: requeued.applied, openCalls: openCalls.length, unknownOutcomes }
    } finally {
      if (!keepLease) {
        await this.store.releaseTaskLease(taskId, this.leaseOwnerId).catch(() => false)
      }
    }
  }

  /**
   * 审批决策。审批只生效一次，并与 `parameterHash` 绑定，参数变了要重新审批。
   * 过期在决策时判定，不依赖后台清理。
   *
   * @returns `expired` 表示审批已过期、没有任何生效；调用方应停在审批点让用户重发。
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
      await this.deps.appendEvent(approval.taskId, 'approval.expired', {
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
      // 会话级放行：只在本会话有效，不写回配置，按 parameterHash 记账
      this.policy.grantSessionAllowHash(approval.toolName, approval.parameterHash)
    }
    await this.deps.appendEvent(approval.taskId, 'approval.decided', {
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
   * 校验带参数的动作是否已被批准。
   * 只查会话级放行表：批准时 `decideApproval` 已写入该表，store 保证审批只生效一次。
   * 按 `parameterHash` 判定，换键序绕不过（shared/hash.ts）。
   */
  async isApproved(toolName: string, args: Record<string, unknown>): Promise<boolean> {
    return this.policy.hasSessionAllow(toolName, args)
  }
}

/** 两个工作区根是否指向同一处。Windows 路径大小写不敏感，直接比较字符串会误判成两处。 */
function sameWorkspace(left: string, right: string): boolean {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
