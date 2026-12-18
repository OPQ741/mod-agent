/**
 * EventSink 的序号游标语义：
 * - `currentSeq` 只在 `commit` 后推进，`reserve` 不推进；
 * - emit 撞上已有 seq（外部写入方占号）时自愈：对齐库里的最大 seq 后重试一次。
 */

import { describe, expect, it } from 'vitest'

import { EventSink } from '../../src/runtime/loop/events'
import { MemoryStore } from '../../src/store/memory'
import { DEFAULT_BUDGET, createUsage, type TaskEvent } from '../../src/shared/contracts'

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

function event(seq: number): TaskEvent {
  return {
    eventId: `task_1:${seq}`,
    taskId: 'task_1',
    seq,
    type: 'task.warning',
    timestamp: '2026-01-01T00:00:00.000Z',
    payload: { code: 'test', message: `existing ${seq}` },
    parentCallId: null,
  }
}

describe('runtime/loop/events: EventSink 游标', () => {
  it('currentSeq 反映当前游标：reserve 与 commit 才推进', async () => {
    const store = await makeStore()
    const sink = new EventSink(store, 'task_1', 0)
    expect(sink.currentSeq).toBe(0)

    const reserved = sink.reserve('tool.started', { callId: 'c1', tool: 'glob', risk: 'read' })
    expect(reserved.seq).toBe(1)
    expect(sink.currentSeq).toBe(0)

    sink.commit(reserved)
    expect(sink.currentSeq).toBe(1)

    // 旧事件（seq 更小）不倒退游标
    sink.commit({ ...reserved, seq: 0 })
    expect(sink.currentSeq).toBe(1)
  })

  it('emit 撞上已被占用的 seq 时对齐库里最大 seq 后重试成功', async () => {
    const store = await makeStore()
    // 模拟另一执行方已经写入了 seq 1..3，而本 sink 的游标还停在 1（库里有空洞 + 重复）
    await store.appendEvents('task_1', [event(1), event(2), event(3)])
    const sink = new EventSink(store, 'task_1', 1)

    const emitted = await sink.emit('tool.started', { callId: 'c1', tool: 'glob', risk: 'read' })

    expect(emitted.seq).toBe(4)
    expect(sink.currentSeq).toBe(4)
    const all = await store.readAllEvents('task_1')
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4])
    expect(all[3]?.type).toBe('tool.started')
  })
})
