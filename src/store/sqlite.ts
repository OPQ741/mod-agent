/**
 * SQLite 持久化（data-and-events.md §2）。
 *
 * MVP 用 SQLite 落地与 PostgreSQL 相同的逻辑模型：先跑起来，逻辑不变，
 * 以后换库只换驱动。表结构与字段沿用文档里已定义的名字。
 *
 * 运行时用 Node 内置的 `node:sqlite`（Node 22.5+），不引三方原生模块 ——
 * 原生模块在 CI 与多平台下会引入预编译二进制的额外失败面。不可用时由
 * `createStore()` 回落到内存实现，并显式告知调用方。
 */

import type { BudgetUsage, TaskEvent, TaskStatus } from '../shared/contracts'
import {
  BudgetSchema,
  DEFAULT_BUDGET,
  ExecutionPlanSchema,
  TaskModeSchema,
  TaskStatusSchema,
  ToolIdempotencySchema,
  createUsage,
} from '../shared/contracts'
import { parseEnum } from '../shared/guards'
import { AppError } from '../shared/errors'
import { z } from 'zod'
import type { ModelMessage } from '../shared/message'
import { ModelMessageSchema } from '../shared/message'
import { MemoryStore } from './memory'
import { openDatabase, type DatabaseSyncLike } from './driver'
import {
  VersionConflictError,
  type AppendResult,
  type ApprovalRecord,
  type ArtifactRecord,
  type Checkpoint,
  type Store,
  type TaskState,
  type ToolCallRecord,
} from './types'

/** 库里两类状态列的枚举：类型来自 `store/types.ts`，运行期按这里校验。 */
const ApprovalStatusSchema = z.enum(['pending', 'allowed', 'denied', 'expired'])
const ToolCallStatusSchema = z.enum([
  'started',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'outcome_unknown',
])

const SCHEMA = `
CREATE TABLE IF NOT EXISTS coding_tasks (
  id                   TEXT PRIMARY KEY,
  title                TEXT NOT NULL,
  user_request         TEXT NOT NULL,
  mode                 TEXT NOT NULL,
  status               TEXT NOT NULL,
  state_version        INTEGER NOT NULL,
  workspace_root       TEXT NOT NULL,
  base_commit          TEXT,
  worktree_ref         TEXT,
  budget_json          TEXT NOT NULL DEFAULT '{}',
  usage_json           TEXT NOT NULL DEFAULT '{}',
  plan_version         INTEGER,
  current_checkpoint_id TEXT,
  last_error_code      TEXT,
  cancel_requested_at  TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  event_type   TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  parent_call_id TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (task_id, seq)
);

CREATE TABLE IF NOT EXISTS task_checkpoints (
  id                     TEXT PRIMARY KEY,
  task_id                TEXT NOT NULL,
  version                INTEGER NOT NULL,
  status                 TEXT NOT NULL,
  plan_json              TEXT,
  completed_steps_json   TEXT NOT NULL DEFAULT '[]',
  changed_files_json     TEXT NOT NULL DEFAULT '[]',
  context_summary_json   TEXT,
  workspace_snapshot_ref TEXT,
  message_count          INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL,
  UNIQUE (task_id, version)
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  tool_name       TEXT NOT NULL,
  input_hash      TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency     TEXT NOT NULL,
  status          TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  duration_ms     INTEGER,
  error_code      TEXT,
  retry_count     INTEGER NOT NULL DEFAULT 0,
  result_ref      TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  tool_call_id    TEXT,
  tool_name       TEXT NOT NULL,
  request_summary TEXT NOT NULL,
  parameter_hash  TEXT NOT NULL,
  policy_version  TEXT NOT NULL,
  status          TEXT NOT NULL,
  requested_at    TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  decided_by      TEXT,
  decided_at      TEXT,
  decision_reason TEXT
);

CREATE TABLE IF NOT EXISTS task_artifacts (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  uri         TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  role        TEXT NOT NULL,
  content_json TEXT NOT NULL,
  UNIQUE (task_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_events_task_seq ON task_events (task_id, seq);
CREATE INDEX IF NOT EXISTS idx_toolcalls_task ON tool_calls (task_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_task_hash ON approvals (task_id, parameter_hash);
CREATE INDEX IF NOT EXISTS idx_messages_task ON session_messages (task_id, seq);
`

