/**
 * Agent Trace 投影（`src/observability/trace.ts`）。
 *
 * 守的是「投影是事实的忠实还原」：
 * 1. 事件对（requested/responded、started/completed、required/decided）按 id 配对，
 *    并行乱序也不串步；
 * 2. 审批跨 run 依然回填到发起它的那一步，等待墙钟时间算进汇总；
 * 3. 没收到配对事件、进程中断、缺终态事件都按 incomplete / running 收尾，不丢步；
 * 4. 载荷来自 DB 按 unknown 收窄：坏字段只跳过对应副作用，不打断整条投影。
 */

import { afterEach, describe, expect, it } from 'vitest'

import type { TaskEvent } from '../../src/shared/contracts'
import { buildTaskTrace } from '../../src/observability/trace'
import { final, toolUse } from '../../src/model/scripted'
import { driveTask } from '../../src/runtime/driver'
import { createTempWorkspace, createTestRuntime, settingsWith } from '../helpers'
import type { TempWorkspace } from '../helpers'

const T0 = Date.parse('2026-12-19T00:00:00.000Z')

function at(offsetMs: number): string {
  return new Date(T0 + offsetMs).toISOString()
}

function event(
  seq: number,
  type: string,
  payload: unknown,
  ms: number,
  parentCallId: string | null = null,
): TaskEvent {
  return {
    eventId: `task-1:${seq}`,
    taskId: 'task-1',
    seq,
    type,
    timestamp: at(ms),
    payload,
    parentCallId,
  }
}

