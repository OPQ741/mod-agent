/**
 * 离线异常检测（`src/observability/anomalies.ts`）。
 *
 * 守两件事：
 * 1. 每条规则按预期阈值触发，证据（runId / stepIndex / 计数 / token）准确；
 * 2. 正常运行不误报，旧事件流缺 `argsHash` 时只是跳过依赖参数指纹的规则。
 */

import { describe, expect, it } from 'vitest'

import type { TaskEvent, TaskStatus } from '../../src/shared/contracts'
import { detectAnomalies, DEFAULT_ANOMALY_THRESHOLDS } from '../../src/observability/anomalies'
import { buildTaskTrace, type TaskTrace } from '../../src/observability/trace'

const T0 = Date.parse('2026-12-19T00:00:00.000Z')

interface Log {
  events: TaskEvent[]
  push(type: string, payload: unknown, advanceMs?: number, parentCallId?: string | null): void
}

function createLog(): Log {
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

function traceOf(log: Log, status: TaskStatus = 'completed'): TaskTrace {
  return buildTaskTrace({ id: 'task-1', title: '异常检测', mode: 'edit', status }, log.events)
}

function startRun(log: Log): void {
  log.push('task.started', { from: 'queued' }, 0)
}

function finishRun(log: Log): void {
  log.push('task.status_changed', { from: 'executing', to: 'completed', subtype: 'success' }, 5)
}

function modelStep(log: Log, turn: number, inputTokens: number, outputTokens = 10): void {
  log.push(
    'model.requested',
    { turn, model: 'claude-sonnet', messages: 2, tools: 3, streaming: false },
    10,
  )
  log.push(
    'model.responded',
    {
      turn,
      model: 'claude-sonnet',
      durationMs: 50,
      inputTokens,
      outputTokens,
      toolCalls: 1,
      stopReason: 'tool_use',
      streamed: false,
    },
    50,
  )
}

interface ToolOptions {
  errorCode?: string
  changed?: string
}

function toolCall(
  log: Log,
  callId: string,
  tool: string,
  argsHash: string | undefined,
  options: ToolOptions = {},
): void {
  log.push(
    'tool.started',
    { callId, tool, risk: 'read', ...(argsHash !== undefined ? { argsHash } : {}) },
    5,
  )
  if (options.changed !== undefined) {
    log.push('file.changed', { path: options.changed, additions: 1, deletions: 0 }, 5, callId)
  }
  log.push(
    'tool.completed',
    {
      callId,
      tool,
      status: options.errorCode !== undefined ? 'failed' : 'succeeded',
      durationMs: 10,
      truncated: false,
      ...(options.errorCode !== undefined
        ? { errorCode: options.errorCode, errorMessage: 'boom' }
        : {}),
    },
    10,
  )
}

describe('anomalies · 正常运行不误报', () => {
  it('读文件 → 写文件（有改动）→ 验证通过：检测不到任何异常', () => {
    const log = createLog()
    startRun(log)
    modelStep(log, 1, 1000, 20)
    toolCall(log, 'c1', 'repo.read_file', 'h1')
    modelStep(log, 2, 1200, 20)
    toolCall(log, 'c2', 'repo.write_file', 'h2', { changed: 'src/a.ts' })
    log.push('validation.started', { checks: ['test'] }, 5)
    log.push('validation.completed', { status: 'passed', passed: 1, failed: 0 }, 30)
    modelStep(log, 3, 1500, 30)
    finishRun(log)

    expect(detectAnomalies(traceOf(log))).toEqual([])
  })
})

describe('anomalies · repeat_call', () => {
  it('同一工具 + 相同入参指纹连续 3 次触发；只连续 2 次不触发', () => {
    const log = createLog()
    startRun(log)
    toolCall(log, 'c1', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    toolCall(log, 'c2', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    toolCall(log, 'c3', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    // 换参数后重新计数，只有 2 次，不该再报
    toolCall(log, 'c4', 'repo.read_file', 'bbbbbbbbbbbbbbbb')
    toolCall(log, 'c5', 'repo.read_file', 'bbbbbbbbbbbbbbbb')
    finishRun(log)

    const anomalies = detectAnomalies(traceOf(log))
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]).toMatchObject({
      code: 'repeat_call',
      runId: 'task-1:run-1',
      attempt: 1,
      stepIndex: 2,
      evidence: {
        tool: 'repo.read_file',
        argsHash: 'aaaaaaaaaaaaaaaa',
        count: 3,
        threshold: DEFAULT_ANOMALY_THRESHOLDS.repeatCall,
      },
    })
  })

  it('模型步夹在工具调用之间不影响连续计数', () => {
    const log = createLog()
    startRun(log)
    modelStep(log, 1, 1000)
    toolCall(log, 'c1', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    modelStep(log, 2, 1100)
    toolCall(log, 'c2', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    toolCall(log, 'c3', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    finishRun(log)

    const repeats = detectAnomalies(traceOf(log)).filter((item) => item.code === 'repeat_call')
    expect(repeats).toHaveLength(1)
    expect(repeats[0]).toMatchObject({
      stepIndex: 4,
      evidence: { tool: 'repo.read_file', count: 3, threshold: 3 },
    })
  })

  it('旧事件流缺 argsHash 时跳过参数指纹规则，不误报', () => {
    const log = createLog()
    startRun(log)
    for (let index = 0; index < 5; index += 1) {
      toolCall(log, `c${index}`, 'repo.read_file', undefined)
    }
    finishRun(log)

    const trace = traceOf(log)
    const toolSteps = trace.runs[0]!.steps.filter((step) => step.type === 'tool')
    expect(toolSteps.every((step) => step.argsHash === undefined)).toBe(true)
    expect(detectAnomalies(trace)).toEqual([])
  })
})

describe('anomalies · search_storm', () => {
  it('同一搜索类工具单段调用 6 次触发；非搜索类工具不触发该规则', () => {
    const searchLog = createLog()
    startRun(searchLog)
    for (let index = 0; index < 6; index += 1) {
      toolCall(searchLog, `s${index}`, 'repo.search_text', `hash-${index}`)
    }
    finishRun(searchLog)

    const anomalies = detectAnomalies(traceOf(searchLog))
    // 连续 6 次搜索没有任何文件变更，同时也会命中 no_progress；这里只锁定 search_storm 的证据
    const storm = anomalies.filter((item) => item.code === 'search_storm')
    expect(storm).toHaveLength(1)
    expect(storm[0]).toMatchObject({
      code: 'search_storm',
      stepIndex: 5,
      evidence: {
        tool: 'repo.search_text',
        calls: 6,
        threshold: DEFAULT_ANOMALY_THRESHOLDS.searchStorm,
      },
    })

    const readLog = createLog()
    startRun(readLog)
    for (let index = 0; index < 5; index += 1) {
      toolCall(readLog, `r${index}`, 'repo.read_file', `hash-${index}`)
    }
    finishRun(readLog)
    expect(detectAnomalies(traceOf(readLog)).some((item) => item.code === 'search_storm')).toBe(
      false,
    )
  })
})

describe('anomalies · error_loop', () => {
  it('相同 errorCode 出现 3 次触发，证据指向第三次的步骤', () => {
    const log = createLog()
    startRun(log)
    toolCall(log, 'e1', 'command.run', 'h1', { errorCode: 'TOOL_TIMEOUT' })
    toolCall(log, 'e2', 'command.run', 'h2', { errorCode: 'FILE_NOT_FOUND' })
    toolCall(log, 'e3', 'command.run', 'h3', { errorCode: 'TOOL_TIMEOUT' })
    toolCall(log, 'e4', 'command.run', 'h4', { errorCode: 'TOOL_TIMEOUT' })
    finishRun(log)

    const anomalies = detectAnomalies(traceOf(log))
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]).toMatchObject({
      code: 'error_loop',
      stepIndex: 3,
      evidence: {
        errorCode: 'TOOL_TIMEOUT',
        tool: 'command.run',
        count: 3,
        threshold: DEFAULT_ANOMALY_THRESHOLDS.errorLoop,
      },
    })
  })
})

describe('anomalies · context_bloat', () => {
  it('inputTokens 连续上涨 4 次且期间无进展 → 触发；期间有文件变更则重新计数', () => {
    const bloat = createLog()
    startRun(bloat)
    for (const [index, tokens] of [1000, 1500, 2000, 2500, 3000].entries()) {
      modelStep(bloat, index + 1, tokens)
    }
    finishRun(bloat)

    const anomalies = detectAnomalies(traceOf(bloat))
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]).toMatchObject({
      code: 'context_bloat',
      stepIndex: 4,
      evidence: {
        fromTokens: 1000,
        toTokens: 3000,
        rises: 4,
        threshold: DEFAULT_ANOMALY_THRESHOLDS.contextBloatRises,
      },
    })

    const withProgress = createLog()
    startRun(withProgress)
    for (const [index, tokens] of [1000, 1500, 2000, 2500].entries()) {
      modelStep(withProgress, index + 1, tokens)
    }
    // 文件变更算有效进展：上下文增长重新从 3000 起算
    toolCall(withProgress, 'w1', 'repo.write_file', 'hw', { changed: 'src/a.ts' })
    for (const [index, tokens] of [3000, 3500, 4000, 4500].entries()) {
      modelStep(withProgress, index + 5, tokens)
    }
    finishRun(withProgress)
    expect(
      detectAnomalies(traceOf(withProgress)).some((item) => item.code === 'context_bloat'),
    ).toBe(false)
  })
})

describe('anomalies · no_progress', () => {
  it('连续 6 步没有文件变更或验证通过触发；中间验证通过则清零', () => {
    const idle = createLog()
    startRun(idle)
    for (let turn = 1; turn <= 6; turn += 1) modelStep(idle, turn, 1000)
    finishRun(idle)

    const anomalies = detectAnomalies(traceOf(idle))
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]).toMatchObject({
      code: 'no_progress',
      stepIndex: 5,
      evidence: { streak: 6, threshold: DEFAULT_ANOMALY_THRESHOLDS.noProgressSteps },
    })

    const progressed = createLog()
    startRun(progressed)
    for (let turn = 1; turn <= 3; turn += 1) modelStep(progressed, turn, 1000)
    progressed.push('validation.started', { checks: ['test'] }, 5)
    progressed.push('validation.completed', { status: 'passed', passed: 1, failed: 0 }, 30)
    for (let turn = 4; turn <= 6; turn += 1) modelStep(progressed, turn, 1000)
    finishRun(progressed)
    expect(detectAnomalies(traceOf(progressed)).some((item) => item.code === 'no_progress')).toBe(
      false,
    )
  })
})

