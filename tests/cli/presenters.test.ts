/**
 * text presenter 分发的穷尽性与既有兜底行为。
 *
 * - `TASK_EVENT_TYPES` 里每个事件类型都必须有显式路由（新增类型时 `Record<TaskEventType, …>`
 *   编译就会提醒补样例；`presenters/index.ts` 的 switch 有 never 哨兵）；
 * - 未专门排版的事件（生命周期与模型元数据）保持原来的通用 `[type] payload` 行；
 * - 契约外的未知事件不抛错，仍输出类型与载荷。
 */

import { describe, expect, it } from 'vitest'

import { renderEventText } from '../../src/cli/ui/render'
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
  'task.status_changed': { from: 'queued', to: 'executing' },
  'task.created': { title: '任务', mode: 'edit', workspaceRoot: '/w' },
  'task.queued': { reason: 'created' },
  'task.started': { from: 'queued' },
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
      const knownGeneric =
        type === 'task.created' ||
        type === 'task.queued' ||
        type === 'task.started' ||
        type === 'task.paused' ||
        type === 'model.requested' ||
        type === 'model.responded'
      if (type === 'tool.progress' || type === 'agent.message_delta' || type === 'task.completed') {
        expect(line, type).toBeUndefined()
      } else {
        expect(typeof line, type).toBe('string')
        expect(
          knownGeneric ? line?.startsWith(`[${type}] `) : !line?.startsWith(`[${type}] `),
        ).toBe(true)
      }
    }
  })

  it('任务生命周期与模型元数据事件保持通用 [type] payload 行', () => {
    expect(renderEventText(evt('task.created', samples['task.created']))).toBe(
      '[task.created] {"title":"任务","mode":"edit","workspaceRoot":"/w"}',
    )
    expect(renderEventText(evt('model.requested', samples['model.requested']))).toBe(
      '[model.requested] {"turn":1,"model":"m","messages":1,"tools":1,"streaming":false}',
    )
  })

  it('契约外未知事件仍输出类型与载荷', () => {
    expect(renderEventText(evt('mcp.server.notice', { server: 'fs' }))).toBe(
      '[mcp.server.notice] {"server":"fs"}',
    )
  })
})