describe('trace · 单次成功运行', () => {
  const events: TaskEvent[] = [
    event(1, 'task.created', { title: '修复登录回归', mode: 'edit', workspaceRoot: '/repo' }, 0),
    event(2, 'task.queued', { reason: 'created' }, 0),
    event(3, 'task.started', { from: 'queued' }, 100),
    event(
      4,
      'model.requested',
      { turn: 1, model: 'claude-sonnet', messages: 2, tools: 5, streaming: true },
      200,
    ),
    event(5, 'agent.message_delta', { turn: 1, text: '先看一下' }, 500),
    event(6, 'retry.api', { attempt: 1, maxRetries: 2, retryDelayMs: 100, error: '429' }, 600),
    event(
      7,
      'model.responded',
      {
        turn: 1,
        model: 'claude-sonnet',
        durationMs: 1500,
        inputTokens: 1000,
        outputTokens: 200,
        toolCalls: 1,
        stopReason: 'tool_use',
        streamed: true,
      },
      1700,
    ),
    event(
      8,
      'tool.started',
      { callId: 'call_1', tool: 'repo.write_file', risk: 'workspace_write', detail: 'src/auth.ts' },
      1800,
    ),
    event(
      9,
      'tool.progress',
      { callId: 'call_1', tool: 'repo.write_file', stream: 'stdout', text: 'x' },
      1850,
    ),
    event(
      10,
      'tool.progress',
      { callId: 'call_1', tool: 'repo.write_file', stream: 'stdout', text: 'y' },
      1900,
    ),
    event(
      11,
      'tool.completed',
      {
        callId: 'call_1',
        tool: 'repo.write_file',
        status: 'succeeded',
        durationMs: 120,
        detail: 'src/auth.ts',
        truncated: false,
      },
      1920,
    ),
    event(
      12,
      'file.changed',
      { path: 'src/auth.ts', additions: 3, deletions: 1, diff: '--- a\n+++ b\n' },
      1921,
      'call_1',
    ),
    event(13, 'checkpoint.created', { checkpointId: 'cp_1', version: 1 }, 2000),
    event(
      14,
      'model.requested',
      { turn: 2, model: 'claude-sonnet', messages: 6, tools: 5, streaming: true },
      2100,
    ),
    event(
      15,
      'model.responded',
      {
        turn: 2,
        model: 'claude-sonnet',
        durationMs: 800,
        inputTokens: 1200,
        outputTokens: 150,
        toolCalls: 0,
        stopReason: 'end_turn',
        streamed: true,
      },
      2900,
    ),
    event(16, 'validation.started', { checks: ['typecheck', 'test'] }, 3000),
    event(
      17,
      'validation.completed',
      { status: 'passed', checks: 2, passed: 2, failed: 0, blocked: 0, skipped: 0 },
      4500,
    ),
    event(
      18,
      'task.completed',
      {
        subtype: 'success',
        summary: '已修复',
        validationStatus: 'passed',
        changedFiles: ['src/auth.ts'],
        turns: 2,
        permissionDenials: [],
      },
      4600,
    ),
    event(
      19,
      'task.status_changed',
      { from: 'validating', to: 'completed', subtype: 'success' },
      4605,
    ),
  ]

  const trace = buildTaskTrace(
    { id: 'task-1', title: '修复登录回归', mode: 'edit', status: 'completed' },
    events,
  )

  it('任务级字段与单个 run 的起止、状态', () => {
    expect(trace.taskId).toBe('task-1')
    expect(trace.title).toBe('修复登录回归')
    expect(trace.mode).toBe('edit')
    expect(trace.model).toBe('claude-sonnet')
    expect(trace.runs).toHaveLength(1)

    const run = trace.runs[0]!
    expect(run.runId).toBe('task-1:run-1')
    expect(run.attempt).toBe(1)
    expect(run.model).toBe('claude-sonnet')
    expect(run.startedAt).toBe(at(100))
    expect(run.finishedAt).toBe(at(4605))
    expect(run.durationMs).toBe(4505)
    expect(run.status).toBe('success')
  })

  it('步骤按时间线排列，事件对配成 model / tool / validation / result', () => {
    const run = trace.runs[0]!
    expect(run.steps.map((step) => step.type)).toEqual([
      'model',
      'tool',
      'model',
      'validation',
      'result',
    ])
    expect(run.steps.map((step) => step.index)).toEqual([0, 1, 2, 3, 4])

    const firstModel = run.steps[0]!
    expect(firstModel.type).toBe('model')
    if (firstModel.type !== 'model') throw new Error('expected model step')
    expect(firstModel).toMatchObject({
      status: 'succeeded',
      turn: 1,
      model: 'claude-sonnet',
      messages: 2,
      tools: 5,
      streaming: true,
      durationMs: 1500,
      inputTokens: 1000,
      outputTokens: 200,
      toolCalls: 1,
      stopReason: 'tool_use',
      streamed: true,
      retries: 1,
      outputChars: 4,
    })

    const tool = run.steps[1]!
    expect(tool.type).toBe('tool')
    if (tool.type !== 'tool') throw new Error('expected tool step')
    expect(tool).toMatchObject({
      callId: 'call_1',
      tool: 'repo.write_file',
      risk: 'workspace_write',
      detail: 'src/auth.ts',
      status: 'succeeded',
      durationMs: 120,
      progressChunks: 2,
      truncated: false,
    })
    // diff 文本不进 trace，只留路径与增删行数
    expect(tool.changedFiles).toEqual([{ path: 'src/auth.ts', additions: 3, deletions: 1 }])
    expect(JSON.stringify(tool)).not.toContain('+++ b')

    const secondModel = run.steps[2]!
    if (secondModel.type !== 'model') throw new Error('expected model step')
    expect(secondModel).toMatchObject({
      turn: 2,
      durationMs: 800,
      inputTokens: 1200,
      outputTokens: 150,
      toolCalls: 0,
      retries: 0,
      outputChars: 0,
    })

    const validation = run.steps[3]!
    if (validation.type !== 'validation') throw new Error('expected validation step')
    expect(validation).toMatchObject({
      status: 'passed',
      checks: ['typecheck', 'test'],
      durationMs: 1500,
      passed: 2,
      failed: 0,
      blocked: 0,
      skipped: 0,
    })

    const result = run.steps[4]!
    if (result.type !== 'result') throw new Error('expected result step')
    expect(result).toMatchObject({
      status: 'success',
      subtype: 'success',
      summary: '已修复',
      validationStatus: 'passed',
      changedFiles: ['src/auth.ts'],
      turns: 2,
      durationMs: 4505,
    })
  })

  it('run 汇总与任务总账按步骤聚合', () => {
    const run = trace.runs[0]!
    expect(run.summary).toEqual({
      steps: 5,
      modelCalls: 2,
      toolCalls: 1,
      toolFailures: 0,
      approvalCount: 0,
      approvalWaitMs: 0,
      inputTokens: 2200,
      outputTokens: 350,
      warnings: 0,
      checkpoints: 1,
      changedFiles: 1,
      durationMs: 4505,
    })
    expect(trace.totals).toEqual({
      runs: 1,
      steps: 5,
      modelCalls: 2,
      toolCalls: 1,
      toolFailures: 0,
      inputTokens: 2200,
      outputTokens: 350,
      approvalWaitMs: 0,
      warnings: 0,
      durationMs: 4505,
    })
  })
})

