/**
 * text presenter 分发的穷尽性与既有兜底行为。
 *
 * - `TASK_EVENT_TYPES` 里每个事件类型都必须有显式路由（新增类型时 `Record<TaskEventType, …>`
 *   编译就会提醒补样例；`presenters/index.ts` 的 switch 有 never 哨兵）；
 * - 契约内事件都有专属人读路由，不落回通用 `[type] payload` 兜底；
 * - 契约外的未知事件不抛错，仍输出类型与载荷。
 */

import { describe, expect, it } from 'vitest'

import {
  initialPresentationState,
  projectEvent,
  projectFinal,
  projectTransient,
} from '../../src/cli/ui/presenters/project'
import type { DisplayItem, ProjectionContext } from '../../src/cli/ui/presenters/types'
import { renderEventText } from '../../src/cli/ui/render'
import type { DriveResult } from '../../src/runtime/driver'
import { TASK_EVENT_TYPES, type TaskEvent, type TaskEventType } from '../../src/shared/contracts'

function evt(type: string, payload: unknown): TaskEvent {
  return {
    eventId: 'evt_1',
    taskId: 'task_1',
    seq: 1,
    type,
    timestamp: '2026-12-18T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

const samples: Record<TaskEventType, unknown> = {
  'task.status_changed': { from: 'executing', to: 'awaiting_approval' },
  'task.created': { title: '任务', mode: 'edit', workspaceRoot: '/w' },
  'task.queued': { reason: 'created' },
  'task.started': { from: 'queued' },
  'task.environment': {
    configFingerprint: '0123456789abcdef',
    promptVersion: 'fedcba9876543210',
    toolsetFingerprint: '0011223344556677',
    policyVersion: 'p',
    agentVersion: '0.0.0-dev',
    model: 'm',
    provider: 'scripted',
    mode: 'edit',
    permissionMode: 'default',
    outputStyle: 'default',
    streaming: false,
    sandbox: 'restricted-subprocess',
    tools: ['repo.read_file'],
    deferredTools: [],
    skills: [],
    rules: [],
    mcpServers: [],
    checks: [],
    promptChars: 1,
  },
  'task.paused': { from: 'executing' },
  'task.plan_ready': { revision: 1, steps: 1, done: 0, blocked: 0, plan: {}, planFilePath: null },
  'task.plan_updated': { revision: 2, steps: 1, done: 1, blocked: 0, plan: {}, planFilePath: null },
  'tool.started': { callId: 'c1', tool: 'repo.read_file', risk: 'read' },
  'tool.progress': { callId: 'c1', tool: 'command.run', stream: 'stdout', text: 'line' },
  'tool.completed': {
    callId: 'c1',
    tool: 'repo.read_file',
    status: 'succeeded',
    durationMs: 1,
    truncated: false,
  },
  'model.requested': { turn: 1, model: 'm', messages: 1, tools: 1, streaming: false },
  'model.responded': {
    turn: 1,
    model: 'm',
    durationMs: 1,
    inputTokens: 1,
    outputTokens: 1,
    toolCalls: 0,
    stopReason: 'end_turn',
    streamed: false,
  },
  'agent.message_delta': { turn: 1, text: 'hi' },
  'approval.required': { approvalId: 'a1', tool: 'command.run', parameterHash: 'h', reason: 'r' },
  'approval.decided': {
    approvalId: 'a1',
    tool: 'command.run',
    decision: 'allowed',
    by: 'user',
    parameterHash: 'h',
  },
  'approval.expired': {
    approvalId: 'a1',
    tool: 'command.run',
    expiresAt: '2026-12-18T00:10:00.000Z',
  },
  'file.changed': { path: 'src/a.ts' },
  'validation.started': { checks: ['test'] },
  'validation.completed': { status: 'passed', checks: 1 },
  'checkpoint.created': { checkpointId: 'cp1', version: 1 },
  'task.warning': { reason: 'cancelled', message: 'm' },
  'task.completed': {
    subtype: 'success',
    validationStatus: 'passed',
    changedFiles: [],
    turns: 1,
    permissionDenials: [],
  },
  'task.failed': { code: 'X', message: 'm' },
  'task.cancelled': { reason: '' },
  'retry.api': { attempt: 1, maxRetries: 2, retryDelayMs: 10, error: '429' },
}

describe('cli/presenters · 契约内事件全部显式路由', () => {
  it('TASK_EVENT_TYPES 每个类型都能渲染而不落到未知兜底', () => {
    for (const type of TASK_EVENT_TYPES) {
      const line = renderEventText(evt(type, samples[type]))
      if (
        type === 'tool.progress' ||
        type === 'agent.message_delta' ||
        type === 'task.completed' ||
        type === 'task.environment' ||
        type === 'task.created' ||
        type === 'task.queued'
      ) {
        expect(line, type).toBeUndefined()
      } else {
        expect(typeof line, type).toBe('string')
        // 契约内事件都有专属人读文案，不应落回通用的 `[type] ...` 兜底行
        expect(line?.startsWith(`[${type}] `), type).toBe(false)
      }
    }
  })

  it('统一任务生命周期事件：默认只输出节点状态与开始行（OUT-WORD-2）', () => {
    // task.created 只记标题，不占行；task.queued 默认不占行（--verbose 才有一行入队原因）。
    expect(renderEventText(evt('task.created', samples['task.created']))).toBeUndefined()
    expect(renderEventText(evt('task.queued', samples['task.queued']))).toBeUndefined()
    expect(renderEventText(evt('task.started', samples['task.started']))).toBe('任务 task_1 开始')
    expect(renderEventText(evt('task.paused', samples['task.paused']))).toBe('已暂停')
    expect(renderEventText(evt('task.status_changed', samples['task.status_changed']))).toBe(
      '等待审批',
    )
  })

  it('model.requested / model.responded 输出轮次、上下文与用量摘要', () => {
    expect(renderEventText(evt('model.requested', samples['model.requested']))).toBe(
      '[模型] 第 1 轮 · m · 1 条上下文 · 1 个工具',
    )
    expect(renderEventText(evt('model.responded', samples['model.responded']))).toBe(
      '[模型] 第 1 轮完成 · 1ms · 输入 1 / 输出 1 · end_turn',
    )
    expect(
      renderEventText(
        evt('model.requested', {
          turn: 2,
          model: 'm',
          messages: 4,
          tools: 6,
          streaming: true,
        }),
      ),
    ).toBe('[模型] 第 2 轮 · m · 4 条上下文 · 6 个工具 · 流式')
    expect(
      renderEventText(
        evt('model.responded', {
          turn: 2,
          model: 'm',
          durationMs: 1200,
          inputTokens: 12000,
          outputTokens: 300,
          toolCalls: 2,
          stopReason: 'tool_use',
          streamed: true,
        }),
      ),
    ).toBe('[模型] 第 2 轮完成 · 1200ms · 输入 12.0k / 输出 300 · tool_use · 2 个工具调用')
  })

  it('契约外未知事件仍输出类型与载荷', () => {
    expect(renderEventText(evt('mcp.server.notice', { server: 'fs' }))).toBe(
      '[mcp.server.notice] {"server":"fs"}',
    )
  })
})

describe('cli/presenters · 助手段闭合与显示顺序（OUT-TEST-4）', () => {
  it('delta → 持久 delta → responded → tool.started → completed → delta → failed 的项顺序与到达一致', () => {
    const ctx: ProjectionContext = { mode: 'edit', verbose: false }
    const transient = (text: string) => ({
      taskId: 'task_1',
      type: 'agent.message_delta' as const,
      timestamp: '2026-12-18T00:00:01.000Z',
      payload: { turn: 1, text },
    })
    const result: DriveResult = {
      exitCode: 1,
      durationMs: 5,
      metrics: { counters: {}, timings: {} },
    }

    let state = initialPresentationState('task_1')
    const items: DisplayItem[] = []
    const run = (projected: ReturnType<typeof projectEvent>): void => {
      state = projected.state
      items.push(...projected.items)
    }

    run(projectTransient(state, transient('第一段'), ctx))
    run(projectEvent(state, evt('agent.message_delta', { turn: 1, text: '第一段' }), ctx))
    run(projectEvent(state, evt('model.responded', samples['model.responded']), ctx))
    run(projectEvent(state, evt('tool.started', samples['tool.started']), ctx))
    run(projectEvent(state, evt('tool.completed', samples['tool.completed']), ctx))
    run(projectTransient(state, transient('第二段'), ctx))
    run(projectEvent(state, evt('task.failed', samples['task.failed']), ctx))
    run(projectFinal(state, result, ctx))

    const kinds = items.map((item) => item.kind)
    expect(kinds).toEqual([
      'assistant-delta',
      'assistant-closed',
      'model-round',
      'tool-started',
      'tool-finished',
      'assistant-delta',
      'assistant-closed',
      'failure',
      'final',
    ])
    expect(items.map((item) => item.displaySeq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    // 持久 delta 不重放：第一段 assistant-delta 只出现一次。
    expect(kinds.filter((kind) => kind === 'assistant-delta')).toHaveLength(2)

    const firstClosed = kinds.indexOf('assistant-closed')
    const toolStartedAt = kinds.indexOf('tool-started')
    const secondClosed = kinds.lastIndexOf('assistant-closed')
    const failureAt = kinds.indexOf('failure')
    const finalAt = kinds.indexOf('final')
    expect(firstClosed).toBeLessThan(toolStartedAt)
    expect(secondClosed).toBeLessThan(failureAt)
    expect(secondClosed).toBeLessThan(finalAt)
    expect(toolStartedAt).toBeLessThan(failureAt)
  })
})
