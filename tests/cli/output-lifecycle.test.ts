/**
 * P3（S1 终态与生命周期）验收：
 *
 * - OUT-TEST-8：memory io 分通道——headless text 的 stdout 只放结果块，不含状态前缀 / 用量 / `$`；
 *   用量脚注在 stderr 末行；json / stream-json 默认 stderr 为空（见 cli.test.ts）。
 * - OUT-WORD-2：task.* 生命周期默认中文节点行；--verbose 补入队原因、运行指纹与原始迁移。
 * - §5.5：终态结果块 + 四选一结论标记；阻塞给 `mod --resume <taskId>` 下一步。
 * - OUT-WORD-9：text 与 TUI 的终态摘要来自同一 `projectFinal`，字段、顺序、词表一致。
 */

import { describe, expect, it } from 'vitest'

import { createMemoryIo } from '../../src/cli/io'
import { createRenderer } from '../../src/cli/ui/output/renderers/index'
import { stripAnsi } from '../../src/cli/ui/shared/text'
import { createScrollbackTuiIo } from '../../src/cli/ui/tui'
import type { BudgetUsage, TaskEvent } from '../../src/shared/contracts'
import type { DriveResult } from '../../src/runtime/driver'
import type { LoopOutcome } from '../../src/runtime/loop/index'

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

const usage: BudgetUsage = {
  rounds: 2,
  toolCalls: 1,
  inputTokens: 12000,
  outputTokens: 128,
  costUsd: 0.0162,
  startedAt: 0,
  repairRounds: 0,
}

function outcome(overrides: Partial<LoopOutcome> = {}): LoopOutcome {
  return {
    status: 'completed',
    subtype: 'success',
    turns: 2,
    permissionDenials: [],
    changedFiles: ['src/a.ts'],
    ...overrides,
  }
}

function resultOf(overrides: Partial<DriveResult> = {}): DriveResult {
  return {
    exitCode: 0,
    durationMs: 1500,
    usage,
    outcome: outcome(),
    metrics: { counters: {}, timings: {} },
    ...overrides,
  }
}

describe('cli/output-lifecycle · 通道职责（OUT-TEST-8 / OUT-CHANNEL-2）', () => {
  it('text：stdout 只放结果块，不含状态前缀 / 用量 / $；用量脚注在 stderr 末行', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io, { mode: 'edit' })
    renderer.onEvent(evt('task.created', { title: '修复登录', mode: 'edit', workspaceRoot: '/w' }))
    renderer.onEvent(evt('task.started', { from: 'queued' }))
    renderer.final('t1', resultOf({ outcome: outcome({ summary: '修好了' }) }))
    await renderer.flush?.()

    const stdout = io.stdoutText()
    expect(stdout).toBe('修好了\n修改文件（1 个）：\n  - src/a.ts\n')
    // 状态前缀、用量与金额不得出现在 stdout。
    expect(stdout).not.toContain('[')
    expect(stdout).not.toContain('tokens')
    expect(stdout).not.toContain('$')
    expect(stdout).not.toContain('模型调用')

    const stderrLines = io.stderrText().trimEnd().split('\n')
    expect(stderrLines).toEqual([
      '任务 t1 开始：修复登录',
      '✓ 完成 · 模型调用 2 · 工具 1 · 输入 12.0k / 输出 128 tokens · $0.0162 · 1.5s',
    ])
  })

  it('结论标记四选一：✓ 完成 / ✗ 失败 / ■ 已中断 / ⏸ 阻塞', async () => {
    const markerOf = async (
      setup: (renderer: ReturnType<typeof createRenderer>, taskId: string) => void,
      result: DriveResult,
    ): Promise<{ stdout: string; footer: string; stderr: string }> => {
      const io = createMemoryIo()
      const renderer = createRenderer('text', io)
      setup(renderer, 't1')
      renderer.final('t1', result)
      await renderer.flush?.()
      const footer = io.stderrText().trimEnd().split('\n').pop() ?? ''
      return { stdout: io.stdoutText(), footer, stderr: io.stderrText() }
    }

    const success = await markerOf(() => {}, resultOf({ durationMs: 1500 }))
    expect(success.footer).toBe(
      '✓ 完成 · 模型调用 2 · 工具 1 · 输入 12.0k / 输出 128 tokens · $0.0162 · 1.5s',
    )

    const failure = await markerOf(
      () => {},
      resultOf({
        exitCode: 1,
        durationMs: 20,
        outcome: outcome({ status: 'failed', subtype: 'error_during_execution' }),
      }),
    )
    expect(failure.footer.startsWith('✗ 失败 · ')).toBe(true)

    const cancelled = await markerOf(
      (renderer) => {
        renderer.onEvent(evt('task.cancelled', { reason: '用户中断' }))
      },
      resultOf({
        exitCode: 2,
        durationMs: 20,
        outcome: outcome({ status: 'cancelled', subtype: 'cancelled' }),
      }),
    )
    expect(cancelled.footer.startsWith('■ 已中断 · ')).toBe(true)

    const blocked = await markerOf(
      () => {},
      resultOf({
        exitCode: 2,
        durationMs: 20,
        outcome: outcome({ status: 'awaiting_approval', subtype: 'approval_required' }),
        pendingApproval: {
          approvalId: 'ap1',
          tool: 'command.run',
          parameterHash: 'h',
          reason: 'Default mode requires interactive confirmation',
          detail: 'npm test',
        },
      }),
    )
    expect(blocked.footer.startsWith('⏸ 阻塞 · ')).toBe(true)
    expect(blocked.stdout).toContain('⏸ 等待审批：运行命令 npm test（ap1）')
    expect(blocked.stdout).toContain('下一步：在交互终端运行 mod --resume t1 批准后继续')
  })
})