describe('trace · 并行工具与会话收尾', () => {
  it('并行调用乱序完成仍按 callId 配对，未闭合的调用记 incomplete 并计入失败数', () => {
    const events: TaskEvent[] = [
      event(1, 'task.started', { from: 'queued' }, 0),
      event(
        2,
        'tool.started',
        { callId: 'call_a', tool: 'repo.read_file', risk: 'read', detail: 'a.ts' },
        100,
      ),
      event(
        3,
        'tool.started',
        { callId: 'call_b', tool: 'repo.search_text', risk: 'read', detail: 'foo' },
        100,
      ),
      // 缺 callId 的坏载荷：跳过，不产生步骤
      event(4, 'tool.started', { tool: 'broken' }, 110),
      event(
        5,
        'tool.progress',
        { callId: 'call_b', tool: 'repo.search_text', stream: 'stdout', text: 'x' },
        160,
      ),
      event(
        6,
        'tool.completed',
        {
          callId: 'call_b',
          tool: 'repo.search_text',
          status: 'succeeded',
          durationMs: 200,
          truncated: false,
        },
        300,
      ),
      event(
        7,
        'tool.completed',
        {
          callId: 'call_a',
          tool: 'repo.read_file',
          status: 'succeeded',
          durationMs: 300,
          truncated: false,
        },
        400,
      ),
      event(
        8,
        'tool.started',
        { callId: 'call_c', tool: 'command.run', risk: 'command', detail: 'pnpm test' },
        500,
      ),
      // 只有 task.failed、没有后续 status_changed：按草稿收段
      event(9, 'task.failed', { code: 'NO_PROGRESS', message: 'stuck' }, 900),
    ]

    const trace = buildTaskTrace({ id: 'task-1', status: 'failed' }, events)
    const run = trace.runs[0]!
    expect(run.status).toBe('failed')
    expect(run.finishedAt).toBe(at(900))
    expect(run.durationMs).toBe(900)
    expect(run.steps.map((step) => step.type)).toEqual(['tool', 'tool', 'tool', 'result'])

    const first = run.steps[0]!
    if (first.type !== 'tool') throw new Error('expected tool step')
    expect(first).toMatchObject({ callId: 'call_a', status: 'succeeded', durationMs: 300 })
    const second = run.steps[1]!
    if (second.type !== 'tool') throw new Error('expected tool step')
    expect(second).toMatchObject({
      callId: 'call_b',
      status: 'succeeded',
      durationMs: 200,
      progressChunks: 1,
    })
    const third = run.steps[2]!
    if (third.type !== 'tool') throw new Error('expected tool step')
    expect(third).toMatchObject({ callId: 'call_c', status: 'incomplete', progressChunks: 0 })

    const result = run.steps[3]!
    if (result.type !== 'result') throw new Error('expected result step')
    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'NO_PROGRESS',
      errorMessage: 'stuck',
    })

    expect(run.summary.toolCalls).toBe(3)
    expect(run.summary.toolFailures).toBe(1)
    expect(run.summary.steps).toBe(4)
  })
})

