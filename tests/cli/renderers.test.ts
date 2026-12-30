/**
 * 三种输出渲染器的成组行为：写哪条流、是否逐事件输出、终态怎么收尾。
 *
 * `session.ts` 已不再自带格式 if/else，这些约束直接钉在 renderer 边界上。
 */

import { describe, expect, it, vi } from 'vitest'

import { createMemoryIo } from '../../src/cli/io'
import { createRenderer } from '../../src/cli/ui/output/renderers/index'
import type { JsonResult } from '../../src/cli/ui/output/render'
import type { TuiFinalInfo, TuiIo } from '../../src/cli/ui/tui'
import type { DriveResult } from '../../src/runtime/driver'
import type { LoopOutcome } from '../../src/runtime/loop/index'
import type { TaskEvent } from '../../src/shared/contracts'

function evt(type: string, payload: unknown): TaskEvent {
  return {
    eventId: 'evt_1',
    taskId: 't1',
    seq: 1,
    type,
    timestamp: '2026-12-18T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

const outcome: LoopOutcome = {
  status: 'completed',
  subtype: 'success',
  summary: '完成了',
  turns: 1,
  permissionDenials: [],
  changedFiles: ['a.ts'],
}

const result: DriveResult = {
  exitCode: 0,
  outcome,
  durationMs: 10,
  metrics: { counters: {}, timings: {} },
}

describe('cli/renderers · text', () => {
  it('行式输出：事件写 stderr，落库的 agent.message_delta 不重放', () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io)

    renderer.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }))
    renderer.onEvent(evt('agent.message_delta', { turn: 1, text: 'hello' }))

    expect(io.stderrText()).toBe('[工具] repo.read_file 开始\n')
    expect(io.stdoutText()).toBe('')
  })

  it('流式正文走 stdout；50ms 窗口合并写出，终态补换行且不复读 summary', async () => {
    vi.useFakeTimers()
    try {
      const io = createMemoryIo()
      const renderer = createRenderer('text', io)

      renderer.onTransient?.({
        taskId: 't1',
        type: 'agent.message_delta',
        timestamp: '2026-12-18T00:00:00.000Z',
        payload: { turn: 1, text: '正文' },
      })
      // P4 起行式适配器使用 50ms 合并窗口：窗口内不立即写出。
      expect(io.stdoutText()).toBe('')
      vi.advanceTimersByTime(50)
      expect(io.stdoutText()).toBe('正文')

      renderer.final('t1', result)
      expect(io.stdoutText()).toBe('正文\n修改文件（1 个）：\n  - a.ts\n')
      // 终态脚注（结论与用量）按 OUT-CHANNEL-2 写 stderr，stdout 只留结果块。
      expect(io.stderrText()).toBe('✓ 完成 · 0.0s\n')
    } finally {
      vi.useRealTimers()
    }
  })

  it('没有流式正文时终态直接把 summary 打印到 stdout', () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io)

    renderer.final('t1', result)

    expect(io.stdoutText()).toBe('完成了\n修改文件（1 个）：\n  - a.ts\n')
    expect(io.stderrText()).toBe('✓ 完成 · 0.0s\n')
  })

  it('io 带 TUI 事件通道时：事件与临时增量转交 event，收尾交给 final()', () => {
    const base = createMemoryIo()
    const seen: TaskEvent[] = []
    let finalized: TuiFinalInfo | undefined
    const tuiIo: TuiIo = {
      ...base,
      event: (event) => {
        seen.push(event)
      },
      setStatus: () => {},
      setMode: () => {},
      final: (info) => {
        finalized = info
      },
    }
    const renderer = createRenderer('text', tuiIo)

    const started = evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' })
    renderer.onEvent(started)
    renderer.onTransient?.({
      taskId: 't1',
      type: 'agent.message_delta',
      timestamp: '2026-12-18T00:00:00.000Z',
      payload: { turn: 1, text: 'hi' },
    })
    renderer.onTransient?.({
      taskId: 't1',
      type: 'agent.message_delta',
      timestamp: '2026-12-18T00:00:00.000Z',
      payload: { turn: 1, text: '!' },
    })

    expect(seen).toHaveLength(3)
    expect(seen[0]).toEqual(started)
    expect(seen[1]).toMatchObject({
      eventId: 't1:transient:1',
      taskId: 't1',
      seq: 0,
      type: 'agent.message_delta',
      payload: { turn: 1, text: 'hi' },
      parentCallId: null,
    })
    expect(seen[2]?.eventId).toBe('t1:transient:2')
    // TUI 通道不往 stdout/stderr 写行式文案
    expect(base.stdoutText()).toBe('')
    expect(base.stderrText()).toBe('')

    renderer.final('t1', result)
    expect(seen).toHaveLength(3)
    expect(finalized?.exitCode).toBe(0)
    expect(finalized?.durationMs).toBe(10)
    expect(finalized?.outcome?.summary).toBe('完成了')
    expect(base.stdoutText()).toBe('')
  })
})

describe('cli/renderers · json', () => {
  it('过程中不输出事件，终态输出一个带缩进的 JSON 对象', () => {
    const io = createMemoryIo()
    const renderer = createRenderer('json', io)

    renderer.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }))
    expect(io.stdoutText()).toBe('')
    expect('onTransient' in renderer).toBe(false)

    renderer.final('t1', result)
    const text = io.stdoutText()
    expect(text.endsWith('\n')).toBe(true)
    expect(text).toContain('\n  "type": "result"')
    const parsed = JSON.parse(text) as JsonResult
    expect(parsed).toMatchObject({
      type: 'result',
      task_id: 't1',
      is_error: false,
      subtype: 'success',
      result: '完成了',
      changed_files: ['a.ts'],
    })
    expect(io.stderrText()).toBe('')
  })
})

describe('cli/renderers · stream-json', () => {
  it('每个事件一行 JSON，末尾补一行无缩进的 result', () => {
    const io = createMemoryIo()
    const renderer = createRenderer('stream-json', io)

    const started = evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' })
    renderer.onEvent(started)
    expect(io.stdoutText()).toBe(`${JSON.stringify(started)}\n`)

    renderer.final('t1', result)
    const lines = io.stdoutText().trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] ?? '')).toEqual(started)
    const lastLine = lines[1] ?? ''
    expect(lastLine).not.toContain('"type": "result"')
    const last = JSON.parse(lastLine) as JsonResult
    expect(last).toMatchObject({ type: 'result', task_id: 't1', subtype: 'success' })
    expect(io.stderrText()).toBe('')
  })
})
