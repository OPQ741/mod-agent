/**
 * 行式输出控制器（CLI 输出规范 §7 / §9）：
 *
 * - OUT-TEST-6：并发任务 lane 隔离；
 * - OUT-TEST-7：慢 writer 背压（暂停等待 drain、delta 合并、progress 只留最新、fact 不丢）；
 * - OUT-TEST-10：writer 抛错 / 流 error / 投影异常与畸形载荷均不冒泡到任务；
 * - OUT-TEST-11：等待心跳的时间点与清除；
 * - OUT-FLOW-6：flush 在排空（或降级）前不 resolve。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createMemoryIo,
  type CliIo,
  type CliOutputEvent,
  type CliOutputStream,
} from '../../src/cli/io'
import { createOutputController } from '../../src/cli/ui/output/controller'
import { renderDisplayItem } from '../../src/cli/ui/output/presenters/line'
import type { DisplayItem, RenderedLine } from '../../src/cli/ui/output/presenters/types'
import { createRenderer } from '../../src/cli/ui/output/renderers/index'
import type { DriveResult } from '../../src/runtime/driver'
import type { LoopOutcome } from '../../src/runtime/loop/index'
import { TASK_EVENT_TYPES, type TaskEvent, type TransientUiEvent } from '../../src/shared/contracts'

function evt(type: string, payload: unknown, taskId = 't1'): TaskEvent {
  return {
    eventId: `evt_${type}`,
    taskId,
    seq: 1,
    type,
    timestamp: '2026-12-18T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

function delta(taskId: string, text: string): TransientUiEvent {
  return {
    taskId,
    type: 'agent.message_delta',
    timestamp: '2026-12-18T00:00:01.000Z',
    payload: { turn: 1, text },
  }
}

function outcomeOf(summary: string, changedFiles: string[]): LoopOutcome {
  return {
    status: 'completed',
    subtype: 'success',
    summary,
    turns: 1,
    permissionDenials: [],
    changedFiles,
  }
}

function resultOf(summary: string, changedFiles: string[]): DriveResult {
  return {
    exitCode: 0,
    outcome: outcomeOf(summary, changedFiles),
    durationMs: 10,
    metrics: { counters: {}, timings: {} },
  }
}

const modelRequested = evt('model.requested', {
  turn: 1,
  model: 'm',
  messages: 1,
  tools: 1,
  streaming: false,
})

const modelResponded = evt('model.responded', {
  turn: 1,
  model: 'm',
  durationMs: 8,
  inputTokens: 100,
  outputTokens: 20,
  toolCalls: 0,
  stopReason: 'end_turn',
  streamed: false,
})

interface ScriptedIo extends CliIo {
  readonly writes: Array<{ stream: CliOutputStream; text: string }>
  throwing: boolean
  stdoutText(): string
  stderrText(): string
  saturate(stream: CliOutputStream): void
  emit(stream: CliOutputStream, event: CliOutputEvent): void
  listenerCount(stream: CliOutputStream, event: CliOutputEvent): number
  totalListeners(): number
}

function createScriptedIo(): ScriptedIo {
  const writes: Array<{ stream: CliOutputStream; text: string }> = []
  const listeners = new Map<string, Set<() => void>>()
  let saturated: CliOutputStream | undefined
  const key = (stream: CliOutputStream, event: CliOutputEvent): string => `${stream}:${event}`
  const write = (stream: CliOutputStream, text: string): boolean => {
    if (io.throwing) throw new Error('EPIPE')
    writes.push({ stream, text })
    return saturated !== stream
  }
  const io: ScriptedIo = {
    isTty: false,
    throwing: false,
    writes,
    out: (text) => {
      write('stdout', text)
    },
    err: (text) => {
      write('stderr', text)
    },
    writeOut: (text) => write('stdout', text),
    writeErr: (text) => write('stderr', text),
    onOutputEvent: (stream, event, listener) => {
      const k = key(stream, event)
      let set = listeners.get(k)
      if (!set) {
        set = new Set()
        listeners.set(k, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    async ask() {
      return null
    },
    close() {},
    stdoutText: () =>
      writes
        .filter((entry) => entry.stream === 'stdout')
        .map((entry) => entry.text)
        .join(''),
    stderrText: () =>
      writes
        .filter((entry) => entry.stream === 'stderr')
        .map((entry) => entry.text)
        .join(''),
    saturate: (stream) => {
      saturated = stream
    },
    emit: (stream, event) => {
      if (event === 'drain' && saturated === stream) saturated = undefined
      const set = listeners.get(key(stream, event))
      if (!set) return
      for (const listener of [...set]) listener()
    },
    listenerCount: (stream, event) => listeners.get(key(stream, event))?.size ?? 0,
    totalListeners: () => {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
  return io
}

function renderWithProgress(item: DisplayItem): RenderedLine | readonly RenderedLine[] | undefined {
  if (item.kind === 'tool-progress') return { stream: 'err', text: `P:${item.text}\n` }
  return renderDisplayItem(item)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('cli/output · 并发任务隔离（OUT-TEST-6）', () => {
  it('两个任务交错：流式标记、终态与顺序互不串，final 之后的迟到事件被忽略', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io)

    renderer.onTransient?.(delta('A', 'A-stream'))
    renderer.onEvent(
      evt(
        'tool.started',
        { callId: 'c1', tool: 'repo.read_file', detail: 'b-only', risk: 'read' },
        'B',
      ),
    )
    renderer.onEvent(
      evt(
        'tool.started',
        { callId: 'c2', tool: 'repo.read_file', detail: 'a-only', risk: 'read' },
        'A',
      ),
    )
    renderer.final('A', resultOf('A-answer', ['a.ts']))
    renderer.onEvent(
      evt(
        'tool.started',
        { callId: 'c3', tool: 'repo.read_file', detail: 'late-a', risk: 'read' },
        'A',
      ),
    )
    renderer.onEvent(
      evt(
        'tool.completed',
        {
          callId: 'c1',
          tool: 'repo.read_file',
          status: 'succeeded',
          durationMs: 5,
          detail: 'b-only',
          truncated: false,
        },
        'B',
      ),
    )
    renderer.final('B', resultOf('B-answer', ['b.ts']))
    await renderer.flush?.()

    // A 有流式正文 → 不复读 summary；B 没有流式正文 → 正常输出 summary（lane 状态互不串）。
    expect(io.stdoutText()).toBe(
      [
        'A-stream',
        '修改文件（1 个）：',
        '  - a.ts',
        'B-answer',
        '修改文件（1 个）：',
        '  - b.ts',
        '',
      ].join('\n'),
    )
    expect(io.stdoutText()).not.toContain('A-answer')
    // A 的终态脚注在 final('A') 时立刻写到 stderr；随后才是 B 的工具完成行与 B 的脚注。
    expect(io.stderrText()).toBe(
      [
        '[工具] repo.read_file b-only 开始',
        '[工具] repo.read_file a-only 开始',
        '✓ 完成 · 0.0s',
        '[工具] repo.read_file succeeded · 5ms',
        '✓ 完成 · 0.0s',
        '',
      ].join('\n'),
    )
    expect(io.stderrText()).not.toContain('late-a')
  })
})

describe('cli/output · 慢 writer 背压（OUT-TEST-7 / OUT-FLOW-6）', () => {
  it('暂停期间继续入队：delta 合并、progress 只留最新、fact 不丢，drain 后按序排空', async () => {
    const slowIo = createScriptedIo()
    const slow = createOutputController(slowIo, {
      deltaFlushMs: 0,
      heartbeat: false,
      renderItem: renderWithProgress,
    })
    const normalIo = createMemoryIo()
    const normal = createOutputController(normalIo, {
      deltaFlushMs: 0,
      heartbeat: false,
      renderItem: renderWithProgress,
    })

    const feed = (controller: typeof slow): void => {
      controller.onTransient(delta('t1', 'a'))
      controller.onTransient(delta('t1', 'b'))
      controller.onTransient(delta('t1', 'c'))
      controller.onEvent(
        evt('tool.progress', { callId: 'c1', tool: 'command.run', stream: 'stdout', text: 'one' }),
      )
      controller.onEvent(
        evt('tool.progress', { callId: 'c1', tool: 'command.run', stream: 'stdout', text: 'two' }),
      )
      controller.onEvent(
        evt('tool.started', {
          callId: 'c1',
          tool: 'repo.read_file',
          detail: 'src/a.ts',
          risk: 'read',
        }),
      )
      controller.onEvent(
        evt('tool.completed', {
          callId: 'c1',
          tool: 'repo.read_file',
          status: 'succeeded',
          durationMs: 5,
          truncated: false,
        }),
      )
      controller.final('t1', resultOf('完成了', ['src/a.ts']))
    }

    slowIo.saturate('stdout')
    feed(slow)
    const writesWhilePaused = [...slowIo.writes]
    expect(writesWhilePaused).toEqual([{ stream: 'stdout', text: 'a' }])
    expect(slowIo.stderrText()).toBe('')
    expect(slow.diagnostics()).toEqual({ projectionErrors: 0, degraded: false, paused: true })

    let resolved = false
    const pending = slow.flush().then(() => {
      resolved = true
    })
    await Promise.resolve()
    expect(resolved).toBe(false)

    slowIo.emit('stdout', 'drain')
    await pending
    expect(resolved).toBe(true)
    expect(slow.diagnostics()).toEqual({ projectionErrors: 0, degraded: false, paused: false })
    expect(slowIo.totalListeners()).toBe(0)

    // 慢 writer 下 'b' + 'c' 合并成一次写入；progress 只保留最新的 'two'；fact 与 final 未丢。
    expect(slowIo.writes.some((entry) => entry.stream === 'stdout' && entry.text === 'bc')).toBe(
      true,
    )
    expect(slowIo.stderrText()).not.toContain('P:one')
    expect(slowIo.stderrText()).toContain('P:two\n')
    const progressAt = slowIo.stderrText().indexOf('P:two')
    const startedAt = slowIo.stderrText().indexOf('[工具] repo.read_file src/a.ts 开始\n')
    const completedAt = slowIo.stderrText().indexOf('[工具] repo.read_file succeeded · 5ms\n')
    expect(progressAt).toBeGreaterThanOrEqual(0)
    expect(startedAt).toBeGreaterThan(progressAt)
    expect(completedAt).toBeGreaterThan(startedAt)

    feed(normal)
    await normal.flush()
    // 合并只改变写入分块，不改变 stdout 的最终字节与结论。
    expect(slowIo.stdoutText()).toBe(normalIo.stdoutText())
    expect(normalIo.stdoutText()).toContain('修改文件（1 个）：')
  })

  it('flush 要等 writer 从 paused 恢复才 resolve（即使队列已空）', async () => {
    const io = createScriptedIo()
    const renderer = createRenderer('text', io)
    io.saturate('stderr')
    renderer.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }))
    expect(io.stderrText()).toBe('[工具] repo.read_file 开始\n')
    expect(io.stdoutText()).toBe('')

    renderer.final('t1', resultOf('done', []))
    let resolved = false
    const pending = renderer.flush?.().then(() => {
      resolved = true
    })
    await Promise.resolve()
    expect(resolved).toBe(false)
    expect(io.stdoutText()).toBe('')

    io.emit('stderr', 'drain')
    await pending
    expect(resolved).toBe(true)
    expect(io.stdoutText()).toBe('done\n未修改文件\n')
    expect(io.stderrText()).toContain('✓ 完成 · 0.0s\n')
    expect(io.totalListeners()).toBe(0)
  })
})

describe('cli/output · 故障降级不影响任务（OUT-TEST-10）', () => {
  it('writer 抛错：渲染器不抛、任务结果对象不变、后续事件与 flush 正常收场', async () => {
    const io = createScriptedIo()
    io.throwing = true
    const renderer = createRenderer('text', io)
    const frozenResult = resultOf('完成了', ['src/a.ts'])

    expect(() =>
      renderer.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' })),
    ).not.toThrow()
    expect(() => renderer.onTransient?.(delta('t1', '正文'))).not.toThrow()
    expect(() => renderer.final('t1', frozenResult)).not.toThrow()
    await expect(renderer.flush?.()).resolves.toBeUndefined()
    expect(frozenResult.exitCode).toBe(0)
    expect(frozenResult.outcome?.summary).toBe('完成了')
    expect(io.writes).toEqual([])
    expect(io.totalListeners()).toBe(0)
  })

  it('流 error 事件：置 degraded，后续显示输出丢弃且不抛', async () => {
    const io = createScriptedIo()
    const controller = createOutputController(io, { deltaFlushMs: 0, heartbeat: false })
    controller.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }))
    expect(controller.diagnostics()).toEqual({
      projectionErrors: 0,
      degraded: false,
      paused: false,
    })

    io.emit('stdout', 'error')
    expect(controller.diagnostics().degraded).toBe(true)
    const writesBefore = io.writes.length

    expect(() =>
      controller.onEvent(
        evt('tool.started', { callId: 'c2', tool: 'repo.read_file', risk: 'read' }),
      ),
    ).not.toThrow()
    expect(() => controller.onTransient(delta('t1', '正文'))).not.toThrow()
    await expect(controller.flush()).resolves.toBeUndefined()
    expect(io.writes.length).toBe(writesBefore)
    expect(io.totalListeners()).toBe(0)
  })

  it('投影自身异常：兜底为一条 generic 项并计数，不冒泡', async () => {
    const io = createMemoryIo()
    const controller = createOutputController(io, { deltaFlushMs: 0, heartbeat: false })
    const hostile: TaskEvent = evt('tool.started', {
      callId: 'c1',
      tool: 'repo.read_file',
      risk: 'read',
    })
    Object.defineProperty(hostile, 'payload', {
      get() {
        throw new Error('boom')
      },
    })

    expect(() => controller.onEvent(hostile)).not.toThrow()
    expect(controller.diagnostics().projectionErrors).toBe(1)
    expect(io.stderrText()).toBe('[tool.started] [unavailable]\n')
    await controller.flush()
  })

  it('畸形载荷全事件覆盖：渲染器不抛异常且仍能正常收尾', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io)
    for (const type of TASK_EVENT_TYPES) {
      expect(() => renderer.onEvent(evt(type, null)), type).not.toThrow()
    }
    expect(() => renderer.onEvent(evt('vendor.custom', { x: 1 }))).not.toThrow()
    renderer.final('t1', {
      exitCode: 1,
      durationMs: 1,
      metrics: { counters: {}, timings: {} },
    })
    await expect(renderer.flush?.()).resolves.toBeUndefined()
    expect(io.stderrText()).toContain('[vendor.custom] {"x":1}\n')
  })
})

describe('cli/output · 心跳与 delta 合并窗口（OUT-TEST-11 / OUT-FLOW-2/7）', () => {
  it('模型等待 5s 出首条心跳，之后每 10s 一条；model.responded 后停止', async () => {
    vi.useFakeTimers()
    const io = createMemoryIo()
    const controller = createOutputController(io, { deltaFlushMs: 0 })
    const countHeartbeats = (): number => io.stderrText().split('等待模型响应').length - 1

    controller.onEvent(modelRequested)
    // model.requested 默认不占行，只启动心跳计时。
    expect(io.stderrText()).not.toContain('[模型]')
    vi.advanceTimersByTime(4999)
    expect(countHeartbeats()).toBe(0)
    vi.advanceTimersByTime(1)
    expect(io.stderrText()).toContain('… 等待模型响应（已 5s，Ctrl-C 取消）\n')
    expect(countHeartbeats()).toBe(1)

    vi.advanceTimersByTime(10_000)
    expect(io.stderrText()).toContain('… 等待模型响应（已 15s，Ctrl-C 取消）\n')
    expect(countHeartbeats()).toBe(2)

    controller.onEvent(modelResponded)
    expect(io.stderrText()).toContain('模型调用 1 · m · 0.0s\n')
    vi.advanceTimersByTime(30_000)
    expect(countHeartbeats()).toBe(2)

    controller.final('t1', resultOf('done', []))
    await controller.flush()
  })

  it('tool.started 与 flush 也会清除心跳', async () => {
    vi.useFakeTimers()
    const io = createMemoryIo()
    const controller = createOutputController(io, { deltaFlushMs: 0 })
    const countHeartbeats = (): number => io.stderrText().split('等待模型响应').length - 1

    controller.onEvent(modelRequested)
    vi.advanceTimersByTime(5000)
    expect(countHeartbeats()).toBe(1)
    controller.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }))
    vi.advanceTimersByTime(30_000)
    expect(countHeartbeats()).toBe(1)

    controller.onEvent(modelRequested)
    vi.advanceTimersByTime(5000)
    expect(countHeartbeats()).toBe(2)
    await controller.flush()
    vi.advanceTimersByTime(30_000)
    expect(countHeartbeats()).toBe(2)
  })

  it('deltaFlushMs > 0：窗口内合并写出，下一条非 delta 项入队前先刷出', async () => {
    vi.useFakeTimers()
    const io = createMemoryIo()
    const controller = createOutputController(io, { deltaFlushMs: 50, heartbeat: false })

    controller.onTransient(delta('t1', 'he'))
    controller.onTransient(delta('t1', 'llo'))
    expect(io.stdoutText()).toBe('')
    vi.advanceTimersByTime(50)
    expect(io.stdoutText()).toBe('hello')

    controller.onTransient(delta('t1', '!'))
    controller.onEvent(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }))
    expect(io.stdoutText()).toBe('hello!')
    expect(io.stderrText()).toBe('[工具] repo.read_file 开始\n')
    await controller.flush()
  })
})