describe('cli/output-lifecycle · task.* 生命周期行（OUT-WORD-2）', () => {
  const lifecycleEvents = [
    evt('task.created', { title: '修复登录', mode: 'edit', workspaceRoot: '/w' }),
    evt('task.queued', { reason: 'created' }),
    evt('task.environment', {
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
      tools: [],
      deferredTools: [],
      skills: [],
      rules: [],
      mcpServers: [],
      checks: [],
      promptChars: 1,
    }),
    evt('task.status_changed', { from: 'queued', to: 'executing' }),
    evt('task.status_changed', { from: 'executing', to: 'planning' }),
  ]

  it('默认：created / queued / environment / 中间态都不占行，stderr 保持安静', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io, { mode: 'edit' })
    for (const event of lifecycleEvents) renderer.onEvent(event)
    await renderer.flush?.()
    expect(io.stderrText()).toBe('')
    expect(io.stdoutText()).toBe('')
  })

  it('--verbose：补入队原因、运行指纹与原始状态迁移', async () => {
    const io = createMemoryIo()
    const renderer = createRenderer('text', io, { mode: 'edit', verbose: true })
    for (const event of lifecycleEvents) renderer.onEvent(event)
    renderer.onEvent(evt('task.paused', { from: 'executing' }))
    await renderer.flush?.()
    expect(io.stderrText()).toBe(
      [
        '排队中 · 新任务',
        '运行指纹 0123456789a… · 模型 m',
        '[状态] queued → executing',
        '[状态] executing → planning',
        '已暂停',
        '',
      ].join('\n'),
    )
  })
})

describe('cli/output-lifecycle · text 与 TUI 终态摘要同源（OUT-WORD-9）', () => {
  it('同一 final 结果在行式 text 与 scrollback TUI 下输出逐行相同（忽略颜色）', async () => {
    const finalResult = resultOf({
      durationMs: 1500,
      outcome: outcome({
        validation: {
          status: 'passed',
          checks: [
            { id: 'test', command: ['pnpm', 'test'], status: 'passed', summary: 'ok' },
            { id: 'typecheck', command: ['pnpm', 'typecheck'], status: 'passed', summary: 'ok' },
          ],
          acceptance: [],
        },
        permissionDenials: [{ toolName: 'command.run', reason: 'no tty' }],
      }),
    })

    const textIo = createMemoryIo()
    const textRenderer = createRenderer('text', textIo, { mode: 'edit' })
    textRenderer.final('t1', finalResult)
    await textRenderer.flush?.()
    const textLines = `${textIo.stdoutText()}${textIo.stderrText()}`.trimEnd().split('\n')

    const tuiBase = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(tuiBase, { workspace: '/w', mode: 'edit', columns: 120 })
    tui.final!({ taskId: 't1', ...finalResult })
    tui.close()
    const tuiLines = stripAnsi(`${tuiBase.stdoutText()}${tuiBase.stderrText()}`)
      .trimEnd()
      .split('\n')
      .map((line) => line.trimEnd())

    expect(tuiLines).toEqual(textLines)
    expect(textLines).toEqual([
      '修改文件（1 个）：',
      '  - src/a.ts',
      '验证结果：通过',
      '  ✓ 单元测试 · 通过',
      '  ✓ 类型检查 · 通过',
      '被拒绝的动作：',
      '  - command.run：no tty',
      '✓ 完成 · 模型调用 2 · 工具 1 · 输入 12.0k / 输出 128 tokens · $0.0162 · 1.5s',
    ])
  })
})
