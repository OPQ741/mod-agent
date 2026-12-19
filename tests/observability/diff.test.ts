/**
 * 两次运行的行为对比（`src/observability/diff.ts`）。
 *
 * 守的是「改配置之后到底变了什么」的答案准确：指纹变化、指标增减、工具序列首个分歧、
 * 异常集合增删都能被直接断言。
 */

import { describe, expect, it } from 'vitest'

import type { TaskEvent, TaskStatus } from '../../src/shared/contracts'
import { detectAnomalies } from '../../src/observability/anomalies'
import { diffTaskTraces } from '../../src/observability/diff'
import { buildTaskTrace, type TaskTrace } from '../../src/observability/trace'

const T0 = Date.parse('2026-12-19T00:00:00.000Z')

function createLog(): {
  events: TaskEvent[]
  push(type: string, payload: unknown, advanceMs?: number, parentCallId?: string | null): void
} {
  let seq = 0
  let clock = 0
  const events: TaskEvent[] = []
  return {
    events,
    push(type, payload, advanceMs = 10, parentCallId = null) {
      seq += 1
      clock += advanceMs
      events.push({
        eventId: `task-1:${seq}`,
        taskId: 'task-1',
        seq,
        type,
        timestamp: new Date(T0 + clock).toISOString(),
        payload,
        parentCallId,
      })
    },
  }
}

function traceOf(log: ReturnType<typeof createLog>, status: TaskStatus = 'completed'): TaskTrace {
  return buildTaskTrace({ id: 'task-1', title: 'diff', mode: 'edit', status }, log.events)
}

function withFingerprints(log: ReturnType<typeof createLog>, config: string, prompt: string): void {
  log.push('task.started', { from: 'queued' }, 0)
  log.push('task.environment', { configFingerprint: config, promptVersion: prompt }, 0)
}

function addModel(log: ReturnType<typeof createLog>, turn: number, inputTokens: number): void {
  log.push(
    'model.requested',
    { turn, model: 'claude', messages: 2, tools: 3, streaming: false },
    10,
  )
  log.push(
    'model.responded',
    {
      turn,
      model: 'claude',
      durationMs: 50,
      inputTokens,
      outputTokens: 10,
      toolCalls: 1,
      stopReason: 'tool_use',
      streamed: false,
    },
    50,
  )
}

function addTool(
  log: ReturnType<typeof createLog>,
  callId: string,
  tool: string,
  argsHash: string,
  changed?: string,
): void {
  log.push('tool.started', { callId, tool, risk: 'read', argsHash }, 5)
  if (changed !== undefined) {
    log.push('file.changed', { path: changed, additions: 2, deletions: 1 }, 5, callId)
  }
  log.push(
    'tool.completed',
    { callId, tool, status: 'succeeded', durationMs: 10, truncated: false },
    10,
  )
}

function finish(log: ReturnType<typeof createLog>): void {
  log.push('task.status_changed', { from: 'executing', to: 'completed', subtype: 'success' }, 5)
}

function diffOf(before: TaskTrace, after: TaskTrace) {
  return diffTaskTraces(
    { trace: before, anomalies: detectAnomalies(before) },
    { trace: after, anomalies: detectAnomalies(after) },
  )
}

describe('diff · 相同运行', () => {
  it('同一份事件投影两次：指标零差异、工具序列相同、指纹未变', () => {
    const log = createLog()
    withFingerprints(log, 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb')
    addModel(log, 1, 1000)
    addTool(log, 'c1', 'repo.read_file', 'h1')
    addTool(log, 'c2', 'repo.write_file', 'h2', 'src/a.ts')
    addModel(log, 2, 1300)
    finish(log)
    const trace = traceOf(log)

    const diff = diffOf(trace, trace)
    expect(diff.metrics.steps.delta).toBe(0)
    expect(diff.metrics.inputTokens.delta).toBe(0)
    expect(diff.metrics.anomalies.delta).toBe(0)
    expect(diff.tools.same).toBe(true)
    expect(diff.tools.firstDivergence).toBeUndefined()
    expect(diff.config.configFingerprint).toEqual({
      before: 'aaaaaaaaaaaaaaaa',
      after: 'aaaaaaaaaaaaaaaa',
      changed: false,
    })
    expect(diff.anomalies.added).toEqual([])
    expect(diff.anomalies.removed).toEqual([])
  })
})

describe('diff · 退化对比', () => {
  it('配置/提示词指纹、指标、工具序列与异常集合的差异', () => {
    const beforeLog = createLog()
    withFingerprints(beforeLog, '1111111111111111', 'bbbbbbbbbbbbbbbb')
    addModel(beforeLog, 1, 1000)
    addTool(beforeLog, 'c1', 'repo.read_file', 'h1')
    addTool(beforeLog, 'c2', 'repo.write_file', 'h2', 'src/a.ts')
    addModel(beforeLog, 2, 1300)
    finish(beforeLog)

    const afterLog = createLog()
    withFingerprints(afterLog, '2222222222222222', 'bbbbbbbbbbbbbbbb')
    addModel(afterLog, 1, 1000)
    addTool(afterLog, 'c1', 'repo.read_file', 'h1')
    for (let index = 0; index < 6; index += 1) {
      addTool(afterLog, `s${index}`, 'repo.search_text', `hs-${index}`)
    }
    finish(afterLog)

    const diff = diffOf(traceOf(beforeLog), traceOf(afterLog))

    expect(diff.before.status).toBe('success')
    expect(diff.after.status).toBe('success')
    expect(diff.config.configFingerprint).toEqual({
      before: '1111111111111111',
      after: '2222222222222222',
      changed: true,
    })
    expect(diff.config.promptVersion.changed).toBe(false)

    expect(diff.metrics.toolCalls).toEqual({ before: 2, after: 7, delta: 5 })
    expect(diff.metrics.anomalies.delta).toBeGreaterThan(0)

    expect(diff.tools.same).toBe(false)
    expect(diff.tools.firstDivergence).toEqual({
      index: 1,
      before: 'repo.write_file',
      after: 'repo.search_text',
    })
    expect(diff.tools.counts).toEqual([
      { tool: 'repo.read_file', before: 1, after: 1, delta: 0 },
      { tool: 'repo.search_text', before: 0, after: 6, delta: 6 },
      { tool: 'repo.write_file', before: 1, after: 0, delta: -1 },
    ])

    expect(diff.anomalies.before).toEqual([])
    expect(diff.anomalies.after).toEqual(['no_progress', 'search_storm'])
    expect(diff.anomalies.added).toEqual(['no_progress', 'search_storm'])
    expect(diff.anomalies.removed).toEqual([])
  })

  it('一侧工具序列只是另一侧的前缀：首个分歧指向多出来的那个调用', () => {
    const shortLog = createLog()
    withFingerprints(shortLog, '1111111111111111', 'bbbbbbbbbbbbbbbb')
    addModel(shortLog, 1, 1000)
    addTool(shortLog, 'c1', 'repo.read_file', 'h1')
    finish(shortLog)

    const longLog = createLog()
    withFingerprints(longLog, '1111111111111111', 'bbbbbbbbbbbbbbbb')
    addModel(longLog, 1, 1000)
    addTool(longLog, 'c1', 'repo.read_file', 'h1')
    addTool(longLog, 'c2', 'repo.write_file', 'h2', 'src/a.ts')
    finish(longLog)

    const diff = diffOf(traceOf(shortLog), traceOf(longLog))
    expect(diff.tools.same).toBe(false)
    expect(diff.tools.firstDivergence).toEqual({ index: 1, after: 'repo.write_file' })
  })
})
