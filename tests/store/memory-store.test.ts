/**
 * MemoryStore 与 SQLite 实现对齐的契约点：审批幂等查询与工具调用重试计数。
 * （SQLite 侧对应用例见 `sqlite-hardening.test.ts`，两套实现语义必须一致。）
 */

import { describe, expect, it } from 'vitest'

import { DEFAULT_BUDGET, createUsage } from '../../src/shared/contracts'
import { MemoryStore } from '../../src/store/memory'
import type { ApprovalRecord } from '../../src/store/types'

async function makeStore(): Promise<MemoryStore> {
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
  return store
}

describe('store/memory: 审批与工具重试计数', () => {
  it('findPendingApproval 只返回同任务同参数 hash 的 pending 审批', async () => {
    const store = await makeStore()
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
    // 返回的是拷贝：外部改它不影响库里的记录
    if (found) found.status = 'denied'
    expect((await store.getApproval('apr_pending'))?.status).toBe('pending')
    expect(await store.findPendingApproval('task_1', 'hash-missing')).toBeUndefined()

    await store.decideApproval('apr_pending', 'denied', 'tester', 'no')
    expect(await store.findPendingApproval('task_1', 'hash-a')).toBeUndefined()
  })

  it('bumpToolCallRetry 累加重试计数，未登记的工具调用抛错', async () => {
    const store = await makeStore()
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

    await expect(store.bumpToolCallRetry('call_missing')).rejects.toThrow(
      'Tool call not found: call_missing',
    )
  })
})