describe('trace · 审批跨 run 串联', () => {
  it('审批决定发生在两段 run 之间，仍回填到发起它的那一步并计入等待时长', () => {
    const events: TaskEvent[] = [
      event(1, 'task.created', { title: '改文件', mode: 'edit', workspaceRoot: '/repo' }, 0),
      event(2, 'task.queued', { reason: 'created' }, 0),
      event(3, 'task.started', { from: 'queued' }, 100),
      event(
        4,
        'model.requested',
        { turn: 1, model: 'm', messages: 1, tools: 1, streaming: false },
        200,
      ),
      event(
        5,
        'model.responded',
        {
          turn: 1,
          model: 'm',
          durationMs: 100,
          inputTokens: 10,
          outputTokens: 5,
          toolCalls: 1,
          stopReason: 'tool_use',
          streamed: false,
        },
        300,
      ),
      event(
        6,
        'tool.started',
        { callId: 'call_1', tool: 'repo.write_file', risk: 'workspace_write', detail: 'src/a.ts' },
        400,
      ),
      event(
        7,
        'approval.required',
        {
          approvalId: 'apr_1',
          tool: 'repo.write_file',
          parameterHash: 'h1',
          reason: 'needs approval',
          detail: 'src/a.ts',
          expiresAt: '2026-12-19T00:05:00.000Z',
        },
        410,
      ),
      event(
        8,
        'task.status_changed',
        { from: 'executing', to: 'awaiting_approval', subtype: 'approval_required' },
        420,
      ),
      // 两段 run 之间：人批准 → resume 重新入队
      event(
        9,
        'approval.decided',
        {
          approvalId: 'apr_1',
          tool: 'repo.write_file',
          decision: 'allowed',
          by: 'user',
          parameterHash: 'h1',
        },
        20_420,
      ),
      event(
        10,
        'task.status_changed',
        { from: 'awaiting_approval', to: 'queued', reason: 'resume_requested' },
        20_430,
      ),
      event(11, 'task.queued', { reason: 'resume_requested' }, 20_430),
      event(12, 'task.started', { from: 'queued' }, 20_500),
      event(
        13,
        'model.requested',
        { turn: 2, model: 'm', messages: 2, tools: 1, streaming: false },
        20_600,
      ),
      event(
        14,
        'model.responded',
        {
          turn: 2,
          model: 'm',
          durationMs: 100,
          inputTokens: 20,
          outputTokens: 8,
          toolCalls: 1,
          stopReason: 'tool_use',
          streamed: false,
        },
        20_700,
      ),
      event(
        15,
        'tool.started',
        { callId: 'call_2', tool: 'repo.write_file', risk: 'workspace_write', detail: 'src/a.ts' },
        20_800,
      ),
      event(
        16,
        'tool.completed',
        {
          callId: 'call_2',
          tool: 'repo.write_file',
          status: 'succeeded',
          durationMs: 100,
          detail: 'src/a.ts',
          truncated: false,
        },
        20_900,
      ),
      event(17, 'file.changed', { path: 'src/a.ts', additions: 1, deletions: 0 }, 20_950, 'call_2'),
      event(
        18,
        'task.completed',
        {
          subtype: 'success',
          summary: 'done',
          validationStatus: 'not_run',
          changedFiles: ['src/a.ts'],
          turns: 2,
          permissionDenials: [],
        },
        21_000,
      ),
      event(
        19,
        'task.status_changed',
        { from: 'executing', to: 'completed', subtype: 'success' },
        21_010,
      ),
    ]

    const trace = buildTaskTrace({ id: 'task-1', status: 'completed' }, events)
    expect(trace.runs).toHaveLength(2)

    const first = trace.runs[0]!
    expect(first.runId).toBe('task-1:run-1')
    expect(first.status).toBe('blocked')
    expect(first.startedAt).toBe(at(100))
    expect(first.finishedAt).toBe(at(420))
    expect(first.durationMs).toBe(320)
    expect(first.steps.map((step) => step.type)).toEqual(['model', 'tool', 'approval', 'result'])

    const approval = first.steps[2]!
    if (approval.type !== 'approval') throw new Error('expected approval step')
    expect(approval).toMatchObject({
      approvalId: 'apr_1',
      tool: 'repo.write_file',
      parameterHash: 'h1',
      reason: 'needs approval',
      detail: 'src/a.ts',
      decision: 'allowed',
      decidedBy: 'user',
      decidedAt: at(20_420),
      durationMs: 20_010,
    })
    expect(approval.expiresAt).toBe('2026-12-19T00:05:00.000Z')

    const firstResult = first.steps[3]!
    if (firstResult.type !== 'result') throw new Error('expected result step')
    expect(firstResult).toMatchObject({ status: 'blocked', subtype: 'approval_required' })

    expect(first.summary).toMatchObject({
      steps: 4,
      modelCalls: 1,
      toolCalls: 1,
      toolFailures: 1,
      approvalCount: 1,
      approvalWaitMs: 20_010,
      durationMs: 320,
    })

    const second = trace.runs[1]!
    expect(second.runId).toBe('task-1:run-2')
    expect(second.attempt).toBe(2)
    expect(second.status).toBe('success')
    expect(second.startedAt).toBe(at(20_500))
    expect(second.finishedAt).toBe(at(21_010))
    expect(second.steps.map((step) => step.type)).toEqual(['model', 'tool', 'result'])

    expect(trace.totals).toMatchObject({
      runs: 2,
      steps: 7,
      modelCalls: 2,
      toolCalls: 2,
      toolFailures: 1,
      approvalWaitMs: 20_010,
      inputTokens: 30,
      outputTokens: 13,
    })
  })

  it('审批过期走 approval.expired：decision=expired，等待时长照算', () => {
    const events: TaskEvent[] = [
      event(1, 'task.started', { from: 'queued' }, 0),
      event(2, 'tool.started', { callId: 'call_1', tool: 'command.run', risk: 'command' }, 100),
      event(
        3,
        'approval.required',
        {
          approvalId: 'apr_2',
          tool: 'command.run',
          parameterHash: 'h2',
          reason: 'run test',
          expiresAt: at(610),
        },
        100,
      ),
      event(
        4,
        'task.status_changed',
        { from: 'executing', to: 'awaiting_approval', subtype: 'approval_required' },
        110,
      ),
      event(
        5,
        'approval.expired',
        { approvalId: 'apr_2', tool: 'command.run', expiresAt: at(610) },
        610,
      ),
    ]

    const trace = buildTaskTrace({ id: 'task-1', status: 'awaiting_approval' }, events)
    const run = trace.runs[0]!
    const approval = run.steps.find((step) => step.type === 'approval')
    if (approval?.type !== 'approval') throw new Error('expected approval step')
    expect(approval.decision).toBe('expired')
    expect(approval.durationMs).toBe(510)
    expect(run.summary.approvalWaitMs).toBe(510)
    expect(run.status).toBe('blocked')
  })
})

