/**
 * task-write 默认退避：不注入 `sleep` 时也会真的等待冲突重试。
 */

import { describe, expect, it } from 'vitest'

import { updateTaskWithRetry } from '../../src/runtime/task-write'
import { MemoryStore } from '../../src/store/memory'
import { DEFAULT_BUDGET, createUsage } from '../../src/shared/contracts'

describe('runtime/task-write: 默认退避', () => {
  it('连续两次版本冲突后走默认 delay 等待并成功写入', async () => {
    const store = new MemoryStore()
    await store.createTask({
      id: 'task_1',
      title: 't',
      userRequest: 'r',
      mode: 'edit',
      status: 'queued',
      workspaceRoot: 'D:/w',
      budget: { ...DEFAULT_BUDGET },
      usage: createUsage(0),
    })
    const inner = store.updateTask.bind(store)
    let remainingConflicts = 2
    ;(store as unknown as { updateTask: typeof inner }).updateTask = async (
      id,
      patch,
      expected,
    ) => {
      if (remainingConflicts > 0) {
        remainingConflicts -= 1
        const current = await store.getTask(id)
        await inner(id, { lastErrorCode: 'RACE' }, current!.stateVersion)
      }
      return inner(id, patch, expected)
    }

    // 不传 sleep：第二次冲突的退避（backoffMs[1] = 1ms）走默认 delay
    const result = await updateTaskWithRetry(
      store,
      'task_1',
      { status: 'executing' },
      {
        backoffMs: [0, 1, 20],
      },
    )

    expect(result.applied).toBe(true)
    expect(result.conflicts).toBe(2)
    if (result.applied) expect(result.state.status).toBe('executing')
  })
})
