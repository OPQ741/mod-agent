import { describe, expect, it } from 'vitest'
import { createMemoryIo } from '../../src/cli/io'
import { createScrollbackTuiIo } from '../../src/cli/ui/tui'
import {
  applyBoardEvent,
  boardFileTotals,
  createTaskBoard,
  type TaskBoardState,
} from '../../src/cli/ui/task-board'

function event(type: string, payload: Record<string, unknown>) {
  return {
    eventId: `${type}-${Math.random().toString(36).slice(2)}`,
    taskId: 'task_board',
    type,
    timestamp: '2026-12-18T00:00:00.000Z',
    payload,
  } as never
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('cli/ui task-board', () => {
  it('没有计划时按真实事件推进阶段，并累计读取与改动统计', () => {
    let board: TaskBoardState = createTaskBoard('修复用户列表分页问题', 0)
    expect(board.steps.map((step) => [step.id, step.status])).toEqual([
      ['analyze', 'in_progress'],
      ['inspect', 'pending'],
      ['edit', 'pending'],
      ['verify', 'pending'],
    ])

    board = applyBoardEvent(
      board,
      event('tool.started', { callId: 'c1', tool: 'repo.read_file', detail: 'src/a.ts' }),
      1000,
    )
    expect(board.steps.find((step) => step.id === 'inspect')?.status).toBe('in_progress')
    board = applyBoardEvent(
      board,
      event('tool.completed', {
        callId: 'c1',
        tool: 'repo.read_file',
        detail: 'src/a.ts',
        status: 'succeeded',
      }),
      1100,
    )
    board = applyBoardEvent(
      board,
      event('tool.completed', {
        callId: 'c2',
        tool: 'repo.search_text',
        detail: 'useUsers',
        status: 'succeeded',
      }),
      1200,
    )
    expect(board.steps.find((step) => step.id === 'inspect')?.detail).toBe(
      '已读取 1 个文件 · 搜索 1 次',
    )

    board = applyBoardEvent(
      board,
      event('file.changed', { path: 'src/hooks/useUsers.ts', additions: 20, deletions: 8 }),
      1300,
    )
    expect(board.steps.find((step) => step.id === 'edit')?.status).toBe('in_progress')
    expect(boardFileTotals(board)).toEqual({ additions: 20, deletions: 8, known: true })

    board = applyBoardEvent(
      board,
      event('tool.started', { callId: 'c3', tool: 'test.run', detail: 'pnpm test' }),
      1400,
    )
    expect(board.command?.text).toBe('pnpm test')
    expect(board.steps.find((step) => step.id === 'verify')?.status).toBe('in_progress')
    board = applyBoardEvent(
      board,
      event('validation.completed', {
        status: 'passed',
        checks: 3,
        passed: 3,
        failed: 0,
        blocked: 0,
        skipped: 0,
      }),
      1500,
    )
    expect(board.validation?.status).toBe('passed')
    expect(board.steps.find((step) => step.id === 'verify')?.status).toBe('done')
  })

  it('有计划时不按文件改动猜步骤完成度，只采用计划更新', () => {
    let board = createTaskBoard('修复分页', 0)
    board = applyBoardEvent(
      board,
      event('task.plan_ready', {
        revision: 1,
        plan: {
          summary: '修复分页',
          steps: [
            { id: 's1', objective: '检查代码', status: 'in_progress' },
            { id: 's2', objective: '修改代码', status: 'pending' },
          ],
        },
      }),
      1000,
    )
    expect(board.source).toBe('plan')
    expect(board.steps.map((step) => step.status)).toEqual(['in_progress', 'pending'])

    board = applyBoardEvent(
      board,
      event('file.changed', { path: 'src/a.ts', additions: 1, deletions: 0 }),
      1100,
    )
    expect(board.steps.map((step) => step.status)).toEqual(['in_progress', 'pending'])

    board = applyBoardEvent(
      board,
      event('task.plan_updated', {
        revision: 2,
        plan: {
          summary: '修复分页',
          steps: [
            { id: 's1', objective: '检查代码', status: 'done' },
            { id: 's2', objective: '修改代码', status: 'in_progress' },
          ],
        },
      }),
      1200,
    )
    expect(board.steps.map((step) => step.status)).toEqual(['done', 'in_progress'])
  })

  it('看板展示任务、步骤、读取聚合、命令与 Ctrl-C 提示，内部读取不写历史', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 100,
      animate: true,
      spinnerDelayMs: 1,
    })
    tui.taskStarted!('修复用户列表分页问题')
    tui.setStatus('运行中')
    const emit = (type: string, payload: Record<string, unknown>) => tui.event(event(type, payload))

    emit('model.requested', {
      turn: 1,
      model: 'claude-opus-5-5',
      messages: 2,
      tools: 9,
      streaming: true,
    })
    emit('tool.started', {
      callId: 'r1',
      tool: 'repo.read_file',
      detail: 'src/pages/users/index.tsx',
    })
    emit('tool.completed', {
      callId: 'r1',
      tool: 'repo.read_file',
      detail: 'src/pages/users/index.tsx',
      status: 'succeeded',
      durationMs: 8,
    })
    emit('tool.started', {
      callId: 'r2',
      tool: 'repo.search_text',
      detail: 'useUsers',
    })
    emit('tool.completed', {
      callId: 'r2',
      tool: 'repo.search_text',
      detail: 'useUsers',
      status: 'succeeded',
      durationMs: 12,
    })
    await waitFor(() => base.stdoutText().includes('Ctrl-C 停止'))
    const readState = base.stdoutText()
    expect(readState).toContain('修复用户列表分页问题')
    expect(readState).toContain('Working')
    expect(readState).toContain('已读取 1 个文件 · 搜索 1 次')
    expect(readState).toContain('Ctrl-C 停止')
    expect(readState).not.toContain('▶ repo.read_file')
    expect(readState).not.toContain('✓ repo.read_file')

    emit('tool.started', { callId: 'cmd', tool: 'test.run', detail: 'pnpm test' })
    await waitFor(() => base.stdoutText().includes('$ pnpm test'))
    expect(base.stdoutText()).toContain('$ pnpm test')
    emit('tool.completed', {
      callId: 'cmd',
      tool: 'test.run',
      command: 'pnpm test',
      resultSummary: '42 tests passed',
      status: 'succeeded',
      durationMs: 120,
    })
    await waitFor(() => base.stdoutText().includes('$ pnpm test  ✓'))
    const output = base.stdoutText()
    expect(output).toContain('$ pnpm test  ✓ 42 tests passed')
    expect(output).not.toContain('▶ test.run')
    tui.close()
  })

  it('执行中的计划更新只刷新看板，不把整份计划重复写进历史', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 100,
      animate: true,
      spinnerDelayMs: 1,
    })
    tui.taskStarted!('修复分页')
    tui.setStatus('运行中')
    const plan = (summary: string, revision: number, status: string) => ({
      revision,
      plan: {
        summary,
        steps: [{ id: 's1', objective: '修改代码', status }],
      },
    })
    tui.event(event('task.plan_ready', plan('第一版计划', 1, 'in_progress')))
    await waitFor(() => base.stdoutText().includes('第一版计划'))
    tui.event(event('task.plan_updated', plan('第二版计划', 2, 'done')))
    await new Promise((resolve) => setTimeout(resolve, 30))
    const output = base.stdoutText()
    expect(output).toContain('第一版计划')
    expect(output).not.toContain('第二版计划')
    tui.close()
  })

  it('最终摘要集中展示改动文件和逐项验证证据，不重印模型 summary', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit', columns: 120 })
    const emit = (type: string, payload: Record<string, unknown>) => tui.event(event(type, payload))
    tui.taskStarted!('修复用户列表分页问题')
    emit('file.changed', { path: 'src/hooks/useUsers.ts', additions: 18, deletions: 10 })
    emit('file.changed', {
      path: 'src/pages/users/index.tsx',
      additions: 8,
      deletions: 2,
      diff: '@@ -1 +1 @@\n-old\n+new\n',
    })
    emit('validation.started', { checks: ['test', 'typecheck', 'lint'] })
    emit('validation.completed', {
      status: 'passed',
      checks: 3,
      passed: 3,
      failed: 0,
      blocked: 0,
      skipped: 0,
    })
    tui.final!({
      exitCode: 0,
      durationMs: 12_000,
      outcome: {
        changedFiles: ['src/hooks/useUsers.ts', 'src/pages/users/index.tsx'],
        validation: {
          status: 'passed',
          checks: [
            { id: 'test', command: ['pnpm', 'test'], status: 'passed', summary: 'ok' },
            { id: 'typecheck', command: ['pnpm', 'typecheck'], status: 'passed', summary: 'ok' },
            { id: 'lint', command: ['pnpm', 'lint'], status: 'passed', summary: 'ok' },
          ],
          acceptance: [],
        },
        summary: 'MODEL_SUMMARY_SHOULD_NOT_REPEAT',
      },
      usage: {
        rounds: 2,
        toolCalls: 4,
        inputTokens: 1200,
        outputTokens: 300,
        costUsd: 0.01,
        startedAt: 0,
        repairRounds: 0,
      },
    } as never)
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('任务完成')
    expect(output).toContain('修改文件 · 2 个 · +26 / -12')
    expect(output).toContain('src/hooks/useUsers.ts')
    expect(output).toContain('src/pages/users/index.tsx')
    expect(output).toContain('/diff 查看完整改动')
    expect(output).toContain('验证结果')
    expect(output).toContain('✓ 单元测试 · 通过')
    expect(output).toContain('✓ 类型检查 · 通过')
    expect(output).toContain('✓ Lint · 通过')
    expect(output.match(/验证结果/g)).toHaveLength(1)
    expect(output).not.toContain('-old')
    expect(output).not.toContain('MODEL_SUMMARY_SHOULD_NOT_REPEAT')
  })
})