describe('trace · 重试、告警与中断', () => {
  it('非流式退避事件在 responded 之后补发也计入本次模型步；未响应的模型步按 incomplete 收尾', () => {
    const events: TaskEvent[] = [
      event(1, 'task.started', { from: 'queued' }, 0),
      event(
        2,
        'model.requested',
        { turn: 1, model: 'm', messages: 1, tools: 3, streaming: false },
        100,
      ),
      event(
        3,
        'model.responded',
        {
          turn: 1,
          model: 'm',
          durationMs: 400,
          inputTokens: 50,
          outputTokens: 10,
          toolCalls: 1,
          stopReason: 'tool_use',
          streamed: false,
        },
        500,
      ),
      event(4, 'retry.api', { attempt: 1, maxRetries: 2, retryDelayMs: 100, error: '429' }, 501),
      event(5, 'retry.api', { attempt: 2, maxRetries: 2, retryDelayMs: 200, error: '503' }, 502),
      event(
        6,
        'model.requested',
        { turn: 2, model: 'm', messages: 4, tools: 3, streaming: false },
        600,
      ),
      event(
        7,
        'task.warning',
        { reason: 'no_progress_compressed', diagnosis: 'Recent steps:\n1. tool → failed' },
        700,
      ),
      event(
        8,
        'task.failed',
        { code: 'NO_PROGRESS', message: 'stuck', diagnosis: 'Recent steps:\n1. tool → failed' },
        800,
      ),
      event(
        9,
        'task.status_changed',
        { from: 'executing', to: 'failed', subtype: 'error_no_progress' },
        810,
      ),
    ]

    const trace = buildTaskTrace({ id: 'task-1', status: 'failed' }, events)
    const run = trace.runs[0]!
    expect(run.status).toBe('failed')
    expect(run.finishedAt).toBe(at(810))
    expect(run.durationMs).toBe(810)

    const first = run.steps[0]!
    if (first.type !== 'model') throw new Error('expected model step')
    expect(first).toMatchObject({
      status: 'succeeded',
      retries: 2,
      durationMs: 400,
      streamed: false,
    })

    const second = run.steps[1]!
    if (second.type !== 'model') throw new Error('expected model step')
    expect(second).toMatchObject({ status: 'incomplete', turn: 2, durationMs: 210 })

    expect(run.warnings).toEqual([
      {
        reason: 'no_progress_compressed',
        timestamp: at(700),
        detail: 'Recent steps:\n1. tool → failed',
        stepIndex: 1,
      },
    ])

    const result = run.steps[2]!
    if (result.type !== 'result') throw new Error('expected result step')
    expect(result).toMatchObject({
      status: 'failed',
      subtype: 'error_no_progress',
      errorCode: 'NO_PROGRESS',
      errorMessage: 'stuck',
      diagnosis: 'Recent steps:\n1. tool → failed',
    })
    expect(run.summary).toMatchObject({ modelCalls: 2, warnings: 1, steps: 3 })
  })
})

