/**
 * 投影契约（OUT-TEST-5，CLI 输出规范 §4 / §6）：
 *
 * - `TASK_EVENT_TYPES` 每个成员在 `project.ts` 有分支、在规范 §6 矩阵有行（显式期望表驱动）；
 * - 投影是纯函数：不改事件、不改入参状态、同输入逐项相同；
 * - 助手段状态机、final 视图字段与 displaySeq 连续递增符合规范。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  initialPresentationState,
  projectEvent,
  projectFinal,
  projectTransient,
} from '../../src/cli/ui/output/presenters/project'
import type {
  DisplayItem,
  ProjectionContext,
  TaskPresentationState,
} from '../../src/cli/ui/output/presenters/types'
import type { DriveResult } from '../../src/runtime/driver'
import type { LoopOutcome } from '../../src/runtime/loop/index'
import {
  TASK_EVENT_TYPES,
  type TaskEvent,
  type TaskEventType,
  type TransientUiEvent,
} from '../../src/shared/contracts'

function evt(type: string, payload: unknown, taskId = 'task_1'): TaskEvent {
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

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key])
    }
  }
  return value
}

function snapshotState(state: TaskPresentationState): string {
  return JSON.stringify({ ...state, changedFiles: [...state.changedFiles.entries()] })
}

const ctx: ProjectionContext = { mode: 'edit', verbose: false }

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
  'task.plan_ready': {
    revision: 1,
    steps: 2,
    done: 0,
    blocked: 0,
    planFilePath: 'plans/login.md',
    plan: {
      summary: '先读再改',
      requiresApproval: true,
      steps: [
        {
          status: 'in_progress',
          objective: '读取登录模块',
          filesLikelyAffected: ['src/a.ts'],
          risk: 'medium',
        },
        { status: 'pending', objective: '补充测试', filesLikelyAffected: [], risk: 'low' },
      ],
    },
  },
  'task.plan_updated': {
    revision: 2,
    steps: 2,
    done: 1,
    blocked: 0,
    planFilePath: null,
    plan: {},
  },
  'tool.started': { callId: 'c1', tool: 'repo.read_file', detail: 'src/a.ts', risk: 'read' },
  'tool.progress': { callId: 'c1', tool: 'command.run', stream: 'stdout', text: 'line' },
  'tool.completed': {
    callId: 'c1',
    tool: 'repo.read_file',
    status: 'succeeded',
    durationMs: 5,
    detail: 'src/a.ts',
    truncated: false,
  },
  'model.requested': { turn: 1, model: 'm', messages: 3, tools: 5, streaming: true },
  'model.responded': {
    turn: 1,
    model: 'm',
    durationMs: 8,
    inputTokens: 100,
    outputTokens: 20,
    toolCalls: 1,
    stopReason: 'tool_use',
    streamed: true,
  },
  'agent.message_delta': { turn: 1, text: 'hi' },
  'approval.required': {
    approvalId: 'ap1',
    tool: 'command.run',
    parameterHash: 'h',
    reason: 'Default mode requires interactive confirmation',
    detail: 'npm test',
    expiresAt: '2026-12-18T00:10:00.000Z',
  },
  'approval.decided': {
    approvalId: 'ap1',
    tool: 'command.run',
    decision: 'allowed',
    by: 'user',
    parameterHash: 'h',
  },
  'approval.expired': {
    approvalId: 'ap1',
    tool: 'command.run',
    expiresAt: '2026-12-18T00:10:00.000Z',
  },
  'file.changed': { path: 'src/a.ts', additions: 2, deletions: 1 },
  'validation.started': { checks: ['typecheck', 'test'] },
  'validation.completed': {
    status: 'failed',
    checks: 2,
    passed: 1,
    failed: 1,
    blocked: 0,
    skipped: 0,
    blockedChecks: [],
  },
  'checkpoint.created': { checkpointId: 'cp1', version: 3 },
  'task.warning': { reason: 'cancelled', message: 'm' },
  'task.completed': {
    subtype: 'success',
    validationStatus: 'passed',
    changedFiles: ['src/a.ts'],
    turns: 1,
    permissionDenials: [],
  },
  'task.failed': { code: 'BUDGET_EXCEEDED', message: 'Budget exhausted' },
  'task.cancelled': { reason: '' },
  'retry.api': { attempt: 1, maxRetries: 2, retryDelayMs: 10, error: '429' },
}

/** 每个契约事件在「初始状态」下应产出的显示项 kind 序列（显式期望表，新增类型编译即提醒）。 */
const expectedKinds: Record<TaskEventType, readonly string[]> = {
  'task.status_changed': ['status-line'],
  'task.created': [],
  'task.queued': [],
  'task.started': ['status-line'],
  'task.environment': [],
  'task.paused': ['status-line'],
  'task.plan_ready': ['plan'],
  'task.plan_updated': ['plan'],
  'tool.started': ['tool-started'],
  'tool.progress': ['tool-progress'],
  'tool.completed': ['tool-finished'],
  'model.requested': [],
  'model.responded': ['model-round'],
  'agent.message_delta': [],
  'approval.required': ['approval-requested'],
  'approval.decided': ['approval-decided'],
  'approval.expired': ['approval-expired'],
  'file.changed': ['file-changed'],
  'validation.started': ['validation-started'],
  'validation.completed': ['validation-finished'],
  'checkpoint.created': ['status-line'],
  'task.warning': ['warning'],
  'task.completed': [],
  'task.failed': ['failure'],
  'task.cancelled': ['cancelled'],
  'retry.api': ['retry'],
}

