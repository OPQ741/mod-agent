/**
 * SqliteStore 的失败路径与防御性分支。
 *
 * 共享契约测试（sandbox-store.test.ts 的 storeTests）只跑正常读写；这里专门打
 * 坏库、坏 JSON、坏参数与事务中断，断言它要么给出可读错误，要么按默认值收敛，
 * 而不是把半截状态留在库里。
 */

import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { DEFAULT_BUDGET, createUsage } from '../../src/shared/contracts'
import { AppError } from '../../src/shared/errors'
import { SqliteStore, createStore } from '../../src/store/sqlite'
import type { ApprovalRecord, Checkpoint } from '../../src/store/types'
import { createTempWorkspace } from '../helpers'

async function rawDb(file: string): Promise<{
  exec(sql: string): void
  prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown }
  close(): void
}> {
  const mod = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (file: string) => {
      exec(sql: string): void
      prepare(sql: string): {
        all(...params: unknown[]): unknown[]
        run(...params: unknown[]): unknown
      }
      close(): void
    }
  }
  return new mod.DatabaseSync(file)
}

async function createTaskRow(store: SqliteStore, id = 'task_1'): Promise<void> {
  await store.createTask({
    id,
    title: 't',
    userRequest: 'r',
    mode: 'edit',
    status: 'queued',
    workspaceRoot: 'D:/w',
    budget: { ...DEFAULT_BUDGET },
    usage: createUsage(0),
  })
}