describe('trace · 未闭合 run 与状态推断', () => {
  const openEvents = (): TaskEvent[] => [
    event(1, 'task.started', { from: 'queued' }, 0),
    event(
      2,
      'model.requested',
      { turn: 1, model: 'm', messages: 1, tools: 1, streaming: true },
      10,
    ),
    event(3, 'retry.api', { attempt: 1, maxRetries: 2, retryDelayMs: 100, error: '429' }, 40),
  ]

  it('任务仍在活动态 → running，durationMs 算到最后一条相关事件', () => {
    const trace = buildTaskTrace({ id: 'task-1', status: 'executing' }, openEvents())
    const run = trace.runs[0]!
    expect(run.status).toBe('running')
    expect(run.finishedAt).toBeUndefined()
    expect(run.durationMs).toBe(40)
    const model = run.steps[0]!
    if (model.type !== 'model') throw new Error('expected model step')
    expect(model.status).toBe('incomplete')
    expect(model.durationMs).toBe(30)
    expect(model.retries).toBe(1)
  })

  it('任务已是终态 / 未提供状态 → incomplete', () => {
    expect(
      buildTaskTrace({ id: 'task-1', status: 'completed' }, openEvents()).runs[0]!.status,
    ).toBe('incomplete')
    expect(buildTaskTrace({ id: 'task-1' }, openEvents()).runs[0]!.status).toBe('incomplete')
    const noStatus = buildTaskTrace({ id: 'task-1' }, openEvents()).runs[0]!
    expect(noStatus.finishedAt).toBeUndefined()
    expect(noStatus.durationMs).toBe(40)
  })

  it('上一段没有收段事件就被下一次 task.started 顶掉 → 前一段 incomplete，新段 attempt+1', () => {
    const events: TaskEvent[] = [
      event(1, 'task.started', { from: 'queued' }, 0),
      event(2, 'tool.started', { callId: 'call_1', tool: 'command.run', risk: 'command' }, 50),
      event(3, 'task.started', { from: 'queued' }, 100),
    ]
    const trace = buildTaskTrace({ id: 'task-1', status: 'executing' }, events)
    expect(trace.runs).toHaveLength(2)
    expect(trace.runs[0]).toMatchObject({ status: 'incomplete', attempt: 1, finishedAt: at(100) })
    expect(trace.runs[0]!.durationMs).toBe(100)
    expect(trace.runs[0]!.steps.map((step) => step.type)).toEqual(['tool'])
    expect(trace.runs[1]).toMatchObject({ status: 'running', attempt: 2, runId: 'task-1:run-2' })
  })
})