const outcome: LoopOutcome = {
  status: 'completed',
  subtype: 'success',
  summary: '完成了',
  turns: 2,
  permissionDenials: [{ toolName: 'command.run', reason: 'denied' }],
  changedFiles: ['src/a.ts'],
}

const result: DriveResult = {
  exitCode: 0,
  outcome,
  durationMs: 42,
  metrics: { counters: {}, timings: {} },
}

describe('cli/output-spec · 契约事件全覆盖（OUT-TEST-5）', () => {
  it('TASK_EVENT_TYPES 每个成员在投影层有显式期望的 kind 输出', () => {
    expect(Object.keys(expectedKinds).sort()).toEqual([...TASK_EVENT_TYPES].sort())
    for (const type of TASK_EVENT_TYPES) {
      const event = deepFreeze(evt(type, samples[type]))
      const before = JSON.stringify(event)
      const { items, state } = projectEvent(initialPresentationState('task_1'), event, ctx)
      expect(
        items.map((item) => item.kind),
        type,
      ).toEqual(expectedKinds[type])
      expect(JSON.stringify(event), type).toBe(before)
      expect(state.taskId, type).toBe('task_1')
      expect(
        [...items].map((item) => item.displaySeq),
        type,
      ).toEqual(items.map((_, index) => index))
      for (const item of items) {
        expect(item.taskId, type).toBe('task_1')
        expect(['body', 'status', 'result'], type).toContain(item.channel)
      }
    }
  })

  it('规范 §6 事件映射矩阵为每个契约事件都留有行', () => {
    const specPath = fileURLToPath(
      new URL('../../docs/development/cli-output-spec.md', import.meta.url),
    )
    const doc = readFileSync(specPath, 'utf8')
    const start = doc.indexOf('## 6.')
    const end = doc.indexOf('## 7.')
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const section = doc.slice(start, end)
    const documented = new Set<string>()
    for (const line of section.split('\n')) {
      const match = /^\|\s*`([a-z_.]+)`/u.exec(line)
      if (match?.[1]) documented.add(match[1])
    }
    for (const type of TASK_EVENT_TYPES) {
      expect(documented.has(type), type).toBe(true)
    }
  })

  it('契约外事件与历史未知事件都产出 generic 项，不吞事件', () => {
    const unknown: TaskEvent = { ...evt('vendor.custom', { x: 1 }), type: 'vendor.custom' }
    const { items } = projectEvent(initialPresentationState('task_1'), unknown, ctx)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'generic',
      eventType: 'vendor.custom',
      payloadText: '{"x":1}',
      channel: 'status',
    })
  })

  it('投影是纯函数：重复运行结果逐项一致，且不改写入参状态', () => {
    const state = deepFreeze(initialPresentationState('task_1'))
    const before = snapshotState(state)
    const event = deepFreeze(evt('task.started', samples['task.started']))
    const first = projectEvent(state, event, ctx)
    const second = projectEvent(state, event, ctx)
    expect(first).toEqual(second)
    expect(snapshotState(state)).toBe(before)
    expect(first.state.nextDisplaySeq).toBe(1)
  })
})

