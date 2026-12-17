import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { DEFAULT_BUDGET, createUsage } from '../../src/shared/contracts'
import type { TaskEvent } from '../../src/shared/contracts'
import { MemoryStore } from '../../src/store/memory'
import { SqliteStore } from '../../src/store/sqlite'
import { createTempWorkspace } from '../helpers'

function event(taskId: string, seq: number, payload: Record<string, unknown> = {}): TaskEvent {
  return {
    eventId: `${taskId}:${seq}`,
    taskId,
    seq,
    type: 'task.warning',
    timestamp: new Date().toISOString(),
    payload: { message: `event ${seq}`, ...payload },
    parentCallId: null,
  }
}

async function createTask(store: MemoryStore | SqliteStore, id: string): Promise<void> {
  await store.createTask({
    id,
    title: id,
    userRequest: 'request',
    mode: 'edit',
    status: 'queued',
    workspaceRoot: 'D:/workspace',
    budget: { ...DEFAULT_BUDGET },
    usage: createUsage(0),
  })
}

describe('store event batch atomicity', () => {
  it('MemoryStore validates the entire batch before appending any event', async () => {
    const store = new MemoryStore()
    try {
      await createTask(store, 'task_memory_batch')
      await store.appendEvents('task_memory_batch', [
        event('task_memory_batch', 1),
        event('task_memory_batch', 2),
      ])

      await expect(
        store.appendEvents('task_memory_batch', [
          event('task_memory_batch', 3),
          event('task_memory_batch', 2),
        ]),
      ).rejects.toThrow(/Duplicate event seq 2/u)
      await expect(
        store.appendEvents('task_memory_batch', [
          event('task_memory_batch', 3),
          event('task_memory_batch', 3),
        ]),
      ).rejects.toThrow(/Duplicate event seq 3/u)
      expect((await store.readAllEvents('task_memory_batch')).map((item) => item.seq)).toEqual([
        1, 2,
      ])

      const appended = await store.appendEvents('task_memory_batch', [
        event('task_memory_batch', 3),
      ])
      expect(appended.seq).toBe(3)
    } finally {
      await store.close()
    }
  })

  it('SqliteStore rolls back a whole event batch after an injected write failure', async () => {
    const ws = await createTempWorkspace('mod-sqlite-batch-fault-')
    const file = path.join(ws.root, 'state.sqlite')
    const store = (await SqliteStore.open(file)).store
    const raw = await import('node:sqlite')
    const db = new raw.DatabaseSync(file)
    try {
      expect(store).toBeDefined()
      await createTask(store!, 'task_sqlite_batch')
      db.exec(`
        CREATE TRIGGER reject_second_event
        BEFORE INSERT ON task_events
        WHEN NEW.seq = 2
        BEGIN
          SELECT RAISE(ABORT, 'injected write failure');
        END;
      `)

      await expect(
        store!.appendEvents('task_sqlite_batch', [
          event('task_sqlite_batch', 1),
          event('task_sqlite_batch', 2),
        ]),
      ).rejects.toThrow(/injected write failure/u)
      expect(await store!.readAllEvents('task_sqlite_batch')).toEqual([])

      db.exec('DROP TRIGGER reject_second_event')
      const appended = await store!.appendEvents('task_sqlite_batch', [
        event('task_sqlite_batch', 1),
        event('task_sqlite_batch', 2),
      ])
      expect(appended.seq).toBe(2)
    } finally {
      db.close()
      await store?.close()
      await ws.cleanup()
    }
  })

  it('preserves the original error when SQLite already rolled back the transaction', async () => {
    const ws = await createTempWorkspace('mod-sqlite-rollback-fault-')
    const file = path.join(ws.root, 'state.sqlite')
    const store = (await SqliteStore.open(file)).store
    const raw = await import('node:sqlite')
    const db = new raw.DatabaseSync(file)
    try {
      expect(store).toBeDefined()
      await createTask(store!, 'task_rollback_fault')
      db.exec(`
        CREATE TRIGGER reject_second_event
        BEFORE INSERT ON task_events
        WHEN NEW.seq = 2
        BEGIN
          SELECT RAISE(ROLLBACK, 'injected transaction rollback');
        END;
      `)

      await expect(
        store!.appendEvents('task_rollback_fault', [
          event('task_rollback_fault', 1),
          event('task_rollback_fault', 2),
        ]),
      ).rejects.toThrow(/injected transaction rollback/u)
      expect(await store!.readAllEvents('task_rollback_fault')).toEqual([])
    } finally {
      db.close()
      await store?.close()
      await ws.cleanup()
    }
  })
})