describe('trace · 输入健壮性', () => {
  it('事件乱序输入按 seq 重排，结果与有序一致', () => {
    const ordered: TaskEvent[] = [
      event(1, 'task.created', { title: 'T', mode: 'plan' }, 0),
      event(2, 'task.started', { from: 'queued' }, 10),
      event(3, 'tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' }, 20),
      event(
        4,
        'tool.completed',
        {
          callId: 'c1',
          tool: 'repo.read_file',
          status: 'succeeded',
          durationMs: 5,
          truncated: false,
        },
        25,
      ),
      event(
        5,
        'task.completed',
        {
          subtype: 'success',
          summary: 'ok',
          validationStatus: 'not_run',
          changedFiles: [],
          turns: 1,
          permissionDenials: [],
        },
        30,
      ),
      event(6, 'task.status_changed', { from: 'executing', to: 'completed' }, 31),
    ]
    const reversed = [...ordered].reverse()
    const fromOrdered = buildTaskTrace({ id: 'task-1' }, ordered)
    const fromReversed = buildTaskTrace({ id: 'task-1' }, reversed)
    expect(fromReversed).toEqual(fromOrdered)
    // 任务信息缺 title/mode 时回落到 task.created 载荷
    expect(fromOrdered.title).toBe('T')
    expect(fromOrdered.mode).toBe('plan')
  })

  it('游离事件与坏载荷只跳过自身，不打断后续投影', () => {
    const events: TaskEvent[] = [
      // 还没开跑时的告警 / 未知审批 → 忽略
      event(1, 'task.warning', { reason: 'no_progress_compressed', diagnosis: 'x' }, 0),
      event(
        2,
        'approval.decided',
        { approvalId: 'apr_unknown', decision: 'allowed', by: 'user' },
        0,
      ),
      event(3, 'approval.expired', { approvalId: 'apr_unknown' }, 0),
      // 坏载荷：null / 非对象
      event(4, 'task.created', null, 0),
      event(5, 'task.started', null, 10),
      event(6, 'model.requested', null, 20),
      event(7, 'tool.started', null, 30),
      event(8, 'approval.required', null, 40),
      event(9, 'task.warning', null, 50),
      // 缺 validation.started 的 completed：补一条 validation 步
      event(
        10,
        'validation.completed',
        {
          status: 'partial',
          checks: 1,
          passed: 0,
          failed: 0,
          blocked: 1,
          skipped: 0,
          blockedChecks: ['lint'],
        },
        60,
      ),
      event(
        11,
        'task.warning',
        { reason: 'clarification_required', question: '要改哪个文件？' },
        70,
      ),
      event(12, 'task.status_changed', { from: 'executing', to: 'cancelled' }, 80),
    ]

    const trace = buildTaskTrace({ id: 'task-1', status: 'cancelled' }, events)
    const run = trace.runs[0]!
    expect(run.status).toBe('cancelled')
    expect(run.steps.map((step) => step.type)).toEqual(['model', 'validation', 'result'])

    const model = run.steps[0]!
    if (model.type !== 'model') throw new Error('expected model step')
    expect(model).toMatchObject({
      turn: null,
      model: null,
      status: 'incomplete',
      retries: 0,
      outputChars: 0,
    })

    const validation = run.steps[1]!
    if (validation.type !== 'validation') throw new Error('expected validation step')
    expect(validation).toMatchObject({
      status: 'partial',
      blocked: 1,
      blockedChecks: ['lint'],
      checks: [],
    })

    const result = run.steps[2]!
    if (result.type !== 'result') throw new Error('expected result step')
    expect(result.status).toBe('cancelled')

    expect(run.warnings).toEqual([
      {
        reason: 'clarification_required',
        timestamp: at(70),
        detail: '要改哪个文件？',
        stepIndex: 1,
      },
    ])
    expect(trace.title).toBeUndefined()
    expect(trace.mode).toBeUndefined()
    expect(trace.model).toBeNull()
  })
})

describe('trace · 运行指纹', () => {
  it('task.environment 指纹挂到所在 run；任务级取最后一个带指纹的 run', () => {
    const events: TaskEvent[] = [
      event(1, 'task.started', { from: 'queued' }, 0),
      event(
        2,
        'task.environment',
        { configFingerprint: 'aaaaaaaaaaaaaaaa', promptVersion: 'bbbbbbbbbbbbbbbb' },
        0,
      ),
      event(3, 'task.status_changed', { from: 'executing', to: 'failed' }, 20),
      event(4, 'task.started', { from: 'queued' }, 100),
      event(
        5,
        'task.environment',
        { configFingerprint: 'cccccccccccccccc', promptVersion: 'dddddddddddddddd' },
        100,
      ),
      event(
        6,
        'task.completed',
        {
          subtype: 'success',
          summary: 'ok',
          validationStatus: 'not_run',
          changedFiles: [],
          turns: 1,
          permissionDenials: [],
        },
        110,
      ),
      event(
        7,
        'task.status_changed',
        { from: 'executing', to: 'completed', subtype: 'success' },
        111,
      ),
    ]

    const trace = buildTaskTrace({ id: 'task-1', status: 'completed' }, events)
    expect(trace.runs).toHaveLength(2)
    expect(trace.runs[0]).toMatchObject({
      status: 'failed',
      configFingerprint: 'aaaaaaaaaaaaaaaa',
      promptVersion: 'bbbbbbbbbbbbbbbb',
    })
    expect(trace.runs[1]).toMatchObject({
      status: 'success',
      configFingerprint: 'cccccccccccccccc',
      promptVersion: 'dddddddddddddddd',
    })
    expect(trace.configFingerprint).toBe('cccccccccccccccc')
    expect(trace.promptVersion).toBe('dddddddddddddddd')
  })

  it('旧事件流没有 task.environment：不产生指纹字段；游离或坏载荷被忽略', () => {
    const legacy = buildTaskTrace({ id: 'task-1', status: 'cancelled' }, [
      event(1, 'task.started', { from: 'queued' }, 0),
      event(2, 'task.status_changed', { from: 'executing', to: 'cancelled' }, 10),
    ])
    expect(legacy.runs[0]!.configFingerprint).toBeUndefined()
    expect(legacy.runs[0]!.promptVersion).toBeUndefined()
    expect(legacy.configFingerprint).toBeUndefined()
    expect(legacy.promptVersion).toBeUndefined()

    const stray = buildTaskTrace({ id: 'task-1', status: 'cancelled' }, [
      // run 之外与坏载荷的 environment 都不该凭空造 run 或写入指纹
      event(1, 'task.environment', { configFingerprint: 'eeeeeeeeeeeeeeee' }, 0),
      event(2, 'task.started', { from: 'queued' }, 10),
      event(3, 'task.environment', { configFingerprint: 42, promptVersion: null }, 10),
      event(4, 'task.status_changed', { from: 'executing', to: 'cancelled' }, 20),
    ])
    expect(stray.runs).toHaveLength(1)
    expect(stray.runs[0]!.configFingerprint).toBeUndefined()
    expect(stray.configFingerprint).toBeUndefined()
  })
})