describe('store/sqlite: 失败路径与防御性分支', () => {
  it('库文件打不开时 createStore 回落 MemoryStore，并带出可读的降级原因', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      await ws.write('blocked', 'not a directory')
      const result = await createStore({
        sqliteFile: path.join(ws.root, 'blocked', 'state.sqlite'),
      })
      expect(result.store.kind).toBe('memory')
      expect(result.degradedReason).toContain('已回落内存 store')
      expect(result.degradedReason).toContain('无法打开')
      await result.store.close()
    } finally {
      await ws.cleanup()
    }
  })

  it('迁移中途失败会回滚 schema 变更，关闭失败连接后可重试', async () => {
    const ws = await createTempWorkspace('mod-sqlite-migration-failure-')
    const file = path.join(ws.root, 'state.sqlite')
    const legacy = await rawDb(file)
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at)
      VALUES (1, 'initial-schema', '2026-01-01T00:00:00.000Z');
      CREATE TABLE task_checkpoints (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        plan_json TEXT,
        completed_steps_json TEXT NOT NULL DEFAULT '[]',
        context_summary_json TEXT,
        workspace_snapshot_ref TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, version)
      );
      CREATE TRIGGER reject_migration_record
      BEFORE INSERT ON schema_migrations
      WHEN NEW.version = 2
      BEGIN
        SELECT RAISE(ABORT, 'injected migration failure');
      END;
    `)
    legacy.close()

    try {
      const failed = await SqliteStore.open(file)
      expect(failed.store).toBeUndefined()
      expect(failed.reason).toContain('injected migration failure')

      const inspect = await rawDb(file)
      try {
        const columns = inspect.prepare('PRAGMA table_info(task_checkpoints)').all() as Array<{
          name?: unknown
        }>
        expect(columns.map((column) => String(column.name))).not.toContain('changed_files_json')
        const versions = (
          inspect.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
            version?: unknown
          }>
        ).map((row) => Number(row.version))
        expect(versions).toEqual([1])
        inspect.exec('DROP TRIGGER reject_migration_record')
      } finally {
        inspect.close()
      }

      const recovered = await SqliteStore.open(file)
      expect(recovered.store).toBeDefined()
      expect(recovered.reason).toBeUndefined()
      expect(recovered.store!.schemaVersion()).toBeGreaterThanOrEqual(3)
      await recovered.store!.close()
    } finally {
      await ws.cleanup()
    }
  })

  it('迁移失败时回滚并返回带版本号的可读原因，不抛栈也不留半截迁移记录', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const db = await rawDb(file)
      try {
        db.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          );
          INSERT INTO schema_migrations VALUES (1, 'initial-schema', '2026-01-01T00:00:00.000Z');
          INSERT INTO schema_migrations VALUES (3, 'task-execution-leases', '2026-01-01T00:00:00.000Z');
        `)
      } finally {
        db.close()
      }

      // 迁移 2 要给不存在的 task_checkpoints 补列 → ALTER 失败 → 回滚并带版本号报错
      const opened = await SqliteStore.open(file)
      expect(opened.store).toBeUndefined()
      expect(opened.reason).toMatch(/无法打开/u)
      expect(opened.reason).toMatch(/Schema migration 2 \(task-checkpoints-changed-files\) failed/u)

      const check = await rawDb(file)
      try {
        const rows = check
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .all() as Array<{ version?: unknown }>
        // 失败的迁移不能留下记账记录，否则下次启动会误以为它已经应用
        expect(rows.map((row) => Number(row.version))).toEqual([1, 3])
      } finally {
        check.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('租约 ttl 必须是正安全整数：0 / 负数 / 小数都拒绝', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const store = (await SqliteStore.open(file)).store!
      await createTaskRow(store)
      try {
        await expect(store.acquireTaskLease('task_1', 'owner', 0)).rejects.toThrow(
          /positive safe integer/u,
        )
        await expect(store.acquireTaskLease('task_1', 'owner', -5)).rejects.toThrow(
          /positive safe integer/u,
        )
        await expect(store.renewTaskLease('task_1', 'owner', 1.5)).rejects.toThrow(
          /positive safe integer/u,
        )
        // 参数非法时不能留下租约
        expect(await store.acquireTaskLease('task_1', 'owner', 5_000)).toBe(true)
      } finally {
        await store.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('会话消息 JSON 损坏时 getMessages 抛带 taskId 的 INTERNAL_ERROR', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const store = (await SqliteStore.open(file)).store!
      await createTaskRow(store)
      try {
        await store.appendMessages('task_1', [{ role: 'user', content: 'hi' }])
        const db = await rawDb(file)
        try {
          db.prepare(`UPDATE session_messages SET content_json = '{broken' WHERE task_id = ?`).run(
            'task_1',
          )
        } finally {
          db.close()
        }
        const caught: unknown = await store.getMessages('task_1').then(
          () => undefined,
          (err: unknown) => err,
        )
        expect(caught).toBeInstanceOf(AppError)
        expect((caught as AppError).code).toBe('INTERNAL_ERROR')
        expect((caught as AppError).message).toContain('task_1')
      } finally {
        await store.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('replaceMessages 中途失败会回滚：旧消息不被清空', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const store = (await SqliteStore.open(file)).store!
      await createTaskRow(store)
      try {
        await store.appendMessages('task_1', [{ role: 'user', content: 'keep-me' }])
        const db = await rawDb(file)
        try {
          // 让第二次写入在 INSERT 时立即失败，模拟换写过程中断
          db.exec(`
            CREATE TRIGGER block_session_message_insert
            BEFORE INSERT ON session_messages
            BEGIN
              SELECT RAISE(ABORT, 'injected insert failure');
            END;
          `)
        } finally {
          db.close()
        }
        await expect(
          store.replaceMessages('task_1', [{ role: 'user', content: 'replacement' }]),
        ).rejects.toThrow(/injected insert failure/u)
        const messages = await store.getMessages('task_1')
        expect(messages).toHaveLength(1)
        expect(messages[0]?.content).toBe('keep-me')
      } finally {
        await store.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('findPendingApproval 只返回同任务同参数 hash 的 pending 审批', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const store = (await SqliteStore.open(file)).store!
      await createTaskRow(store)
      try {
        const base: Omit<ApprovalRecord, 'id' | 'taskId' | 'parameterHash' | 'status'> = {
          toolName: 'command.run',
          requestSummary: 'run tests',
          policyVersion: 'v1',
          requestedAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2026-01-01T00:30:00.000Z',
        }
        await store.createApproval({
          ...base,
          id: 'apr_denied',
          taskId: 'task_1',
          parameterHash: 'hash-a',
          status: 'denied',
        })
        await store.createApproval({
          ...base,
          id: 'apr_pending',
          taskId: 'task_1',
          parameterHash: 'hash-a',
          status: 'pending',
        })
        await store.createApproval({
          ...base,
          id: 'apr_other_task',
          taskId: 'task_2',
          parameterHash: 'hash-a',
          status: 'pending',
        })
        await store.createApproval({
          ...base,
          id: 'apr_other_hash',
          taskId: 'task_1',
          parameterHash: 'hash-b',
          status: 'pending',
        })

        const found = await store.findPendingApproval('task_1', 'hash-a')
        expect(found?.id).toBe('apr_pending')
        expect(await store.findPendingApproval('task_1', 'hash-missing')).toBeUndefined()

        await store.decideApproval('apr_pending', 'denied', 'tester', 'no')
        expect(await store.findPendingApproval('task_1', 'hash-a')).toBeUndefined()
      } finally {
        await store.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('bumpToolCallRetry 累加重试计数', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const store = (await SqliteStore.open(file)).store!
      await createTaskRow(store)
      try {
        await store.startToolCall({
          id: 'call_1',
          taskId: 'task_1',
          toolName: 'command.run',
          inputHash: 'ih',
          idempotencyKey: 'ik',
          idempotency: 'non_idempotent',
          status: 'started',
          startedAt: '2026-01-01T00:00:00.000Z',
          retryCount: 0,
        })
        await store.bumpToolCallRetry('call_1')
        await store.bumpToolCallRetry('call_1')
        const open = await store.openToolCalls('task_1')
        expect(open).toHaveLength(1)
        expect(open[0]?.retryCount).toBe(2)
      } finally {
        await store.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('JSON 列被外部写坏时按默认值收敛，而不是让读取整体崩掉', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const store = (await SqliteStore.open(file)).store!
      await createTaskRow(store)
      try {
        const checkpoint: Checkpoint = {
          id: 'cp_1',
          taskId: 'task_1',
          version: 1,
          status: 'executing',
          completedStepIds: ['s1'],
          changedFiles: ['src/a.ts'],
          messageCount: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
        }
        await store.saveCheckpoint(checkpoint)
        const db = await rawDb(file)
        try {
          db.exec(`
            UPDATE coding_tasks
               SET budget_json = '{broken', usage_json = 'not-json'
             WHERE id = 'task_1';
            UPDATE task_checkpoints
               SET plan_json = '{broken', completed_steps_json = '{broken',
                   changed_files_json = '{broken'
             WHERE id = 'cp_1';
          `)
        } finally {
          db.close()
        }

        const task = await store.getTask('task_1')
        expect(task?.id).toBe('task_1')
        expect(task?.budget).toEqual(DEFAULT_BUDGET)
        expect(task?.usage).toMatchObject({ inputTokens: 0, outputTokens: 0 })
        expect((await store.listTasks()).map((t) => t.id)).toEqual(['task_1'])

        const latest = await store.latestCheckpoint('task_1')
        expect(latest?.id).toBe('cp_1')
        // 损坏的可选 JSON 列解析为 undefined / 空数组，而不是抛错
        expect(latest?.plan).toBeUndefined()
        expect(latest?.completedStepIds).toEqual([])
        expect(latest?.changedFiles).toEqual([])
      } finally {
        await store.close()
      }
    } finally {
      await ws.cleanup()
    }
  })
})
