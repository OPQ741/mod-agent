/**
 * 持久化契约（ADR-2 / data-and-events.md §2–§3）。
 *
 * 状态、检查点、事件各司其职，不合并为单一事实源：
 * - 状态：任务当前在哪一步；
 * - 检查点：可恢复的执行现场；
 * - 事件：发生过什么，供回放与审计。
 *
 * 一致性规则：
 * - 每次状态转换带 `state_version` 乐观锁，版本已变则本次转换作废；
 * - `append` 与 `transition` 在同一事务里跑；
 * - 事件按 seq 追加，`(task_id, seq)` 唯一约束；
 * - 审批只生效一次并与 `parameter_hash` 绑定。
 */

import type {
  Budget,
  BudgetUsage,
  ExecutionPlan,
  TaskEvent,
  TaskMode,
  TaskStatus,
} from '../shared/contracts'
import type { ModelMessage } from '../shared/message'

export interface TaskState {
  id: string
  title: string
  userRequest: string
  mode: TaskMode
  status: TaskStatus
  /** 乐观锁版本号。 */
  stateVersion: number
  workspaceRoot: string
  baseCommit?: string
  worktreeRef?: string
  budget: Budget
  usage: BudgetUsage
  createdAt: string
  updatedAt: string
  currentCheckpointId?: string
  lastErrorCode?: string
  cancelRequestedAt?: string
  /** 计划的引用：正文存在检查点里，状态里只留版本号。 */
  planVersion?: number
  /** 会话历史（session 层统一管理，恢复时原地读回同一份）。 */
  messages: ModelMessage[]
}

export interface Checkpoint {
  id: string
  taskId: string
  version: number
  status: TaskStatus
  /** 存引用与摘要，不存整段 diff。 */
  plan?: ExecutionPlan
  completedStepIds: string[]
  /** 截至该检查点已改动的文件。与 `completedStepIds`（计划步骤清单）分开存放。 */
  changedFiles: string[]
  contextSummary?: string
  workspaceSnapshotRef?: string
  /** 截至该检查点的消息条数，用于 replay 快进。 */
  messageCount: number
  createdAt: string
}

type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'expired'

export interface ApprovalRecord {
  id: string
  taskId: string
  toolCallId?: string
  toolName: string
  requestSummary: string
  parameterHash: string
  policyVersion: string
  status: ApprovalStatus
  requestedAt: string
  expiresAt: string
  decidedBy?: string
  decidedAt?: string
  decisionReason?: string
}

export type ToolCallStatus =
  'started' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'outcome_unknown'

export interface ToolCallRecord {
  id: string
  taskId: string
  toolName: string
  inputHash: string
  idempotencyKey: string
  idempotency: 'safe' | 'keyed' | 'non_idempotent'
  status: ToolCallStatus
  startedAt: string
  finishedAt?: string
  durationMs?: number
  errorCode?: string
  retryCount: number
  resultRef?: string
}

export interface ArtifactRecord {
  id: string
  taskId: string
  kind: string
  uri: string
  sha256: string
  sizeBytes: number
  metadata?: Record<string, unknown>
  createdAt: string
}

export interface AppendResult {
  /** 本次追加后的最大 seq。 */
  seq: number
}

/** 一个 Runtime 对任务的短期执行权。 */
export interface TaskLease {
  taskId: string
  ownerId: string
  acquiredAt: string
  heartbeatAt: string
  expiresAt: string
}

export interface Store {
  readonly kind: 'memory' | 'sqlite'

  /* 任务 */
  createTask(
    input: Omit<TaskState, 'stateVersion' | 'createdAt' | 'updatedAt' | 'messages'>,
  ): Promise<TaskState>
  getTask(taskId: string): Promise<TaskState | undefined>
  /** 乐观锁更新：版本不匹配抛错，本次转换作废。 */
  updateTask(taskId: string, patch: Partial<TaskState>, expectedVersion: number): Promise<TaskState>
  /** Recent-first task listing; optional limit is applied before materializing task rows. */
  listTasks(limit?: number): Promise<TaskState[]>

  /* 任务租约（跨 Runtime / 跨进程单飞锁） */
  acquireTaskLease(taskId: string, ownerId: string, ttlMs: number, now?: Date): Promise<boolean>
  renewTaskLease(taskId: string, ownerId: string, ttlMs: number, now?: Date): Promise<boolean>
  releaseTaskLease(taskId: string, ownerId: string): Promise<boolean>

  /* 事件（只追加） */
  appendEvents(taskId: string, events: readonly TaskEvent[]): Promise<AppendResult>
  readEventsSince(taskId: string, seq: number): Promise<TaskEvent[]>
  /** Read the latest events without materializing the full task history; results remain chronological. */
  readRecentEvents(taskId: string, limit: number): Promise<TaskEvent[]>
  readAllEvents(taskId: string): Promise<TaskEvent[]>
  /** 同一事务内更新状态并追加事件。`patch` 携带须与状态一起落地的字段（如 `usage`）。 */
  transition(
    taskId: string,
    to: TaskStatus,
    event: TaskEvent,
    expectedVersion: number,
    patch?: Partial<TaskState>,
  ): Promise<TaskState>

  /* 会话历史 */
  appendMessages(taskId: string, messages: readonly ModelMessage[]): Promise<void>
  getMessages(taskId: string): Promise<ModelMessage[]>
  replaceMessages(taskId: string, messages: readonly ModelMessage[]): Promise<void>

  /* 检查点 */
  saveCheckpoint(checkpoint: Checkpoint): Promise<void>
  latestCheckpoint(taskId: string): Promise<Checkpoint | undefined>

  /* 审批 */
  createApproval(approval: ApprovalRecord): Promise<void>
  getApproval(id: string): Promise<ApprovalRecord | undefined>
  /** List approvals in request order; optional limit is applied by the store before returning rows. */
  listApprovals(status?: ApprovalRecord['status'], limit?: number): Promise<ApprovalRecord[]>
  findPendingApproval(taskId: string, parameterHash: string): Promise<ApprovalRecord | undefined>
  decideApproval(
    id: string,
    decision: 'allowed' | 'denied',
    by: string,
    reason?: string,
  ): Promise<ApprovalRecord>
  expireApprovals(now: Date): Promise<number>

  /* 工具调用 */
  startToolCall(record: ToolCallRecord): Promise<void>
  finishToolCall(
    id: string,
    patch: Partial<
      Pick<ToolCallRecord, 'status' | 'finishedAt' | 'durationMs' | 'errorCode' | 'resultRef'>
    >,
  ): Promise<void>
  bumpToolCallRetry(id: string): Promise<void>
  /** 未闭合的工具调用，用于崩溃恢复时决定重跑 / 查证 / 标记未知。 */
  openToolCalls(taskId: string): Promise<ToolCallRecord[]>

  /* 产物 */
  createArtifact(artifact: ArtifactRecord): Promise<void>
  listArtifacts(taskId: string): Promise<ArtifactRecord[]>

  close(): Promise<void>
}

/** 乐观锁冲突：另一个执行方已经动过这个任务。 */
export class VersionConflictError extends Error {
  constructor(taskId: string, expected: number, actual: number) {
    super(
      `Task ${taskId} version conflict: expected ${expected}, found ${actual}. ` +
        'Another executor advanced this task; this transition is void.',
    )
    this.name = 'VersionConflictError'
  }
}