describe('anomalies · budget_burn', () => {
  it('单段 token 总量超过预警阈值触发；阈值可覆盖', () => {
    const log = createLog()
    startRun(log)
    modelStep(log, 1, 150_000, 60_000)
    finishRun(log)
    const trace = traceOf(log)

    const anomalies = detectAnomalies(trace)
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]).toMatchObject({
      code: 'budget_burn',
      stepIndex: 0,
      evidence: {
        totalTokens: 210_000,
        modelCalls: 1,
        threshold: DEFAULT_ANOMALY_THRESHOLDS.budgetBurnTokens,
      },
    })
    expect(detectAnomalies(trace, { budgetBurnTokens: 500_000 })).toEqual([])
  })
})

describe('anomalies · 多段 run', () => {
  it('异常按 attempt 归到各自 run，并按 attempt → stepIndex 排序', () => {
    const log = createLog()
    startRun(log)
    toolCall(log, 'c1', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    toolCall(log, 'c2', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    toolCall(log, 'c3', 'repo.read_file', 'aaaaaaaaaaaaaaaa')
    log.push('task.status_changed', { from: 'executing', to: 'failed' }, 20)

    startRun(log)
    for (let index = 0; index < 6; index += 1) {
      toolCall(log, `s${index}`, 'repo.search_text', `hash-${index}`)
    }
    log.push('task.status_changed', { from: 'executing', to: 'completed' }, 20)

    const trace = traceOf(log, 'completed')
    expect(trace.runs).toHaveLength(2)
    const anomalies = detectAnomalies(trace)
    // run-2 连续 6 次搜索无文件变更，search_storm 与 no_progress 同时命中；排序按 attempt → stepIndex → 规则顺序
    expect(anomalies.map((item) => [item.attempt, item.runId, item.code])).toEqual([
      [1, 'task-1:run-1', 'repeat_call'],
      [2, 'task-1:run-2', 'search_storm'],
      [2, 'task-1:run-2', 'no_progress'],
    ])
    // argsHash 进入 trace 的工具步，供证据与 trace diff 使用
    const firstTool = trace.runs[0]!.steps[0]
    expect(firstTool?.type === 'tool' && firstTool.argsHash).toBe('aaaaaaaaaaaaaaaa')
  })
})