describe('trace · 真实 runtime 事件流', () => {
  const workspaces: TempWorkspace[] = []

  afterEach(async () => {
    while (workspaces.length > 0) {
      const ws = workspaces.pop()
      if (ws) await ws.cleanup()
    }
  })

  it('审批—恢复—完成：从事件流投影出两段 run，审批决定回填到发起它的那一步', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    const commandArgs = {
      executable: process.execPath,
      // `--version` 能静态解析，会走到"问一次"的审批分支（与 loop.test.ts 一致）
      args: ['--version'],
      cwd: ws.root,
      reason: 'smoke test',
      timeoutMs: 120_000,
      networkProfile: 'none' as const,
    }
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [toolUse('command.run', commandArgs)],
      settings: settingsWith({ mode: 'edit', permissionMode: 'default' }),
      hasTty: true,
    })
    try {
      const taskId = await runtime.createTask({
        title: 'trace 集成',
        userRequest: 'run a command',
        mode: 'edit',
      })
      // 批准后模型重放同一条命令（已获会话放行），再 final
      runtime.provider.append(toolUse('command.run', commandArgs), final('done after approval'))
      const result = await driveTask(runtime, taskId, {
        resolveApproval: async () => ({ decision: 'allowed', by: 'tester' }),
      })
      expect(result.exitCode).toBe(0)

      const task = await runtime.store.getTask(taskId)
      if (!task) throw new Error('task missing after driveTask')
      const trace = buildTaskTrace(task, await runtime.store.readAllEvents(taskId))

      expect(trace.title).toBe('trace 集成')
      expect(trace.mode).toBe('edit')
      expect(trace.model).not.toBeNull()
      expect(trace.runs.length).toBeGreaterThanOrEqual(2)
      // 每段 run 启动时都记了运行指纹，trace 直接读到
      for (const run of trace.runs) {
        expect(run.configFingerprint).toMatch(/^[0-9a-f]{16}$/)
        expect(run.promptVersion).toMatch(/^[0-9a-f]{16}$/)
      }
      expect(trace.configFingerprint).toBe(trace.runs[trace.runs.length - 1]!.configFingerprint)

      const blocked = trace.runs[0]!
      expect(blocked.status).toBe('blocked')
      expect(blocked.steps.at(-1)?.type).toBe('result')
      const approvalStep = blocked.steps.find((step) => step.type === 'approval')
      if (approvalStep?.type !== 'approval') throw new Error('expected approval step')
      expect(approvalStep.decision).toBe('allowed')
      expect(approvalStep.decidedBy).toBe('tester')
      expect(blocked.summary.approvalCount).toBe(1)
      expect(blocked.summary.approvalWaitMs).toBe(approvalStep.durationMs)

      const last = trace.runs[trace.runs.length - 1]!
      expect(last.status).toBe('success')
      expect(last.steps.at(-1)).toMatchObject({ type: 'result', status: 'success' })

      for (const run of trace.runs) {
        expect(run.steps.map((step) => step.index)).toEqual(run.steps.map((_, i) => i))
      }
      expect(trace.totals.runs).toBe(trace.runs.length)
      expect(trace.totals.modelCalls).toBeGreaterThanOrEqual(2)
      expect(trace.totals.toolCalls).toBeGreaterThanOrEqual(2)
      expect(trace.totals.toolFailures).toBeGreaterThanOrEqual(1)
    } finally {
      await runtime.close()
    }
  })
})
