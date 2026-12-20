/**
 * P2 兼容基线（OUT-TEST-2 / OUT-TEST-3）：
 *
 * - json / stream-json 的字节输出与改造前一致（键序、缩进、行数），不经投影与队列；
 * - 深度冻结的事件对象经各渲染器后不被修改，text 行式输出与改造前逐字节一致；
 * - TUI 事件通道在 P2 原样转发事件与合成 transient，不产生额外 stdout/stderr。
 */

import { describe, expect, it } from 'vitest'

import { createMemoryIo } from '../../src/cli/io'
import { createRenderer } from '../../src/cli/ui/renderers/index'
import type { TuiFinalInfo, TuiIo } from '../../src/cli/ui/tui'
import type { DriveResult } from '../../src/runtime/driver'
import type { LoopOutcome } from '../../src/runtime/loop/index'
import type { BudgetUsage, TaskEvent } from '../../src/shared/contracts'

function evt(
  type: string,
  payload: unknown,
  eventId: string,
  seq: number,
  taskId = 't1',
): TaskEvent {
  return {
    eventId,
    taskId,
    seq,
    type,
    timestamp: '2026-12-18T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key])
    }
  }
  return value
}

const usage: BudgetUsage = {
  rounds: 1,
  toolCalls: 2,
  costUsd: 0.0123,
  inputTokens: 100,
  outputTokens: 20,
  startedAt: 0,
  repairRounds: 0,
}

const outcome: LoopOutcome = {
  status: 'completed',
  subtype: 'success',
  summary: '完成了',
  turns: 1,
  permissionDenials: [],
  changedFiles: ['src/a.ts'],
}

const result: DriveResult = {
  exitCode: 0,
  outcome,
  durationMs: 10,
  usage,
  metrics: { counters: {}, timings: {} },
}

const inputEvents: TaskEvent[] = [
  evt('task.created', { title: '修复登录', mode: 'edit', workspaceRoot: '/w' }, 'evt_1', 1),
  evt(
    'tool.started',
    { callId: 'c1', tool: 'repo.read_file', detail: 'src/a.ts', risk: 'read' },
    'evt_2',
    2,
  ),
  evt(
    'model.responded',
    {
      turn: 1,
      model: 'm',
      durationMs: 12,
      inputTokens: 100,
      outputTokens: 20,
      toolCalls: 0,
      stopReason: 'end_turn',
      streamed: true,
    },
    'evt_3',
    3,
  ),
  evt('file.changed', { path: 'src/a.ts', additions: 2, deletions: 1 }, 'evt_4', 4),
]

/** 改造前采集的 json 终态对象：字段顺序即冻结基线（OUT-FORMAT-1）。 */
function expectedJsonResult(): Record<string, unknown> {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    task_id: 't1',
    duration_ms: 10,
    num_turns: 1,
    result: '完成了',
    total_cost_usd: 0.0123,
    usage: {
      rounds: 1,
      toolCalls: 2,
      costUsd: 0.0123,
      inputTokens: 100,
      outputTokens: 20,
      startedAt: 0,
      repairRounds: 0,
    },
    changed_files: ['src/a.ts'],
    permission_denials: [],
    metrics: { counters: {}, timings: {} },
  }
}

describe('cli/output-compat · json / stream-json 字节基线（OUT-TEST-2）', () => {
  it('json：过程中静默，终态输出键序冻结的缩进 JSON', () => {
    const io = createMemoryIo()
    const renderer = createRenderer('json', io)
    for (const event of inputEvents) renderer.onEvent(event)
    expect(io.stdoutText()).toBe('')
    expect('onTransient' in renderer).toBe(false)

    renderer.final('t1', result)
    expect(io.stdoutText()).toBe(`${JSON.stringify(expectedJsonResult(), null, 2)}\n`)
    expect(io.stderrText()).toBe('')
  })

  it('stream-json：每持久事件一行原样 JSON，末尾一行无缩进 result，行数 = 事件数 + 1', () => {
    const io = createMemoryIo()
    const renderer = createRenderer('stream-json', io)
    expect('onTransient' in renderer).toBe(false)
    for (const event of inputEvents) renderer.onEvent(event)

    renderer.final('t1', result)
    const expected = [
      ...inputEvents.map((event) => JSON.stringify(event)),
      JSON.stringify(expectedJsonResult()),
    ]
    expect(io.stdoutText()).toBe(`${expected.join('\n')}\n`)
    expect(io.stdoutText().trimEnd().split('\n')).toHaveLength(inputEvents.length + 1)
    expect(io.stderrText()).toBe('')
  })
})

describe('cli/output-compat · 事件守恒与深度冻结（OUT-TEST-3）', () => {
  it('text 行式：深度冻结事件不报错、不被改写；终态结果块与事件基线稳定，用量脚注在 stderr（P3）', async () => {
    const events = deepFreeze(structuredClone(inputEvents))
    const snapshot = JSON.stringify(events)
    const io = createMemoryIo()
    const renderer = createRenderer('text', io)

    for (const event of events) renderer.onEvent(event)
    renderer.onTransient?.({
      taskId: 't1',
      type: 'agent.message_delta',
      timestamp: '2026-12-18T00:00:00.000Z',
      payload: { turn: 1, text: '正文' },
    })
    renderer.onTransient?.({
      taskId: 't1',
      type: 'agent.message_delta',
      timestamp: '2026-12-18T00:00:00.000Z',
      payload: { turn: 1, text: '继续' },
    })
    renderer.final('t1', deepFreeze(structuredClone(result)))
    await renderer.flush?.()

    expect(io.stdoutText()).toBe('正文继续\n修改文件（1 个）：\n  - src/a.ts · +2/-1\n')
    expect(io.stderrText()).toBe(
      [
        '[工具] repo.read_file src/a.ts 开始',
        '[模型] 第 1 轮完成 · 12ms · 输入 100 / 输出 20 · end_turn',
        '[改动] src/a.ts · +2/-1',
        '✓ 完成 · 模型调用 1 · 工具 2 · 输入 100 / 输出 20 tokens · $0.0123 · 0.0s',
        '',
      ].join('\n'),
    )
    expect(JSON.stringify(events)).toBe(snapshot)
  })

  it('TUI 事件通道：原样转发冻结事件与合成 transient，不改写对象', async () => {
    const events = deepFreeze(structuredClone(inputEvents))
    const snapshot = JSON.stringify(events)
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

    for (const event of events) renderer.onEvent(event)
    renderer.onTransient?.({
      taskId: 't1',
      type: 'agent.message_delta',
      timestamp: '2026-12-18T00:00:00.000Z',
      payload: { turn: 1, text: 'hi' },
    })
    renderer.final('t1', deepFreeze(structuredClone(result)))
    await renderer.flush?.()

    expect(seen.slice(0, events.length)).toEqual(events)
    expect(seen[events.length]).toMatchObject({
      eventId: 't1:transient:1',
      taskId: 't1',
      seq: 0,
      type: 'agent.message_delta',
      payload: { turn: 1, text: 'hi' },
      parentCallId: null,
    })
    expect(finalized?.exitCode).toBe(0)
    expect(finalized?.taskId).toBe('t1')
    expect(base.stdoutText()).toBe('')
    expect(base.stderrText()).toBe('')
    expect(JSON.stringify(events)).toBe(snapshot)
  })
})
