/**
 * P4（S2 模型与 assistant 段）验收：
 *
 * - §6 model.requested：默认无行（等待心跳接替）；`--verbose` 才打印请求明细；
 * - §6 model.responded：`模型调用 <turn> · <model> · <耗时>`，带工具数补 `· N 个工具调用`；
 *   不出现 `stopReason` 与 token 明细（后者只在终态脚注）；
 * - OUT-FLOW-2：行式适配器默认 50ms delta 合并窗口；
 * - OUT-FLOW-7：行式适配器默认开启等待心跳（5s 首条，此后每 10s；model.responded 清除）。
 */

import { describe, expect, it, vi } from 'vitest'

import { createMemoryIo } from '../../src/cli/io'
import { createRenderer } from '../../src/cli/ui/output/renderers/index'
import type { DriveResult } from '../../src/runtime/driver'
import type { TaskEvent } from '../../src/shared/contracts'

function evt(type: string, payload: unknown): TaskEvent {
  return {
    eventId: `evt_${type}`,
    taskId: 't1',
    seq: 1,
    type,
    timestamp: '2026-12-18T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

function delta(text: string): {
  taskId: string
  type: 'agent.message_delta'
  timestamp: string
  payload: { turn: number; text: string }
} {
  return {
    taskId: 't1',
    type: 'agent.message_delta',
    timestamp: '2026-12-18T00:00:01.000Z',
    payload: { turn: 1, text },
  }
}

const result: DriveResult = {
  exitCode: 0,
  durationMs: 10,
  metrics: { counters: {}, timings: {} },
}

describe('cli/output-model · 模型行（§6 / OUT-WORD-1）', () => {
  it('默认：model.requested 不占行；model.responded 输出中文调用摘要且不暴露 stopReason/token 明细', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io, { mode: 'edit' })
    renderer.onEvent(
      evt('model.requested', {
        turn: 1,
        model: 'm',
        messages: 3,
        tools: 5,
        streaming: true,
      }),
    )
    renderer.onEvent(
      evt('model.responded', {
        turn: 1,
        model: 'm',
        durationMs: 1200,
        inputTokens: 12000,
        outputTokens: 300,
        toolCalls: 2,
        stopReason: 'tool_use',
        streamed: true,
      }),
    )
    renderer.final('t1', result)
    await renderer.flush?.()

    const lines = io.stderrText().trimEnd().split('\n')
    expect(lines[0]).toBe('模型调用 1 · m · 1.2s · 2 个工具调用')
    expect(io.stderrText()).not.toContain('[模型]')
    expect(io.stderrText()).not.toContain('end_turn')
    expect(io.stderrText()).not.toContain('tool_use')
    expect(io.stderrText()).not.toContain('12.0k')
  })

  it('--verbose：model.requested 补请求明细（流式/非流式），responded 仍走中文摘要', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io, { mode: 'edit', verbose: true })
    renderer.onEvent(
      evt('model.requested', {
        turn: 1,
        model: 'm',
        messages: 4,
        tools: 6,
        streaming: false,
      }),
    )
    renderer.onEvent(
      evt('model.responded', {
        turn: 1,
        model: 'm',
        durationMs: 80,
        inputTokens: 100,
        outputTokens: 20,
        toolCalls: 0,
        stopReason: 'end_turn',
        streamed: false,
      }),
    )
    renderer.final('t1', result)
    await renderer.flush?.()

    const lines = io.stderrText().trimEnd().split('\n')
    expect(lines[0]).toBe('模型调用 1 请求：m · 4 条上下文 · 6 个工具 · 非流式')
    expect(lines[1]).toBe('模型调用 1 · m · 0.1s')
  })
})

describe('cli/output-model · 助手段窗口与心跳接线（OUT-FLOW-2/7）', () => {
  it('text 行式适配器：delta 50ms 内合并写出；等待模型 5s 出心跳、每 10s 重复、responded 清除', async () => {
    vi.useFakeTimers()
    try {
      const io = createMemoryIo()
      const renderer = createRenderer('text', io)
      const heartbeats = (): number => io.stderrText().split('等待模型响应').length - 1

      renderer.onTransient?.(delta('你'))
      renderer.onTransient?.(delta('好'))
      expect(io.stdoutText()).toBe('')
      vi.advanceTimersByTime(49)
      expect(io.stdoutText()).toBe('')
      vi.advanceTimersByTime(1)
      expect(io.stdoutText()).toBe('你好')

      renderer.onEvent(
        evt('model.requested', {
          turn: 1,
          model: 'm',
          messages: 1,
          tools: 1,
          streaming: true,
        }),
      )
      vi.advanceTimersByTime(4999)
      expect(heartbeats()).toBe(0)
      vi.advanceTimersByTime(1)
      expect(io.stderrText()).toContain('… 等待模型响应（已 5s，Ctrl-C 取消）')
      expect(heartbeats()).toBe(1)

      vi.advanceTimersByTime(10_000)
      expect(io.stderrText()).toContain('… 等待模型响应（已 15s，Ctrl-C 取消）')
      expect(heartbeats()).toBe(2)

      renderer.onEvent(
        evt('model.responded', {
          turn: 1,
          model: 'm',
          durationMs: 8,
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: 0,
          stopReason: 'end_turn',
          streamed: true,
        }),
      )
      expect(io.stderrText()).toContain('模型调用 1 · m · 0.0s\n')
      vi.advanceTimersByTime(30_000)
      expect(heartbeats()).toBe(2)

      renderer.final('t1', result)
      await renderer.flush?.()
      expect(io.stdoutText()).toBe('你好\n未修改文件\n')
    } finally {
      vi.useRealTimers()
    }
  })
})