describe('cli/output-spec · 投影状态机与视图字段', () => {
  it('plan 项解析步骤明细，plan 模式通道为 result，其余模式为 status', () => {
    const event = evt('task.plan_ready', samples['task.plan_ready'])
    const edit = projectEvent(initialPresentationState('task_1'), event, ctx)
    const planItem = edit.items[0] as Extract<DisplayItem, { kind: 'plan' }>
    expect(planItem).toMatchObject({
      kind: 'plan',
      updated: false,
      revision: 1,
      summary: '先读再改',
      stepCount: 2,
      done: 0,
      blocked: 0,
      planFilePath: 'plans/login.md',
      requiresApproval: true,
      channel: 'status',
    })
    expect(planItem.steps).toEqual([
      { status: 'in_progress', objective: '读取登录模块', files: ['src/a.ts'], risk: 'medium' },
      { status: 'pending', objective: '补充测试', files: [], risk: 'low' },
    ])
    expect(edit.state.lastPlanRevision).toBe(1)

    const withValidation = evt('task.plan_ready', {
      revision: 1,
      steps: 2,
      plan: {
        summary: '带验证命令的计划',
        validation: [
          { command: ['pnpm', 'test'] },
          { command: [] },
          { command: [42, 'lint'] },
          'not-a-record',
        ],
      },
    })
    const validated = projectEvent(initialPresentationState('task_1'), withValidation, ctx)
    expect(
      (validated.items[0] as Extract<DisplayItem, { kind: 'plan' }>).validationCommands,
    ).toEqual([['pnpm', 'test'], ['lint']])

    const planMode = projectEvent(initialPresentationState('task_1'), event, {
      mode: 'plan',
      verbose: false,
    })
    expect(planMode.items[0]?.channel).toBe('result')
  })

  it('transient 非空增量置 assistant 段并标记 streamedBody；空文本不产出项', () => {
    const start = initialPresentationState('task_1')
    const empty = projectTransient(start, deepFreeze(delta('task_1', '')), ctx)
    expect(empty.items).toEqual([])
    expect(empty.state).toEqual(start)
    expect(empty.state.nextDisplaySeq).toBe(0)

    const next = projectTransient(start, deepFreeze(delta('task_1', '你好')), ctx)
    expect(next.items).toHaveLength(1)
    expect(next.items[0]).toMatchObject({ kind: 'assistant-delta', text: '你好', channel: 'body' })
    expect(next.state.segment).toBe('assistant')
    expect(next.state.streamedBody).toBe(true)
  })

  it('助手段在工具、模型响应、审批、失败、取消、完成与 final 之前显式闭合（OUT-PROJ-6）', () => {
    const cases: { type: string; payload: unknown; ownKind: string | undefined }[] = [
      { type: 'tool.started', payload: samples['tool.started'], ownKind: 'tool-started' },
      { type: 'model.responded', payload: samples['model.responded'], ownKind: 'model-round' },
      {
        type: 'approval.required',
        payload: samples['approval.required'],
        ownKind: 'approval-requested',
      },
      { type: 'task.failed', payload: samples['task.failed'], ownKind: 'failure' },
      { type: 'task.cancelled', payload: samples['task.cancelled'], ownKind: 'cancelled' },
      { type: 'task.completed', payload: samples['task.completed'], ownKind: undefined },
    ]
    for (const entry of cases) {
      const withAssistant = projectTransient(
        initialPresentationState('task_1'),
        delta('task_1', '回答'),
        ctx,
      )
      const projected = projectEvent(withAssistant.state, evt(entry.type, entry.payload), ctx)
      const kinds = projected.items.map((item) => item.kind)
      // 上一条 transient 已产出 assistant-delta（displaySeq 0），本条事件先闭合助手段。
      expect(
        withAssistant.items.map((item) => item.kind),
        entry.type,
      ).toEqual(['assistant-delta'])
      expect(kinds, entry.type).toEqual(
        entry.ownKind ? ['assistant-closed', entry.ownKind] : ['assistant-closed'],
      )
      expect(
        [...projected.items].map((item) => item.displaySeq),
        entry.type,
      ).toEqual(kinds.map((_, index) => index + 1))
    }

    const withAssistant = projectTransient(
      initialPresentationState('task_1'),
      delta('task_1', '回答'),
      ctx,
    )
    const finalized = projectFinal(withAssistant.state, result, ctx)
    expect(finalized.items.map((item) => item.kind)).toEqual(['assistant-closed', 'final'])
    expect([...finalized.items].map((item) => item.displaySeq)).toEqual([1, 2])
    expect(finalized.items[1]?.channel).toBe('result')
  })

  it('task.started 把段置 idle；持久 delta 恒不产出项', () => {
    const withAssistant = projectTransient(
      initialPresentationState('task_1'),
      delta('task_1', '回答'),
      ctx,
    )
    const started = projectEvent(
      withAssistant.state,
      evt('task.started', samples['task.started']),
      ctx,
    )
    expect(started.state.segment).toBe('idle')
    expect(started.items.map((item) => item.kind)).toEqual(['status-line'])

    const durable = projectEvent(
      started.state,
      evt('agent.message_delta', samples['agent.message_delta']),
      ctx,
    )
    expect(durable.items).toEqual([])
  })

  it('file.changed 记录改动；projectFinal 产出唯一 final 项并用投影状态兜底 changedFiles', () => {
    const changed = projectEvent(
      initialPresentationState('task_1'),
      evt('file.changed', { path: 'src/fallback.ts', additions: 3, deletions: 1 }),
      ctx,
    )
    expect([...changed.state.changedFiles.entries()]).toEqual([
      ['src/fallback.ts', { additions: 3, deletions: 1 }],
    ])

    const emptyOutcome: LoopOutcome = {
      status: 'completed',
      subtype: 'success',
      summary: '好了',
      turns: 1,
      permissionDenials: [],
      changedFiles: [],
    }
    const finalized = projectFinal(
      changed.state,
      { exitCode: 0, outcome: emptyOutcome, durationMs: 7, metrics: { counters: {}, timings: {} } },
      ctx,
    )
    expect(finalized.items.filter((item) => item.kind === 'final')).toHaveLength(1)
    const finalItem = finalized.items.find((item) => item.kind === 'final')
    expect(finalItem?.kind).toBe('final')
    if (finalItem?.kind === 'final') {
      expect(finalItem.view).toMatchObject({
        taskId: 'task_1',
        exitCode: 0,
        subtype: 'success',
        mode: 'edit',
        summary: '好了',
        omitSummary: false,
        changedFiles: [{ path: 'src/fallback.ts', additions: 3, deletions: 1 }],
        durationMs: 7,
      })
    }
  })

  it('projectFinal 的 changedFiles 优先取 outcome，并补齐拒绝清单与 usage', () => {
    const state: TaskPresentationState = initialPresentationState('task_1')
    const projected = projectFinal(
      state,
      {
        ...result,
        usage: {
          rounds: 2,
          toolCalls: 3,
          costUsd: 0.5,
          inputTokens: 100,
          outputTokens: 50,
          startedAt: 0,
          repairRounds: 0,
        },
        pendingApproval: {
          approvalId: 'ap1',
          tool: 'command.run',
          parameterHash: 'h',
          reason: 'r',
        },
      },
      ctx,
    )
    const finalItem = projected.items[0]
    expect(finalItem?.kind).toBe('final')
    if (finalItem?.kind === 'final') {
      expect(finalItem.view.changedFiles).toEqual([{ path: 'src/a.ts' }])
      expect(finalItem.view.permissionDenials).toEqual([
        { toolName: 'command.run', reason: 'denied' },
      ])
      expect(finalItem.view.pendingApproval?.approvalId).toBe('ap1')
      expect(finalItem.view.usage?.costUsd).toBe(0.5)
      expect(finalItem.view.omitSummary).toBe(false)
    }
  })

  it('task.created / queued / environment 默认不占行；--verbose 才补诊断行（OUT-WORD-2）', () => {
    const verbose: ProjectionContext = { mode: 'edit', verbose: true }
    const quiet = (type: string, payload: unknown): readonly string[] => {
      const projected = projectEvent(initialPresentationState('task_1'), evt(type, payload), ctx)
      return projected.items.map((item) => (item.kind === 'status-line' ? item.label : item.kind))
    }
    const loud = (type: string, payload: unknown): readonly string[] => {
      const projected = projectEvent(
        initialPresentationState('task_1'),
        evt(type, payload),
        verbose,
      )
      return projected.items.map((item) => (item.kind === 'status-line' ? item.label : item.kind))
    }

    expect(quiet('task.created', samples['task.created'])).toEqual([])
    expect(loud('task.created', samples['task.created'])).toEqual([])
    expect(quiet('task.queued', samples['task.queued'])).toEqual([])
    expect(loud('task.queued', samples['task.queued'])).toEqual(['排队中 · 新任务'])
    expect(quiet('task.environment', samples['task.environment'])).toEqual([])
    expect(loud('task.environment', samples['task.environment'])).toEqual([
      '运行指纹 0123456789a… · 模型 m',
    ])

    // 中间态默认不出行；--verbose 打印原始迁移，带 subtype。
    expect(quiet('task.status_changed', { from: 'queued', to: 'executing' })).toEqual([])
    expect(loud('task.status_changed', { from: 'queued', to: 'executing' })).toEqual([
      '[状态] queued → executing',
    ])
    expect(
      quiet('task.status_changed', { from: null, to: 'completed', subtype: 'success' }),
    ).toEqual([])
    expect(
      loud('task.status_changed', { from: null, to: 'completed', subtype: 'success' }),
    ).toEqual(['[状态] completed (success)'])

    // 白名单节点默认给中文标签。
    expect(quiet('task.status_changed', { from: 'executing', to: 'awaiting_approval' })).toEqual([
      '等待审批',
    ])
    expect(quiet('task.status_changed', { from: 'paused', to: 'cancelling' })).toEqual(['取消中'])
    expect(quiet('task.status_changed', { from: 'paused', to: 'expired' })).toEqual(['已过期'])
    expect(quiet('task.paused', samples['task.paused'])).toEqual(['已暂停'])

    // model.requested 默认不出行（等待心跳接替）；--verbose 才打印请求明细。
    expect(quiet('model.requested', samples['model.requested'])).toEqual([])
    expect(loud('model.requested', samples['model.requested'])).toEqual([
      '模型调用 1 请求：m · 3 条上下文 · 5 个工具 · 流式',
    ])
    expect(
      loud('model.requested', {
        turn: 2,
        model: 'm',
        messages: 4,
        tools: 6,
        streaming: false,
      }),
    ).toEqual(['模型调用 2 请求：m · 4 条上下文 · 6 个工具 · 非流式'])
  })

  it('task.started 用 task.created 记下的标题（截断 80 字）；失败 / 取消记入状态供 projectFinal 使用', () => {
    const created = projectEvent(
      initialPresentationState('task_1'),
      evt('task.created', { title: '修'.repeat(90), mode: 'edit', workspaceRoot: '/w' }),
      ctx,
    )
    expect(created.items).toEqual([])
    const started = projectEvent(created.state, evt('task.started', { from: 'queued' }), ctx)
    const line = started.items[0]
    expect(line?.kind).toBe('status-line')
    if (line?.kind === 'status-line') {
      expect(line.label).toBe(`任务 task_1 开始：${'修'.repeat(79)}…`)
    }

    const failed = projectEvent(
      initialPresentationState('task_1'),
      evt('task.failed', { code: 'BUDGET_EXCEEDED', message: 'Budget exhausted' }),
      ctx,
    )
    expect(failed.state.failure?.code).toBe('BUDGET_EXCEEDED')
    const failedFinal = projectFinal(
      failed.state,
      { exitCode: 1, durationMs: 5, metrics: { counters: {}, timings: {} } },
      ctx,
    )
    const failedItem = failedFinal.items.find((item) => item.kind === 'final')
    expect(failedItem?.kind).toBe('final')
    if (failedItem?.kind === 'final') {
      expect(failedItem.view.failure?.code).toBe('BUDGET_EXCEEDED')
      expect(failedItem.view.subtype).toBe('error_during_execution')
    }

    const cancelled = projectEvent(
      initialPresentationState('task_1'),
      evt('task.cancelled', { reason: '用户中断' }),
      ctx,
    )
    const cancelledFinal = projectFinal(
      cancelled.state,
      { exitCode: 2, durationMs: 5, metrics: { counters: {}, timings: {} } },
      ctx,
    )
    const cancelledItem = cancelledFinal.items.find((item) => item.kind === 'final')
    if (cancelledItem?.kind === 'final') {
      expect(cancelledItem.view.cancel).toEqual({ reasonText: '用户中断' })
    }
  })

  it('畸形载荷不抛异常：字段按空串/省略处理', () => {
    const malformed: [string, unknown][] = [
      ['task.created', null],
      ['task.plan_ready', { plan: 'nope', steps: '3' }],
      ['tool.completed', { tool: 42, status: 'weird', durationMs: 'x' }],
      ['approval.required', null],
      ['validation.completed', { status: 7 }],
      ['task.failed', null],
      ['task.warning', null],
      ['file.changed', { path: 9, additions: 'a' }],
    ]
    for (const [type, payload] of malformed) {
      expect(() =>
        projectEvent(initialPresentationState('task_1'), evt(type, payload), ctx),
      ).not.toThrow()
    }
  })
})
