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
  } as TaskEvent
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

      expect((await store.appendEvents('task_memory_batch', [event('task_memory_batch', 3)])).seq)
        .toBe(3)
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
      expect(
        (await store!.appendEvents('task_sqlite_batch', [
          event('task_sqlite_batch', 1),
          event('task_sqlite_batch', 2),
        ])).seq,
      ).toBe(2)
    } finally {
      db.close()
      await store?.close()
      await ws.cleanup()
    }
  })

  it('preserves SQLITE_FULL instead of masking it with a failed ROLLBACK', async () => {
    const ws = await createTempWorkspace('mod-sqlite-full-')
    const file = path.join(ws.root, 'state.sqlite')
    const store = (await SqliteStore.open(file)).store
    const raw = await import('node:sqlite')
    const db = new raw.DatabaseSync(file)
    try {
      expect(store).toBeDefined()
      await createTask(store!, 'task_disk_full')
      const pageCount = Number(db.prepare('PRAGMA page_count').get().page_count)
      const limited = Number(
        db.prepare(`PRAGMA max_page_count = ${pageCount}`).get().max_page_count,
      )
      expect(limited).toBe(pageCount)

      await expect(
        store!.appendEvents('task_disk_full', [
          event('task_disk_full', 1),
          event('task_disk_full', 2, { oversized: 'x'.repeat(512 * 1024) }),
        ]),
      ).rejects.toThrow(/SQLITE_FULL|database or disk is full/i)
      expect(await store!.readAllEvents('task_disk_full')).toEqual([])
    } finally {
      db.close()
      await store?.close()
      await ws.cleanup()
    }
  })
})
