import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { DEFAULT_BUDGET, createUsage } from '../../src/shared/contracts'
import type { TaskEvent } from '../../src/shared/contracts'
import { MemoryStore } from '../../src/store/memory'
import { SqliteStore } from '../../src/store/sqlite'
import type { ApprovalRecord, Store } from '../../src/store/types'
import { createTempWorkspace } from '../helpers'

interface StoreCase {
  name: string
  open(root: string): Promise<Store>
}

const storeCases: StoreCase[] = [
  {
    name: 'MemoryStore',
    open: async () => new MemoryStore(),
  },
  {
    name: 'SqliteStore',
    open: async (root) => {
      const opened = await SqliteStore.open(path.join(root, 'state.sqlite'))
      if (!opened.store) throw new Error(opened.reason)
      return opened.store
    },
  },
]

async function createTask(store: Store, id: string) {
  return store.createTask({
    id,
    title: id,
    userRequest: 'private request body',
    mode: 'edit',
    status: 'queued',
    workspaceRoot: 'D:/workspace',
    budget: { ...DEFAULT_BUDGET },
    usage: createUsage(0),
  })
}

function event(taskId: string, seq: number): TaskEvent {
  return {
    eventId: taskId + ':' + seq,
    taskId,
    seq,
    type: 'task.status_changed',
    timestamp: new Date().toISOString(),
    payload: { status: 'running', index: seq },
    parentCallId: null,
  }
}

function approval(
  id: string,
  taskId: string,
  status: ApprovalRecord['status'],
  requestedAt: string,
): ApprovalRecord {
  return {
    id,
    taskId,
    toolName: 'command.run',
    requestSummary: 'must not be printed by the queue command',
    parameterHash: id,
    policyVersion: 'v1',
    status,
    requestedAt,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
}

for (const storeCase of storeCases) {
  describe('Store inspection queries · ' + storeCase.name, () => {
    it('lists recent tasks first and applies the limit inside the store', async () => {
      const ws = await createTempWorkspace()
      const store = await storeCase.open(ws.root)
      try {
        const older = await createTask(store, 'task_older')
        await new Promise((resolve) => setTimeout(resolve, 5))
        await createTask(store, 'task_middle')
        await new Promise((resolve) => setTimeout(resolve, 5))
        const newest = await createTask(store, 'task_newest')
        await new Promise((resolve) => setTimeout(resolve, 5))
        await store.updateTask(older.id, { title: 'updated last' }, older.stateVersion)

        expect((await store.listTasks(2)).map((task) => task.id)).toEqual([
          older.id,
          newest.id,
        ])
        expect(await store.listTasks()).toHaveLength(3)
        await expect(store.listTasks(0)).rejects.toThrow(
          'Task limit must be a positive safe integer',
        )
      } finally {
        await store.close()
        await ws.cleanup()
      }
    })

    it('reads only the latest events and returns them in chronological order', async () => {
      const ws = await createTempWorkspace()
      const store = await storeCase.open(ws.root)
      try {
        await createTask(store, 'task_recent_events')
        await store.appendEvents(
          'task_recent_events',
          Array.from({ length: 10 }, (_, index) =>
            event('task_recent_events', index + 1),
          ),
        )
        const recent = await store.readRecentEvents('task_recent_events', 3)
        expect(recent.map((item) => item.seq)).toEqual([8, 9, 10])
        await expect(store.readRecentEvents('task_recent_events', 0)).rejects.toThrow(
          'Event limit must be a positive safe integer',
        )
      } finally {
        await store.close()
        await ws.cleanup()
      }
    })

    it('lists approvals by request time with status filtering and a bounded limit', async () => {
      const ws = await createTempWorkspace()
      const store = await storeCase.open(ws.root)
      try {
        await createTask(store, 'task_approval_list')
        await store.createApproval(
          approval('apr_old', 'task_approval_list', 'pending', '2026-12-01T00:00:00.000Z'),
        )
        await store.createApproval(
          approval('apr_allowed', 'task_approval_list', 'allowed', '2026-12-02T00:00:00.000Z'),
        )
        await store.createApproval(
          approval('apr_new', 'task_approval_list', 'pending', '2026-12-02T01:00:00.000Z'),
        )

        expect((await store.listApprovals('pending')).map((item) => item.id)).toEqual([
          'apr_new',
          'apr_old',
        ])
        expect((await store.listApprovals('pending', 1)).map((item) => item.id)).toEqual([
          'apr_new',
        ])
        await expect(store.listApprovals('pending', 0)).rejects.toThrow(
          'Approval limit must be a positive safe integer',
        )
        expect((await store.listApprovals('allowed')).map((item) => item.id)).toEqual([
          'apr_allowed',
        ])
        expect((await store.listApprovals()).map((item) => item.id)).toEqual([
          'apr_new',
          'apr_allowed',
          'apr_old',
        ])
      } finally {
        await store.close()
        await ws.cleanup()
      }
    })
  })
}