/**
 * 一条版本化迁移。
 *
 * 为什么不再用"散落的 `ensureColumn`"：Agent 持续增加 MCP / Skills / Worktree /
 * Session / Plugin 之后，表结构变更会越来越多；没有版本记录时，
 * 既无法判断"这个库到底升级到哪一步"，也无法保证"一次迁移要么全成、要么全不成"。
 */
interface Migration {
  version: number
  name: string
  apply: (db: DatabaseSyncLike) => void
}

/** 迁移记录表。启动时先建它，再按版本号顺序补。 */
const MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial-schema',
    /**
     * 全部 `CREATE ... IF NOT EXISTS`，因此对"已经在用但没有迁移记录"的旧库也安全：
     * 它只会补上缺失的表/索引，不会覆盖已有数据。
     */
    apply: (db) => db.exec(SCHEMA),
  },
  {
    version: 2,
    name: 'task-checkpoints-changed-files',
    /** 旧库的 `task_checkpoints` 没有 `changed_files_json`，少了它 saveCheckpoint 直接报错。 */
    apply: (db) =>
      ensureColumnOn(db, 'task_checkpoints', 'changed_files_json', "TEXT NOT NULL DEFAULT '[]'"),
  },
  {
    version: 3,
    name: 'task-execution-leases',
    apply: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_leases (
          task_id      TEXT PRIMARY KEY,
          owner_id     TEXT NOT NULL,
          acquired_at  TEXT NOT NULL,
          heartbeat_at TEXT NOT NULL,
          expires_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_leases_expiry ON task_leases (expires_at);
      `),
  },
]

/**
 * 幂等补列：列已存在就跳过，可重复执行。
 *
 * 只允许在**迁移脚本内部**使用：`table` / `column` 必须取自本文件的字面量，
 * 不能接受外部输入（PRAGMA / ALTER TABLE 的标识符拼接没有参数化路径）。
 */
function ensureColumnOn(db: DatabaseSyncLike, table: string, column: string, ddl: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>
  if (rows.some((row) => String(row.name) === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
}

/** 打开结果：成功给 store，失败给一句人能看懂的原因。 */
/**
 * 打开结果。
 *
 * 与 `OpenDatabaseResult` 同构的判别式联合：要么拿到 store，要么拿到降级原因。
 * 之前两个字段都可选，`createStore` 里就只能对 `reason` 再兜一次底。
 */
export type OpenResult =
  { store: SqliteStore; reason?: undefined } | { store?: undefined; reason: string }

export class SqliteStore implements Store {
  readonly kind = 'sqlite' as const

  private readonly db: DatabaseSyncLike
  private closed = false

  private constructor(db: DatabaseSyncLike) {
    this.db = db
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
  }

  /**
   * 按版本顺序执行未应用的迁移。
   *
   * 每条迁移在**单独事务**里执行：迁移中途失败就整体回滚，库停在上一版本，
   * 不会出现"表改了一半、版本号也没记上"的中间态。失败直接抛出，
   * 由 `open()` 转成可读原因 —— 迁移失败时拒绝进入正常运行状态，
   * 比带着半升级的库继续跑安全得多。
   */
  private migrate(): void {
    this.db.exec(MIGRATIONS_TABLE)
    const rows = this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{
      version?: unknown
    }>
    const applied = new Set(rows.map((row) => Number(row.version)))

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue
      this.db.exec('BEGIN IMMEDIATE')
      try {
        migration.apply(this.db)
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString())
        this.db.exec('COMMIT')
      } catch (err) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // 回滚失败不该掩盖原始迁移错误
        }
        throw new Error(
          `Schema migration ${migration.version} (${migration.name}) failed: ${messageOf(err)}`,
          { cause: err },
        )
      }
    }
  }

  /** 当前已应用的最高版本号（`doctor` 与测试用）。 */
  schemaVersion(): number {
    this.assertOpen()
    const row = this.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as
      { v?: unknown } | undefined
    return Number(row?.v ?? 0)
  }

  /**
   * 打开库文件。驱动细节（`node:sqlite` 的加载、目录创建）在 `driver.ts` 里，
   * 这里只负责把失败原因转成可读的降级说明——否则用户只会看到"莫名变成了内存模式"，
   * 分不清是该升级 Node 还是目录没权限。
   */
  static async open(file: string): Promise<OpenResult> {
    const opened = await openDatabase(file)
    if (!opened.db) return { reason: opened.reason }
    try {
      return { store: new SqliteStore(opened.db) }
    } catch (err) {
      // 构造期会跑迁移；迁移失败属于程序缺陷，但仍要带上库路径，方便定位是哪个库。
      return { reason: `无法打开 ${file}（${messageOf(err)}）` }
    }
  }

  async createTask(
    input: Omit<TaskState, 'stateVersion' | 'createdAt' | 'updatedAt' | 'messages'>,
  ): Promise<TaskState> {
    const now = new Date().toISOString()
    this.assertOpen()
    this.db
      .prepare(
        `INSERT INTO coding_tasks
         (id, title, user_request, mode, status, state_version, workspace_root, base_commit,
          worktree_ref, budget_json, usage_json, plan_version, current_checkpoint_id,
          last_error_code, cancel_requested_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.title,
        input.userRequest,
        input.mode,
        input.status,
        input.workspaceRoot,
        input.baseCommit ?? null,
        input.worktreeRef ?? null,
        JSON.stringify(input.budget),
        JSON.stringify(input.usage),
        input.planVersion ?? null,
        input.currentCheckpointId ?? null,
        input.lastErrorCode ?? null,
        input.cancelRequestedAt ?? null,
        now,
        now,
      )
    return this.requireTask(input.id)
  }

  async getTask(taskId: string): Promise<TaskState | undefined> {
    this.assertOpen()
    const row = this.db.prepare(`SELECT * FROM coding_tasks WHERE id = ?`).get(taskId) as
      TaskRow | undefined
    if (!row) return undefined
    return {
      id: row.id,
      title: row.title,
      userRequest: row.user_request,
      mode: parseEnum(TaskModeSchema, row.mode, 'coding_tasks.mode'),
      status: parseEnum(TaskStatusSchema, row.status, 'coding_tasks.status'),
      stateVersion: row.state_version,
      workspaceRoot: row.workspace_root,
      ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
      ...(row.worktree_ref ? { worktreeRef: row.worktree_ref } : {}),
      // 列由本模块自己写入，正常不会解析失败；真失败说明行已损坏，
      // 此时按"新建任务"对齐（默认预算 + 零用量），不会悄悄放大限额。
      budget: parseJsonSchemaOr(row.budget_json, BudgetSchema, DEFAULT_BUDGET),
      usage: parseJson<BudgetUsage>(row.usage_json, createUsage()),
      ...(row.plan_version !== null ? { planVersion: row.plan_version } : {}),
      ...(row.current_checkpoint_id ? { currentCheckpointId: row.current_checkpoint_id } : {}),
      ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
      ...(row.cancel_requested_at ? { cancelRequestedAt: row.cancel_requested_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messages: await this.getMessages(taskId),
    }
  }

  /**
   * 写完立刻读回来的那条记录。
   *
   * 原来这里是 `(await this.getTask(id)) as TaskState`：写库成功但读不回来属于
   * 程序缺陷（库半损坏、连接被关），应该带着 taskId 报错，而不是靠断言把它
   * 伪装成一次成功的写入。
   */
  private async requireTask(taskId: string): Promise<TaskState> {
    const task = await this.getTask(taskId)
    if (!task) {
      throw new AppError('INTERNAL_ERROR', `任务 ${taskId} 写入后读不回来`, {
        details: { taskId },
      })
    }
    return task
  }

  private async requireApproval(id: string): Promise<ApprovalRecord> {
    const approval = await this.getApproval(id)
    if (!approval) {
      throw new AppError('INTERNAL_ERROR', `审批 ${id} 写入后读不回来`, { details: { id } })
    }
    return approval
  }

  async updateTask(
    taskId: string,
    patch: Partial<TaskState>,
    expectedVersion: number,
  ): Promise<TaskState> {
    this.assertOpen()
    const current = await this.getTask(taskId)
    if (!current) throw new Error(`Task not found: ${taskId}`)
    if (current.stateVersion !== expectedVersion) {
      throw new VersionConflictError(taskId, expectedVersion, current.stateVersion)
    }
    if (this.applyUpdate(taskId, patch, current, expectedVersion) === 0) {
      throw new VersionConflictError(
        taskId,
        expectedVersion,
        (await this.getTask(taskId))?.stateVersion ?? -1,
      )
    }
    return this.requireTask(taskId)
  }

  /**
   * 合并 patch 写库，返回受影响行数。
   *
   * `updateTask` 与 `transition` 共用这一条 SQL：状态迁移要在**同一个事务**里
   * 顺便落 `usage` 这类伴随字段，两段各自拼 UPDATE 迟早会漂移成两套字段映射。
   */
  private applyUpdate(
    taskId: string,
    patch: Partial<TaskState>,
    current: TaskState,
    expectedVersion: number,
  ): number {
    const now = new Date().toISOString()
    const result = this.db
      .prepare(
        `UPDATE coding_tasks SET
           title = ?, user_request = ?, mode = ?, status = ?, state_version = state_version + 1,
           workspace_root = ?, base_commit = ?, worktree_ref = ?, budget_json = ?, usage_json = ?,
           plan_version = ?, current_checkpoint_id = ?, last_error_code = ?, cancel_requested_at = ?,
           updated_at = ?
         WHERE id = ? AND state_version = ?`,
      )
      .run(
        patch.title ?? current.title,
        patch.userRequest ?? current.userRequest,
        patch.mode ?? current.mode,
        patch.status ?? current.status,
        patch.workspaceRoot ?? current.workspaceRoot,
        patch.baseCommit ?? current.baseCommit ?? null,
        patch.worktreeRef ?? current.worktreeRef ?? null,
        JSON.stringify(patch.budget ?? current.budget),
        JSON.stringify(patch.usage ?? current.usage),
        patch.planVersion ?? current.planVersion ?? null,
        patch.currentCheckpointId ?? current.currentCheckpointId ?? null,
        patch.lastErrorCode ?? current.lastErrorCode ?? null,
        patch.cancelRequestedAt ?? current.cancelRequestedAt ?? null,
        now,
        taskId,
        expectedVersion,
      )
    return changesOf(result)
  }

  async listTasks(): Promise<TaskState[]> {
    this.assertOpen()
    const rows = this.db.prepare(`SELECT id FROM coding_tasks ORDER BY created_at`).all() as Array<{
      id: string
    }>
    const out: TaskState[] = []
    for (const row of rows) {
      const task = await this.getTask(row.id)
      if (task) out.push(task)
    }
    return out
  }

  /**
   * 原子获取任务租约。SQLite 写事务将竞争者串行化；只有租约不存在、已过期
   * 或当前 owner 重入时才能写入。返回 false 表示另一个 Runtime 仍持有有效租约。
   */
  async acquireTaskLease(
    taskId: string,
    ownerId: string,
    ttlMs: number,
    now = new Date(),
  ): Promise<boolean> {
    this.assertOpen()
    if (!ownerId.trim()) throw new Error('Task lease ownerId must not be empty')
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new Error('Task lease ttlMs must be a positive safe integer')
    }
    const timestamp = now.toISOString()
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString()
    const result = this.db
      .prepare(
        `INSERT INTO task_leases (task_id, owner_id, acquired_at, heartbeat_at, expires_at)
         SELECT id, ?, ?, ?, ? FROM coding_tasks WHERE id = ?
         ON CONFLICT(task_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           acquired_at = CASE
             WHEN task_leases.owner_id = excluded.owner_id
             THEN task_leases.acquired_at
             ELSE excluded.acquired_at
           END,
           heartbeat_at = excluded.heartbeat_at,
           expires_at = excluded.expires_at
         WHERE task_leases.owner_id = excluded.owner_id
            OR task_leases.expires_at <= excluded.heartbeat_at`,
      )
      .run(ownerId, timestamp, timestamp, expiresAt, taskId)
    const changes = changesOf(result)
    if (changes > 0) return true
    const exists = this.db.prepare('SELECT 1 AS present FROM coding_tasks WHERE id = ?').get(taskId)
    if (!exists) throw new Error(`Task not found: ${taskId}`)
    return false
  }

  /** 只允许尚未过期的当前 owner 续约；过期后必须重新竞争获取。 */
  async renewTaskLease(
    taskId: string,
    ownerId: string,
    ttlMs: number,
    now = new Date(),
  ): Promise<boolean> {
    this.assertOpen()
    if (!ownerId.trim()) throw new Error('Task lease ownerId must not be empty')
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new Error('Task lease ttlMs must be a positive safe integer')
    }
    const timestamp = now.toISOString()
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString()
    const result = this.db
      .prepare(
        `UPDATE task_leases
         SET heartbeat_at = ?, expires_at = ?
         WHERE task_id = ? AND owner_id = ? AND expires_at > ?`,
      )
      .run(timestamp, expiresAt, taskId, ownerId, timestamp)
    return changesOf(result) > 0
  }

  /** owner 比对保证旧 Runtime 不会误删新 Runtime 已接管的租约。 */
  async releaseTaskLease(taskId: string, ownerId: string): Promise<boolean> {
    this.assertOpen()
    const result = this.db
      .prepare('DELETE FROM task_leases WHERE task_id = ? AND owner_id = ?')
      .run(taskId, ownerId)
    return changesOf(result) > 0
  }

  async appendEvents(taskId: string, events: readonly TaskEvent[]): Promise<AppendResult> {
    this.assertOpen()
    let maxSeq = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const event of events) {
        this.db
          .prepare(
            `INSERT INTO task_events (task_id, seq, event_type, payload_json, parent_call_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            taskId,
            event.seq,
            event.type,
            JSON.stringify(event.payload ?? {}),
            event.parentCallId ?? null,
            event.timestamp,
          )
        maxSeq = Math.max(maxSeq, event.seq)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return { seq: maxSeq }
  }

  async readEventsSince(taskId: string, seq: number): Promise<TaskEvent[]> {
    this.assertOpen()
    const rows = this.db
      .prepare(`SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq`)
      .all(taskId, seq) as EventRow[]
    return rows.map(toEvent)
  }

  async readAllEvents(taskId: string): Promise<TaskEvent[]> {
    this.assertOpen()
    const rows = this.db
      .prepare(`SELECT * FROM task_events WHERE task_id = ? ORDER BY seq`)
      .all(taskId) as EventRow[]
    return rows.map(toEvent)
  }

  /** 状态转换与事件追加在同一事务里，避免"界面显示已完成、库里仍在执行中"。 */
  async transition(
    taskId: string,
    to: TaskStatus,
    event: TaskEvent,
    expectedVersion: number,
    patch: Partial<TaskState> = {},
  ): Promise<TaskState> {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // 事务内重读：版本号和伴随字段都必须以库里的现状为底，不能用调用方快照
      const current = await this.getTask(taskId)
      if (!current) throw new Error(`Task not found: ${taskId}`)
      if (current.stateVersion !== expectedVersion) {
        throw new VersionConflictError(taskId, expectedVersion, current.stateVersion)
      }
      if (this.applyUpdate(taskId, { ...patch, status: to }, current, expectedVersion) === 0) {
        throw new VersionConflictError(taskId, expectedVersion, current.stateVersion + 1)
      }
      this.db
        .prepare(
          `INSERT INTO task_events (task_id, seq, event_type, payload_json, parent_call_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          event.seq,
          event.type,
          JSON.stringify(event.payload ?? {}),
          event.parentCallId ?? null,
          event.timestamp,
        )
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return this.requireTask(taskId)
  }

  async appendMessages(taskId: string, messages: readonly ModelMessage[]): Promise<void> {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_messages WHERE task_id = ?`)
      .get(taskId) as { max_seq: number }
    let seq = Number(row.max_seq ?? 0)
    for (const message of messages) {
      seq += 1
      this.db
        .prepare(
          `INSERT INTO session_messages (task_id, seq, role, content_json) VALUES (?, ?, ?, ?)`,
        )
        .run(taskId, seq, message.role, JSON.stringify(message))
    }
  }

  async getMessages(taskId: string): Promise<ModelMessage[]> {
    this.assertOpen()
    const rows = this.db
      .prepare(`SELECT role, content_json FROM session_messages WHERE task_id = ? ORDER BY seq`)
      .all(taskId) as Array<{ role: string; content_json: string }>
    return rows.map((row) => {
      const message = parseJsonSchema(row.content_json, ModelMessageSchema)
      if (message === undefined) {
        throw new AppError('INTERNAL_ERROR', `会话消息 JSON 损坏：task ${taskId}`)
      }
      // Zod 的 `.optional()` 推出 `?: T | undefined`，而 `ModelMessage` 用的是 `?: T`：
      // 在赋值处把"没值"折叠成"没有这个键"，两种写法才不冲突。
      const { toolCallId, name, ...rest } = message
      return {
        ...rest,
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(name !== undefined ? { name } : {}),
      }
    })
  }

  async replaceMessages(taskId: string, messages: readonly ModelMessage[]): Promise<void> {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`DELETE FROM session_messages WHERE task_id = ?`).run(taskId)
      let seq = 0
      for (const message of messages) {
        seq += 1
        this.db
          .prepare(
            `INSERT INTO session_messages (task_id, seq, role, content_json) VALUES (?, ?, ?, ?)`,
          )
          .run(taskId, seq, message.role, JSON.stringify(message))
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  async saveCheckpoint(checkpoint: Checkpoint): Promise<void> {
    this.assertOpen()
    this.db
      .prepare(
        `INSERT OR REPLACE INTO task_checkpoints
         (id, task_id, version, status, plan_json, completed_steps_json, changed_files_json,
          context_summary_json, workspace_snapshot_ref, message_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        checkpoint.id,
        checkpoint.taskId,
        checkpoint.version,
        checkpoint.status,
        checkpoint.plan ? JSON.stringify(checkpoint.plan) : null,
        JSON.stringify(checkpoint.completedStepIds),
        JSON.stringify(checkpoint.changedFiles),
        checkpoint.contextSummary ?? null,
        checkpoint.workspaceSnapshotRef ?? null,
        checkpoint.messageCount,
        checkpoint.createdAt,
      )
  }

  async latestCheckpoint(taskId: string): Promise<Checkpoint | undefined> {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT * FROM task_checkpoints WHERE task_id = ? ORDER BY version DESC LIMIT 1`)
      .get(taskId) as CheckpointRow | undefined
    return row ? toCheckpoint(row) : undefined
  }

  async createApproval(approval: ApprovalRecord): Promise<void> {
    this.assertOpen()
    this.db
      .prepare(
        `INSERT INTO approvals
         (id, task_id, tool_call_id, tool_name, request_summary, parameter_hash, policy_version,
          status, requested_at, expires_at, decided_by, decided_at, decision_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        approval.id,
        approval.taskId,
        approval.toolCallId ?? null,
        approval.toolName,
        approval.requestSummary,
        approval.parameterHash,
        approval.policyVersion,
        approval.status,
        approval.requestedAt,
        approval.expiresAt,
        approval.decidedBy ?? null,
        approval.decidedAt ?? null,
        approval.decisionReason ?? null,
      )
  }

  async getApproval(id: string): Promise<ApprovalRecord | undefined> {
    this.assertOpen()
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as
      ApprovalRow | undefined
    return row ? toApproval(row) : undefined
  }

  async findPendingApproval(
    taskId: string,
    parameterHash: string,
  ): Promise<ApprovalRecord | undefined> {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT * FROM approvals WHERE task_id = ? AND parameter_hash = ? AND status = 'pending' LIMIT 1`,
      )
      .get(taskId, parameterHash) as ApprovalRow | undefined
    return row ? toApproval(row) : undefined
  }

  async decideApproval(
    id: string,
    decision: 'allowed' | 'denied',
    by: string,
    reason?: string,
  ): Promise<ApprovalRecord> {
    this.assertOpen()
    const now = new Date().toISOString()
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?, decision_reason = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(decision, by, now, reason ?? null, id)
    if (changesOf(result) === 0) {
      const existing = await this.getApproval(id)
      if (!existing) throw new Error(`Approval not found: ${id}`)
      throw new Error(
        `Approval ${id} already decided (${existing.status}); approvals are single-use`,
      )
    }
    return this.requireApproval(id)
  }

  async expireApprovals(now: Date): Promise<number> {
    this.assertOpen()
    const result = this.db
      .prepare(
        `UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`,
      )
      .run(now.toISOString())
    return changesOf(result)
  }

  async startToolCall(record: ToolCallRecord): Promise<void> {
    this.assertOpen()
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tool_calls
         (id, task_id, tool_name, input_hash, idempotency_key, idempotency, status, started_at,
          finished_at, duration_ms, error_code, retry_count, result_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.taskId,
        record.toolName,
        record.inputHash,
        record.idempotencyKey,
        record.idempotency,
        record.status,
        record.startedAt,
        record.finishedAt ?? null,
        record.durationMs ?? null,
        record.errorCode ?? null,
        record.retryCount,
        record.resultRef ?? null,
      )
  }

  async finishToolCall(
    id: string,
    patch: Partial<
      Pick<ToolCallRecord, 'status' | 'finishedAt' | 'durationMs' | 'errorCode' | 'resultRef'>
    >,
  ): Promise<void> {
    this.assertOpen()
    this.db
      .prepare(
        `UPDATE tool_calls SET
           status = COALESCE(?, status),
           finished_at = COALESCE(?, finished_at),
           duration_ms = COALESCE(?, duration_ms),
           error_code = COALESCE(?, error_code),
           result_ref = COALESCE(?, result_ref)
         WHERE id = ?`,
      )
      .run(
        patch.status ?? null,
        patch.finishedAt ?? null,
        patch.durationMs ?? null,
        patch.errorCode ?? null,
        patch.resultRef ?? null,
        id,
      )
  }

  async bumpToolCallRetry(id: string): Promise<void> {
    this.assertOpen()
    this.db.prepare(`UPDATE tool_calls SET retry_count = retry_count + 1 WHERE id = ?`).run(id)
  }

  async openToolCalls(taskId: string): Promise<ToolCallRecord[]> {
    this.assertOpen()
    const rows = this.db
      .prepare(`SELECT * FROM tool_calls WHERE task_id = ? AND status = 'started'`)
      .all(taskId) as ToolCallRow[]
    return rows.map(toToolCall)
  }

  async createArtifact(artifact: ArtifactRecord): Promise<void> {
    this.assertOpen()
    this.db
      .prepare(
        `INSERT OR REPLACE INTO task_artifacts (id, task_id, kind, uri, sha256, size_bytes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifact.id,
        artifact.taskId,
        artifact.kind,
        artifact.uri,
        artifact.sha256,
        artifact.sizeBytes,
        artifact.metadata ? JSON.stringify(artifact.metadata) : null,
        artifact.createdAt,
      )
  }

  async listArtifacts(taskId: string): Promise<ArtifactRecord[]> {
    this.assertOpen()
    const rows = this.db
      .prepare(`SELECT * FROM task_artifacts WHERE task_id = ? ORDER BY created_at`)
      .all(taskId) as ArtifactRow[]
    return rows.map(toArtifact)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('SqliteStore is closed')
  }
}

/* ------------------------------------------------------------------ *
 * 工厂与行映射
 * ------------------------------------------------------------------ */

export interface CreateStoreResult {
  store: Store
  /** SQLite 不可用时的降级说明（不为 undefined 时表示已回落）。 */
  degradedReason?: string
}

/**
 * 创建 store。SQLite 不可用时回落到内存实现并显式说明 ——
 * 静默降级会让"以为持久化了、其实没有"变成一次数据丢失事故。
 */
export async function createStore(options?: { sqliteFile?: string }): Promise<CreateStoreResult> {
  if (!options?.sqliteFile) return { store: new MemoryStore() }
  const opened = await SqliteStore.open(options.sqliteFile)
  if (opened.store) return { store: opened.store }
  return {
    store: new MemoryStore(),
    degradedReason: `已回落内存 store（本次会话不持久化）：${opened.reason ?? '未知原因'}`,
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function changesOf(result: unknown): number {
  if (typeof result === 'object' && result !== null && 'changes' in result) {
    return Number(result.changes ?? 1)
  }
  // 老版本 StatementSync.run() 返回 undefined，视为成功
  return 1
}

/**
 * 解析 JSON 列，调用方声明形状。
 *
 * 只用于"本模块自己写、自己读，且形状无关紧要"的列（事件载荷、用量快照、元信息）。
 * 需要结构保证的列请用 `parseJsonSchema` / `parseJsonSchemaOr`：`as T` 只是让编译器
 * 闭嘴，解析出来的东西可以是任意形状。
 */
function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

/** 按 schema 解析 JSON 列；不合法返回 undefined（用于"这一列可空"的字段）。 */
function parseJsonSchema<S extends z.ZodType>(text: string, schema: S): z.infer<S> | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const parsed = schema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/** 按 schema 解析 JSON 列；不合法时回退（用于"必须有值"的列，避免半份数据）。 */
function parseJsonSchemaOr<S extends z.ZodType>(
  text: string,
  schema: S,
  fallback: z.infer<S>,
): z.infer<S> {
  return parseJsonSchema(text, schema) ?? fallback
}

/* ------------------------------------------------------------------ *
 * 行类型
 *
 * `node:sqlite` 的 `StatementSync.get()` / `.all()` 返回 `Record<string, unknown>`，
 * 之前整份映射层都用 `String(row.x)` 硬转：一旦列类型与预期不符（迁移漏加列、
 * 以后换 JSON 列），得到的是 `[object Object]` 这种"看起来有值"的脏数据，而不是
 * 立刻暴露的错误。这里按建表语句把每张表的行形状写清楚，映射层直接读字段。
 * ------------------------------------------------------------------ */

interface TaskRow {
  id: string
  title: string
  user_request: string
  mode: string
  status: string
  state_version: number
  workspace_root: string
  base_commit: string | null
  worktree_ref: string | null
  budget_json: string
  usage_json: string
  plan_version: number | null
  current_checkpoint_id: string | null
  last_error_code: string | null
  cancel_requested_at: string | null
  created_at: string
  updated_at: string
}

interface EventRow {
  /** AUTOINCREMENT 主键：只在 `eventId` 兜底里用得到。 */
  id: number
  task_id: string
  seq: number
  event_type: string
  payload_json: string
  parent_call_id: string | null
  created_at: string
}

interface CheckpointRow {
  id: string
  task_id: string
  version: number
  status: string
  plan_json: string | null
  completed_steps_json: string
  changed_files_json: string
  context_summary_json: string | null
  workspace_snapshot_ref: string | null
  message_count: number
  created_at: string
}

interface ApprovalRow {
  id: string
  task_id: string
  tool_call_id: string | null
  tool_name: string
  request_summary: string
  parameter_hash: string
  policy_version: string
  status: string
  requested_at: string
  expires_at: string
  decided_by: string | null
  decided_at: string | null
  decision_reason: string | null
}

interface ToolCallRow {
  id: string
  task_id: string
  tool_name: string
  input_hash: string
  idempotency_key: string
  idempotency: string
  status: string
  started_at: string
  finished_at: string | null
  duration_ms: number | null
  error_code: string | null
  retry_count: number
  result_ref: string | null
}

interface ArtifactRow {
  id: string
  task_id: string
  kind: string
  uri: string
  sha256: string
  size_bytes: number
  metadata_json: string | null
  created_at: string
}

function toEvent(row: EventRow): TaskEvent {
  return {
    eventId: String(row.id),
    taskId: row.task_id,
    seq: row.seq,
    type: row.event_type,
    timestamp: row.created_at,
    payload: parseJson(row.payload_json, {}),
    parentCallId: row.parent_call_id,
  }
}

function toCheckpoint(row: CheckpointRow): Checkpoint {
  // 计划解析不出来就当作"没存计划"，而不是塞一个空对象冒充合法计划 ——
  // 空对象会让下游以为计划存在却没有步骤，诊断信息反而更差。
  const plan = row.plan_json ? parseJsonSchema(row.plan_json, ExecutionPlanSchema) : undefined
  return {
    id: row.id,
    taskId: row.task_id,
    version: row.version,
    status: parseEnum(TaskStatusSchema, row.status, 'checkpoints.status'),
    ...(plan ? { plan } : {}),
    completedStepIds: parseJson<string[]>(row.completed_steps_json, []),
    changedFiles: parseJson<string[]>(row.changed_files_json, []),
    ...(row.context_summary_json ? { contextSummary: row.context_summary_json } : {}),
    ...(row.workspace_snapshot_ref ? { workspaceSnapshotRef: row.workspace_snapshot_ref } : {}),
    messageCount: row.message_count,
    createdAt: row.created_at,
  }
}

function toApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    ...(row.tool_call_id ? { toolCallId: row.tool_call_id } : {}),
    toolName: row.tool_name,
    requestSummary: row.request_summary,
    parameterHash: row.parameter_hash,
    policyVersion: row.policy_version,
    status: parseEnum(ApprovalStatusSchema, row.status, 'approvals.status'),
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
    ...(row.decision_reason ? { decisionReason: row.decision_reason } : {}),
  }
}

function toToolCall(row: ToolCallRow): ToolCallRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    toolName: row.tool_name,
    inputHash: row.input_hash,
    idempotencyKey: row.idempotency_key,
    idempotency: parseEnum(ToolIdempotencySchema, row.idempotency, 'tool_calls.idempotency'),
    status: parseEnum(ToolCallStatusSchema, row.status, 'tool_calls.status'),
    startedAt: row.started_at,
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    ...(row.duration_ms !== null ? { durationMs: row.duration_ms } : {}),
    ...(row.error_code ? { errorCode: row.error_code } : {}),
    retryCount: row.retry_count,
    ...(row.result_ref ? { resultRef: row.result_ref } : {}),
  }
}

function toArtifact(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    uri: row.uri,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    ...(row.metadata_json
      ? { metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}) }
      : {}),
    createdAt: row.created_at,
  }
}
