/**
 * TUI 渲染单元测试。
 *
 * 不碰真实终端：底层仍是 `MemoryIo`，这里只断言"写进去的控制符与屏幕内容"。
 * 关键回归点：
 * - 进入 / 退出备用屏幕必须成对，退出要恢复光标（异常路径由 close 兜底）；
 * - 标题栏要跟着 mode / status 变，事件与错误都要进日志区；
 * - 正在输入时不能把用户敲的字冲掉：ask 前先把 footer 画好。
 */

import { describe, expect, it, vi } from 'vitest'
import { createMemoryIo, type CapturedKey, type CliIo } from '../../src/cli/io'
import { runRepl } from '../../src/cli/ui/repl'
import { createScrollbackTuiIo, createTuiIo, restoreTerminal } from '../../src/cli/ui/tui'
import { displayWidth, stripAnsi } from '../../src/cli/ui/text'
import { readVersion } from '../../src/cli/args'
import { ASCII_LOGO, UNICODE_LOGO } from '../../src/cli/ui/logo'
import type { CliSession } from '../../src/cli/session'
import { AppError } from '../../src/shared/errors'
import { createFakeStdin, delay } from './fake-stdin'

const ESC = String.fromCharCode(0x1b)

/**
 * 取出 Ink 输出的全部整帧：TTY + interactive 下 Ink 每帧都被同步更新标记
 * `?2026h` / `?2026l` 包裹，帧内是当前的整屏内容。
 */
function inkFrames(raw: string): string[] {
  return raw
    .split(`${ESC}[?2026h`)
    .slice(1)
    .map((part) => part.split(`${ESC}[?2026l`)[0] ?? '')
}

function lastInkFrame(raw: string): string {
  const frames = inkFrames(raw)
  return frames[frames.length - 1] ?? ''
}

/** Ink `useCursor().setCursorPosition()` 写出的光标定位后缀：`[<n>A[<col>G[?25h`。 */
const INK_CURSOR_PATTERN = new RegExp(`${ESC}\\[\\d+A${ESC}\\[\\d+G${ESC}\\[\\?25h`)

describe('cli/tui', () => {
  it('默认滚动历史界面保留终端输出、展示工具生命周期且不切换备用屏幕', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'plan',
    })

    tui.event({
      eventId: 'e1',
      taskId: 'task_1',
      type: 'agent.message_delta',
      timestamp: new Date().toISOString(),
      payload: { turn: 1, text: '我先检查项目结构。' },
    } as never)
    tui.event({
      eventId: 'e2',
      taskId: 'task_1',
      type: 'tool.started',
      timestamp: new Date().toISOString(),
      payload: { callId: 'call_1', tool: 'glob' },
    } as never)
    tui.event({
      eventId: 'e3',
      taskId: 'task_1',
      type: 'tool.completed',
      timestamp: new Date().toISOString(),
      payload: { callId: 'call_1', tool: 'glob', status: 'succeeded', durationMs: 12 },
    } as never)
    tui.event({
      eventId: 'e4',
      taskId: 'task_1',
      type: 'file.changed',
      timestamp: new Date().toISOString(),
      payload: { path: 'src/index.ts', additions: 2, deletions: 1 },
    } as never)
    tui.final!({
      exitCode: 0,
      durationMs: 20,
      outcome: { changedFiles: ['src/index.ts'] },
    } as never)
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('我先检查项目结构。')
    expect(output).toContain('✓ glob · 12ms')
    expect(output).not.toContain('▶ glob')
    expect(output).toContain('✓ 完成')
    expect(output).toContain('修改文件（1 个）：')
    expect(output).toContain('  - src/index.ts · +2/-1')
    expect(output).not.toContain('/diff 查看完整改动')
    expect(output).not.toContain('\x1b[?1049h')
    expect(output).not.toContain('\x1b[?1049l')
  })

  it('运行中底部输入行接管键盘：可编辑、Enter 提交，结束后释放按键接管', () => {
    const base = createMemoryIo({ isTty: true })
    let captured: ((key: CapturedKey) => void) | undefined
    let released = false
    const withCapture: CliIo = {
      ...base,
      captureKeys(onKey) {
        captured = onKey
        return () => {
          released = true
          captured = undefined
        }
      },
    }
    const tui = createScrollbackTuiIo(withCapture, {
      workspace: '/w',
      mode: 'edit',
      columns: 80,
      rows: 30,
      animate: true,
      spinnerDelayMs: 0,
    })
    const submitted: string[] = []
    tui.taskStarted?.('修复分页')
    tui.setStatus('运行中')
    tui.setBusyInput?.((line) => submitted.push(line))
    const key = (sequence: string, name?: string): void => {
      captured?.({
        sequence,
        ...(name !== undefined ? { name } : {}),
        ctrl: false,
        meta: false,
        shift: false,
      })
    }
    key('a', 'a')
    key('b', 'b')
    expect(stripAnsi(base.stdoutText())).toContain('❯ ab')
    key('\x7f', 'backspace')
    expect(stripAnsi(base.stdoutText())).toContain('❯ a')
    key('\r', 'return')
    expect(submitted).toEqual(['a'])
    tui.setBusyInput?.(undefined)
    expect(released).toBe(true)
    tui.close()
  })

  it('滚动历史界面启动横幅只打印两行且无多余空行', async () => {
    const home = process.env.HOME ?? process.env.USERPROFILE
    expect(home, '需要用户目录环境变量才能验证 ~ 缩写').toBeTruthy()
    const workspace = `${home}/projects/my-app`
    const base = createMemoryIo({ isTty: true, answers: ['/exit'] })
    const tui = createScrollbackTuiIo(base, { workspace, mode: 'plan' })
    const session = {
      runtime: { workspaceRoot: workspace },
      modelName: 'claude-sonnet-4-5',
      providerInfo: { id: 'anthropic', credentialsPresent: true, authRequired: true, notes: [] },
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: 'plan', tui })
    tui.close()

    expect(code).toBe(0)
    const output = base.stdoutText()
    expect(output).toBe(
      '\x1b]0;✳️ mod-agent · plan\x07' +
        `${UNICODE_LOGO.join('\n')}\n` +
        `🤖 mod-agent v${readVersion()} · claude-sonnet-4-5 · plan\n` +
        '📁 ~/projects/my-app · ✓ 就绪 · 输入任务开始，/help 查看命令\n' +
        `${'─'.repeat(48)}\n`,
    )
    expect(stripAnsi(output).match(/mod-agent/g)).toHaveLength(1)
  })

  it('会话打开前标记的未配置状态进入横幅，不单独占一行', async () => {
    const base = createMemoryIo({ isTty: true, answers: ['/exit'] })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'plan' })
    tui.setStatus('未配置模型')
    const session = {
      runtime: { workspaceRoot: '/w' },
      modelName: 'claude-sonnet-4-5',
      providerInfo: { id: 'anthropic', credentialsPresent: false, authRequired: true, notes: [] },
    } as unknown as CliSession

    await runRepl({ session, io: tui, mode: 'plan', tui })
    tui.close()

    const output = base.stdoutText()
    expect(output).toBe(
      '\x1b]0;✳️ mod-agent · plan · 未配置模型\x07' +
        `${UNICODE_LOGO.join('\n')}\n` +
        `🤖 mod-agent v${readVersion()} · claude-sonnet-4-5 · plan\n` +
        '📁 /w · ⚠ 未配置模型 · 输入任务开始，/help 查看命令\n' +
        `${'─'.repeat(48)}\n`,
    )
    expect(output).not.toMatch(/^状态：/m)
  })

  it('终端支持颜色时启动横幅带图标与 SGR 配色', () => {
    const previousForce = process.env.FORCE_COLOR
    const previousNoColor = process.env.NO_COLOR
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '1'
    try {
      const base = createMemoryIo({ isTty: true })
      const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'plan' })
      tui.splash?.({
        workspace: '/w',
        model: 'claude-sonnet-4-5',
        mode: 'plan',
        status: '就绪',
        version: '1.2.3',
      })
      tui.close()
      const output = base.stdoutText()
      expect(output).toContain('\x1b[')
      expect(output).toContain('✳️ mod-agent · plan')
      expect(stripAnsi(output)).toBe(
        `${UNICODE_LOGO.join('\n')}\n🤖 mod-agent v1.2.3 · claude-sonnet-4-5 · plan\n📁 /w · ✓ 就绪 · 输入任务开始，/help 查看命令\n`,
      )
      // 状态变化同步刷新终端标题
      tui.setStatus('运行中')
      expect(base.stdoutText()).toContain('\x1b]0;✳️ mod-agent · plan · 运行中\x07')
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_COLOR
      else process.env.FORCE_COLOR = previousForce
      if (previousNoColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = previousNoColor
    }
  })

  it('REPL 斜杠命令的彩色输出经 TUI 保留 SGR', async () => {
    const previousForce = process.env.FORCE_COLOR
    const previousNoColor = process.env.NO_COLOR
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '1'
    try {
      const base = createMemoryIo({ isTty: true, answers: ['/model', '/nope', '/exit'] })
      const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'plan' })
      const session = {
        runtime: { workspaceRoot: '/w' },
        modelName: 'claude-sonnet-4-5',
        providerInfo: {
          id: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          credentialsPresent: true,
          authRequired: true,
          notes: [],
        },
      } as unknown as CliSession
      await runRepl({ session, io: tui, mode: 'plan', tui })
      tui.close()
      const output = base.stdoutText()
      expect(output).toContain('\x1b[')
      expect(stripAnsi(output)).toContain(
        '当前模型 claude-sonnet-4-5 · 后端 anthropic · 端点 https://api.anthropic.com',
      )
      const errOutput = base.stderrText()
      expect(errOutput).toContain('\x1b[31m✗')
      expect(stripAnsi(errOutput)).toContain('未知命令：/nope（/help 看全部）')
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_COLOR
      else process.env.FORCE_COLOR = previousForce
      if (previousNoColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = previousNoColor
    }
  })

  it('并发任务的工具启动不会结束另一个任务的 assistant 流', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, { workspace: '.', mode: 'edit', attachResize: false })

    tui.event({
      eventId: 'task-a-delta',
      taskId: 'task-a',
      type: 'agent.message_delta',
      timestamp: '2026-11-30T00:00:00.000Z',
      payload: { turn: 1, text: 'task A is still streaming' },
    } as never)
    tui.event({
      eventId: 'task-b-tool',
      taskId: 'task-b',
      type: 'tool.started',
      timestamp: '2026-11-30T00:00:00.001Z',
      payload: { callId: 'call-b', tool: 'command.run' },
    } as never)

    tui.event({
      eventId: 'task-b-completed',
      taskId: 'task-b',
      type: 'task.completed',
      timestamp: '2026-11-30T00:00:00.002Z',
      payload: {},
    } as never)

    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()
    expect(stripAnsi(base.stdoutText())).toMatch(/task A is still streaming[▏|]/)
  })

  it('成功工具的运行中输出不写进历史，失败时只保留尾部几行', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'edit' })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 'task_progress',
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      } as never)

    emit('started', 'tool.started', { callId: 'call_progress', tool: 'command.run' })
    emit('progress-1', 'tool.progress', {
      callId: 'call_progress',
      tool: 'command.run',
      stream: 'stdout',
      text: 'first\nsecond\nthird\nfourth\nfifth\nsixth\n',
    })
    emit('progress-2', 'tool.progress', {
      callId: 'call_progress',
      tool: 'command.run',
      stream: 'stdout',
      text: 'seventh\npartial',
    })
    emit('completed', 'tool.completed', {
      callId: 'call_progress',
      tool: 'command.run',
      status: 'failed',
      errorCode: 'COMMAND_EXIT_NONZERO',
      errorMessage: 'exit 1',
    })
    tui.close()

    const output = `${base.stdoutText()}${base.stderrText()}`
    expect(output).toContain('stdout │ fourth')
    expect(output).toContain('stdout │ fifth')
    expect(output).toContain('stdout │ partial')
    expect(output).not.toContain('stdout │ first')
    expect(output).toContain('省略 3 行输出')
    expect(output).toContain('$ command.run  ✗ 失败')
    expect(output).toContain('命令退出码非 0')
  })

  it('滚动历史界面展示计划摘要、步骤、受影响文件和验证命令', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'edit' })

    tui.event({
      eventId: 'plan-ready',
      taskId: 'task-plan',
      type: 'task.plan_ready',
      timestamp: '2026-11-30T00:00:00.000Z',
      payload: {
        steps: 2,
        plan: {
          summary: '修复用户列表筛选和分页',
          steps: [
            {
              id: 'inspect',
              objective: '定位筛选状态与请求参数',
              filesLikelyAffected: ['src/pages/users/index.tsx', 'src/api/users.ts'],
              risk: 'low',
            },
            {
              id: 'fix',
              objective: '修复筛选条件变化后的分页重置',
              filesLikelyAffected: ['src/pages/users/index.tsx'],
              risk: 'medium',
            },
          ],
          validation: [{ command: ['npm', 'test'], purpose: '运行回归测试', required: true }],
          requiresApproval: true,
        },
      },
    } as never)
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('修复用户列表筛选和分页')
    expect(output).toContain('定位筛选状态与请求参数')
    expect(output).toContain('src/pages/users/index.tsx')
    expect(output).toContain('npm test')
    expect(output).toContain('该计划需要审批')
  })

  it('并发任务使用相同 tool call id 时不会串联进度缓冲区', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'edit' })
    const emit = (
      eventId: string,
      taskId: string,
      type: string,
      payload: Record<string, unknown>,
    ) =>
      tui.event({
        eventId,
        taskId,
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      } as never)

    emit('a-start', 'task-a', 'tool.started', { callId: 'shared-call', tool: 'command.run' })
    emit('b-start', 'task-b', 'tool.started', { callId: 'shared-call', tool: 'command.run' })
    emit('a-progress', 'task-a', 'tool.progress', {
      callId: 'shared-call',
      stream: 'stdout',
      text: 'output-from-task-a\n',
    })
    emit('b-progress', 'task-b', 'tool.progress', {
      callId: 'shared-call',
      stream: 'stdout',
      text: 'output-from-task-b\n',
    })
    emit('a-complete', 'task-a', 'tool.completed', {
      callId: 'shared-call',
      status: 'failed',
      errorCode: 'COMMAND_EXIT_NONZERO',
    })
    emit('b-complete', 'task-b', 'tool.completed', {
      callId: 'shared-call',
      status: 'failed',
      errorCode: 'COMMAND_EXIT_NONZERO',
    })
    tui.close()

    const output = `${base.stdoutText()}${base.stderrText()}`
    expect(output).toContain('stdout │ output-from-task-a')
    expect(output).toContain('stdout │ output-from-task-b')
  })

  it('滚动历史界面会清除模型输出中的终端控制序列', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'edit' })
    tui.out('safe\x1b]52;c;clipboard\x07text\x1b[2Jend')
    tui.close()
    expect(base.stdoutText()).toContain('safetextend')
    expect(base.stdoutText()).not.toContain('clipboard')
    expect(base.stdoutText()).not.toContain('\x1b[2J')
  })

  it('REPL accepts multiline prompts through /paste', async () => {
    const base = createMemoryIo({
      isTty: true,
      answers: ['/paste', 'first requirement', 'second requirement', '.', '/exit'],
    })
    const tui = createScrollbackTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
    })
    let receivedPrompt = ''
    const session = {
      runtime: { workspaceRoot: 'C:\\work\\repo' },
      runOnce: async ({ prompt }: { prompt: string }) => {
        receivedPrompt = prompt
        return {
          taskId: 'task_paste',
          exitCode: 0,
          outcome: { changedFiles: [] },
          usage: { rounds: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, costUsd: 0 },
          metrics: { counters: {} },
        }
      },
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: 'edit', tui })
    tui.close()

    expect(code).toBe(0)
    expect(receivedPrompt).toBe('first requirement\nsecond requirement')
  })

  it('全屏布局包含标题、事件、错误与输入提示，退出时恢复屏幕', async () => {
    const base = createMemoryIo({ isTty: true })
    const stdin = createFakeStdin()
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 80,
      rows: 16,
      attachResize: false,
      stdin,
    })

    tui.out('hello from tool\n')
    tui.err('permission denied\n')
    tui.setStatus('运行中')
    tui.setMode('plan')

    const pending = tui.ask('允许执行? [1/2/3]')
    await delay(60)
    stdin.write('1')
    await delay(40)
    stdin.write('\r')
    await expect(pending).resolves.toBe('1')
    tui.close()
    // 重复 close 不能二次发退出序列
    tui.close()

    const raw = base.stdoutText()
    expect(raw).toContain('\x1b[?1049h')
    expect(raw).toContain('mod-agent')
    expect(raw).toContain('C:\\work\\repo')
    expect(raw).toContain('plan')
    expect(raw).toContain('运行中')
    expect(raw).toContain('hello from tool')
    expect(raw).toContain('permission denied')
    expect(raw).toContain('允许执行? [1/2/3]')
    // 输入框：圆角边框三行；读输入时把光标定位到框内提示符末尾并显示。
    expect(raw).toContain('╭───')
    expect(raw).toContain('╰───')
    expect(raw).toContain('│ 允许执行? [1/2/3]')
    expect(INK_CURSOR_PATTERN.test(raw)).toBe(true)
    // 常驻底栏：帮助与快捷键。
    expect(stripAnsi(raw)).toContain('/help 命令 · Ctrl-C 中断')
    expect(raw).toContain('\x1b[?1049l')
    expect(raw).toContain('\x1b[?25h')
    expect(raw.split('\x1b[?1049l')).toHaveLength(2)
  })

  it('把连续的流式 delta 合并到同一行，而不是按 token 碎片换行', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 80,
      rows: 16,
      attachResize: false,
    })

    tui.out('Hel')
    tui.out('lo ')
    tui.out('world')
    // 等待合并帧完成；验证最终屏幕行是完整消息，而不是多个 token 行。
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    expect(base.stdoutText()).toContain('Hello world')
  })

  it('全屏 TUI 的助手正文也渲染 Markdown（标题、列表、行内代码）', async () => {
    const previousForce = process.env.FORCE_COLOR
    const previousNoColor = process.env.NO_COLOR
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '1'
    try {
      const base = createMemoryIo({ isTty: true })
      const tui = createTuiIo(base, {
        workspace: 'C:\\work\\repo',
        mode: 'plan',
        columns: 100,
        rows: 20,
        attachResize: false,
      })
      tui.event({
        eventId: 'evt-md',
        taskId: 'task_md',
        type: 'agent.message_delta',
        timestamp: '2026-11-30T00:00:00.000Z',
        payload: {
          turn: 1,
          text: '## 计划\n- 使用 `repo.read_file` 读取\n- **只读**模式\n',
        },
      } as never)
      await new Promise((resolve) => setTimeout(resolve, 60))
      tui.close()

      const raw = base.stdoutText()
      expect(raw).toContain('\x1b[')
      const plain = stripAnsi(raw)
      expect(plain).toContain('▍ 计划')
      expect(plain).toContain('• 使用 repo.read_file 读取')
      expect(plain).toContain('• 只读模式')
      expect(plain).not.toContain('**只读**')
      expect(plain).not.toContain('`repo.read_file`')
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_COLOR
      else process.env.FORCE_COLOR = previousForce
      if (previousNoColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = previousNoColor
    }
  })

  it('滚动历史界面在换行到达前原位刷新半行，正文不再只停在 spinner', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'plan' })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 'task_partial',
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      } as never)

    emit('m1', 'agent.message_delta', { turn: 1, text: '正在生成第一段' })
    const mid = base.stdoutText()
    expect(mid).toContain('\r\x1b[2K')
    expect(mid).toContain('正在生成第一段')
    emit('m2', 'agent.message_delta', { turn: 1, text: '，继续。\n下一行\n' })
    emit('m3', 'model.responded', {
      turn: 1,
      model: 'claude-opus-5-5',
      durationMs: 100,
      inputTokens: 10,
      outputTokens: 5,
      toolCalls: 0,
      stopReason: 'end_turn',
      streamed: true,
    })
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('正在生成第一段，继续。')
    expect(output).toContain('下一行')
    // 模型响应的过程统计只在状态行刷新，不写进滚动历史。
    expect(output).not.toContain('模型响应')
  })

  it('长半行按终端宽度折行刷新并整块清除，不会把同一段英文重复铺满屏幕', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '.',
      mode: 'plan',
      columns: 24,
      rows: 12,
      animate: false,
    })
    const emit = (eventId: string, text: string) =>
      tui.event({
        eventId,
        taskId: 'task_wrap',
        type: 'agent.message_delta',
        timestamp: '2026-11-30T00:00:00.000Z',
        payload: { turn: 1, text },
      } as never)

    emit('m1', '\n')
    emit('m2', 'I can not run the tests in plan mode because this step is blocked')
    emit('m3', ' and needs your approval before executing anything.\n')
    emit('m4', '下一段正常回复\n')
    tui.close()

    const raw = base.stdoutText()
    expect(new RegExp(`\\r${ESC}\\[\\d+A${ESC}\\[J`).test(raw)).toBe(true)
    expect(raw).toContain('AI 回复')
    // 同一段助手回复只出现一次标题，不因半行刷新反复打印。
    expect(raw.match(/AI 回复/g)).toHaveLength(1)
    // 每次原位刷新的半行都已折到终端列宽内，不再依赖终端自动折行。
    const partialRows = [...raw.matchAll(new RegExp(`\\r${ESC}\\[2K([^\\r\\n]*)`, 'g'))].map(
      (match) => match[1] ?? '',
    )
    expect(partialRows.length).toBeGreaterThan(0)
    for (const row of partialRows) expect(displayWidth(row)).toBeLessThanOrEqual(24)
    expect(stripAnsi(raw)).toContain('下一段正常回复')
  })

  it('按稳定 message id 合并 assistant delta，并维护 tool call 生命周期', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 20,
      attachResize: false,
    })
    const event = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 'task_1',
        parentCallId: null,
        seq: 1,
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      })

    event('evt-1', 'agent.message_delta', { turn: 1, text: 'Inspecting ' })
    event('evt-2', 'agent.message_delta', { turn: 1, text: 'the repository' })
    event('evt-3', 'tool.started', { callId: 'call-1', tool: 'command.run', detail: 'pnpm test' })
    event('evt-4', 'tool.progress', {
      callId: 'call-1',
      tool: 'command.run',
      stream: 'stdout',
      text: 'running...\n',
    })
    event('evt-5', 'tool.completed', {
      callId: 'call-1',
      tool: 'command.run',
      command: 'pnpm test',
      resultSummary: '42 tests passed',
      status: 'succeeded',
      durationMs: 12,
    })
    event('evt-6', 'task.completed', { status: 'completed' })
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const raw = base.stdoutText()
    const finalPlain = stripAnsi(lastInkFrame(raw))
    expect(finalPlain).toContain('Inspecting the repository')
    expect(finalPlain).toContain('$ pnpm test ✓ 42 tests passed · 12ms')
    // 两段 delta 复用同一条 turn message，而不是产生两条碎片消息（按最终帧计数，不把多帧重绘算进去）。
    expect(finalPlain.match(/Inspecting the repository/g)).toHaveLength(1)
  })

  it('重复投递相同 eventId 时不会重复追加 assistant delta', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 16,
      attachResize: false,
    })
    const duplicate = {
      eventId: 'evt-duplicate',
      taskId: 'task_dedupe',
      parentCallId: null,
      seq: 1,
      type: 'agent.message_delta',
      timestamp: '2026-11-30T00:00:00.000Z',
      payload: { turn: 1, text: 'once' },
    } as const
    tui.event(duplicate)
    tui.event(duplicate)
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    expect(base.stdoutText()).not.toContain('onceonce')
  })

  it('审批事件使用同一 approval id 从 pending 更新到 resolved', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 16,
      attachResize: false,
    })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 'task_approval',
        parentCallId: null,
        seq: eventId === 'approval-1' ? 1 : 2,
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      })
    emit('approval-1', 'approval.required', {
      approvalId: 'approval-123',
      tool: 'command.run',
      reason: 'Run tests',
    })
    emit('approval-2', 'approval.decided', {
      approvalId: 'approval-123',
      tool: 'command.run',
      decision: 'allowed',
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()
    const raw = base.stdoutText()
    expect(raw).toContain('已批准 · command.run')
    expect(raw).not.toContain('等待审批')
  })

  it('超长单行流式输出会被截断，避免 TUI 日志无限增长', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 80,
      rows: 16,
      attachResize: false,
    })

    tui.out('x'.repeat(20_000))
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    expect(base.stdoutText()).toContain('[line truncated]')
  })

  it('剥离工具输出中的 OSC / DCS / CSI 控制序列，防止终端注入', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 16,
      attachResize: false,
    })

    tui.out(
      'safe ' +
        '\x1b]52;c;clipboard-payload\x07' +
        'text ' +
        '\x1b]8;;https://attacker.example\x1b\\link\x1b]8;;\x1b\\' +
        '\x1bP1;2|private-dcs-payload\x1b\\' +
        '\x1b[2J' +
        '\x1b[?25l' +
        ' end',
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('safe text link end')
    expect(output).not.toContain('clipboard-payload')
    expect(output).not.toContain('attacker.example')
    expect(output).not.toContain('private-dcs-payload')
    expect(output).not.toContain('\x1b]52')
    expect(output).not.toContain('\x1bP')
    // The TUI itself still owns the expected screen lifecycle controls.
    expect(output).toContain('\x1b[?1049h')
    expect(output).toContain('\x1b[?1049l')
  })

  it('strips C1 controls and neutralizes unterminated or fragmented escape sequences', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 16,
      attachResize: false,
    })

    const malicious = [
      '\u009d52;c;c1-clipboard\u009c',
      ' middle ',
      '\u009b2J',
      '\u0090private-c1-dcs\u009c',
      '\x1b]52;c;unterminated-payload',
    ]
    tui.out(`start middle end ${malicious.join('')}`)
    tui.out('\x1b]52;c;split-')
    tui.out('clipboard\x07')
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('start')
    expect(output).toContain('middle')
    expect(output).toContain('end')
    expect(output).not.toContain('c1-clipboard')
    expect(output).not.toContain('private-c1-dcs')
    expect(output).not.toContain('\u009d')
    expect(output).not.toContain('\u009b')
    expect(output).not.toContain('\u0090')
    expect(output).not.toContain('\x1b]52')
    // 输入里的 8-bit CSI 清屏序列已被中和；Ink 自己的整屏清屏走 `\x1b[J`，不会留下 `\x1b[2J`。
    expect(output).not.toContain('\x1b[2J')
  })

  it('非 TTY 不做全屏重绘，只把输出原样交回上层', () => {
    const base = createMemoryIo({ isTty: false })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work',
      mode: 'edit',
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    tui.out('plain\n')
    tui.close()
    // 非 TTY 直通：不能写任何控制符，也不能吞输出
    expect(base.stdoutText()).toContain('plain')
    expect(base.stdoutText()).not.toContain('\x1b[?1049h')
    expect(base.stdoutText()).not.toContain('\x1b[?25h')
  })

  it('REPL 接入 TUI：/mode 与任务运行状态同步到标题栏', async () => {
    const base = createMemoryIo({
      isTty: true,
      answers: ['/mode plan', 'do the thing', '/exit'],
    })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    const session = {
      runtime: {
        workspaceRoot: 'C:\\work\\repo',
        store: { getTask: async () => ({ status: 'completed' }) },
      },
      diff: async () => '',
      doctor: async () => ({}),
      runOnce: async () => {
        // 让 40ms 合并帧有机会把"运行中"画出来，再进入完成态
        await new Promise((resolve) => setTimeout(resolve, 60))
        return {
          taskId: 'task_1',
          exitCode: 0,
          outcome: { changedFiles: [] },
          usage: { rounds: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, costUsd: 0 },
          metrics: { counters: {} },
        }
      },
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: 'edit', tui })
    tui.close()

    expect(code).toBe(0)
    const raw = base.stdoutText()
    expect(raw).toContain('模式已切换为 plan')
    expect(raw).toContain('plan')
    expect(raw).toContain('运行中')
    expect(raw).toContain('do the thing')
  })

  it('REPL 可切换输出风格，并能查询当前值', async () => {
    const base = createMemoryIo({
      isTty: true,
      answers: ['/output-style Concise', '/output-style', '/exit'],
    })
    const tui = createTuiIo(base, {
      workspace: 'C:\\\\work\\\\repo',
      mode: 'edit',
      columns: 100,
      rows: 16,
      attachResize: false,
    })
    let currentStyle = 'default'
    const session = {
      runtime: { workspaceRoot: 'C:\\work\\repo' },
      get outputStyle() {
        return currentStyle
      },
      setOutputStyle(style: string) {
        currentStyle = style
      },
    } as unknown as CliSession
    const code = await runRepl({ session, io: tui, mode: 'edit', tui })
    tui.close()
    expect(code).toBe(0)
    expect(base.stdoutText()).toContain('输出风格已切换为 Concise')
    expect(base.stdoutText()).toContain('当前输出风格：Concise')
    expect(session.outputStyle).toBe('concise')
  })

  it('/doctor 输出人读诊断，而不是原始 JSON', async () => {
    const base = createMemoryIo({ isTty: true, answers: ['/doctor', '/exit'] })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'ask',
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    const session = {
      runtime: { workspaceRoot: 'C:\\work\\repo' },
      doctorText: async () =>
        '模型后端    anthropic · 凭证 缺失\n需要环境变量：ANTHROPIC_API_KEY\n',
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: 'ask', tui })
    tui.close()

    expect(code).toBe(0)
    const raw = base.stdoutText()
    expect(raw).toContain('模型后端')
    expect(raw).toContain('ANTHROPIC_API_KEY')
    expect(raw).not.toContain('"workspaceRoot"')
  })

  it('凭证缺失时停在输入循环，不创建任务也不显示轮次统计', async () => {
    const base = createMemoryIo({ isTty: true, answers: ['解释架构', '/exit'] })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'ask',
      columns: 80,
      rows: 16,
      attachResize: false,
    })
    const session = {
      runtime: { workspaceRoot: 'C:\\work\\repo' },
      runOnce: async () => {
        throw new AppError(
          'MODEL_AUTH_FAILED',
          '[未配置模型凭证]\n当前后端：anthropic\n需要环境变量：ANTHROPIC_API_KEY',
          { details: { reason: 'missing_credentials' } },
        )
      },
    } as unknown as CliSession

    const code = await runRepl({ session, io: tui, mode: 'ask', tui })
    tui.close()

    expect(code).toBe(0)
    const raw = base.stdoutText()
    expect(raw).toContain('未配置模型凭证')
    expect(raw).toContain('ANTHROPIC_API_KEY')
    expect(raw).toContain('未配置模型')
    expect(raw).not.toContain('轮次 1')
  })
})

describe('cli/tui · diff 展示', () => {
  it('file.changed 不中途逐文件刷屏；最终摘要列出文件和增删总计', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit', columns: 60 })
    tui.event({
      eventId: 'd1',
      taskId: 't1',
      type: 'file.changed',
      timestamp: new Date().toISOString(),
      payload: {
        path: 'src/a.ts',
        additions: 2,
        deletions: 1,
        diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n+extra\n same\n',
      },
    } as never)
    expect(base.stdoutText()).toBe('')
    tui.final!({
      exitCode: 0,
      durationMs: 10,
      outcome: { changedFiles: ['src/a.ts'] },
    } as never)
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('修改文件（1 个）：')
    expect(output).toContain('  - src/a.ts · +2/-1')
    expect(output).not.toContain('/diff 查看完整改动')
    expect(output).not.toContain('-old')
    expect(output).not.toContain('+new')
    expect(output).not.toContain('@@ -1,2 +1,3 @@')
  })

  it('没有 diff 时只列路径，不凭空造出改动内容', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit' })
    tui.event({
      eventId: 'd2',
      taskId: 't1',
      type: 'file.changed',
      timestamp: new Date().toISOString(),
      payload: { path: 'src/b.ts' },
    } as never)
    tui.final!({
      exitCode: 0,
      durationMs: 10,
      outcome: { changedFiles: ['src/b.ts'] },
    } as never)
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('修改文件（1 个）：')
    expect(output).toContain('src/b.ts')
    expect(output).not.toContain('@@')
  })

  it('模型正文里的颜色码会被剥掉，不会改写终端配色', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit' })
    tui.out('safe\x1b[31mred\x1b[0m text')
    tui.close()

    expect(base.stdoutText()).toContain('safered text')
    expect(base.stdoutText()).not.toContain('\x1b[31m')
  })
})

describe('cli/tui · 运行中动画与收尾', () => {
  it('长时间等待与重试只在单行状态刷新，不再追加心跳日志', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 100,
      animate: true,
      spinnerDelayMs: 1,
      spinnerHeartbeatMs: 25,
    })
    tui.event({
      eventId: 'm1',
      taskId: 't1',
      type: 'model.requested',
      timestamp: new Date().toISOString(),
      payload: { turn: 1, model: 'claude-opus-5-5', messages: 2, tools: 9, streaming: true },
    } as never)
    tui.event({
      eventId: 'r1',
      taskId: 't1',
      type: 'retry.api',
      timestamp: new Date().toISOString(),
      payload: { attempt: 1, maxRetries: 2, retryDelayMs: 10, error: 'overloaded' },
    } as never)
    await new Promise((resolve) => setTimeout(resolve, 120))
    tui.close()
    const output = `${base.stdoutText()}${base.stderrText()}`
    expect(output).toContain('等待模型响应（重试 1/2）')
    expect(output).toContain('overloaded')
    expect(output).not.toContain('⋯')
    expect(output).not.toContain('已等待')
    // 刷新必须用 \r 覆盖同一行，不能换行堆出多条等待日志。
    expect(output).toContain(`${String.fromCharCode(13, 27)}[2K`)
    expect(output).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /u)
    expect(output.split('\n').filter((line) => /等待模型响应/.test(line))).toHaveLength(1)
  })

  it('运行中的模型请求与工具启动固定在单行状态，不写进滚动历史', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 120,
      animate: true,
      spinnerDelayMs: 1,
    })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 't1',
        type,
        timestamp: new Date().toISOString(),
        payload,
      } as never)
    emit('m1', 'model.requested', {
      turn: 1,
      model: 'claude-opus-5-5',
      messages: 2,
      tools: 9,
      streaming: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(base.stdoutText()).toContain('claude-opus-5-5 · 第 1 轮 · 2 条上下文 · 9 个工具 · 流式')

    emit('s1', 'tool.started', {
      callId: 'c1',
      tool: 'command.run',
      detail: 'pnpm test',
    })
    emit('p1', 'tool.progress', {
      callId: 'c1',
      tool: 'command.run',
      stream: 'stdout',
      text: 'RUN tests\n',
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(base.stdoutText()).toContain('执行 command.run pnpm test')
    expect(base.stdoutText()).toContain('stdout │ RUN tests')
    emit('c1', 'tool.completed', {
      callId: 'c1',
      tool: 'command.run',
      status: 'succeeded',
      durationMs: 12,
    })
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('$ pnpm test  ✓')
    expect(output).toContain('12ms')
    expect(output).not.toContain('▶ command.run')
    expect(output).not.toContain('◷ 请求')
    expect(output).not.toContain('stdout │ RUN tests\n')
  })

  it('内部只读工具成功后不逐条写历史', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit', columns: 100 })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 't1',
        type,
        timestamp: new Date().toISOString(),
        payload,
      } as never)
    emit('s1', 'tool.started', {
      callId: 'c1',
      tool: 'repo.git_status',
      risk: 'read',
      detail: '.',
    })
    emit('s2', 'tool.started', {
      callId: 'c2',
      tool: 'repo.list_files',
      risk: 'read',
      detail: '.',
    })
    emit('c2-done', 'tool.completed', {
      callId: 'c2',
      tool: 'repo.list_files',
      status: 'succeeded',
      durationMs: 8,
      truncated: false,
    })
    tui.close()
    const output = base.stdoutText()
    expect(output).not.toContain('▶ repo.git_status')
    expect(output).not.toContain('▶ repo.list_files')
    expect(output).not.toContain('✓ repo.list_files')
  })

  it('工具失败直接显示人话原因和修复建议，而不是只丢错误码', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'plan', columns: 120 })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 't1',
        type,
        timestamp: new Date().toISOString(),
        payload,
      } as never)
    emit('s1', 'tool.started', {
      callId: 'c1',
      tool: 'repo.edit_file',
      risk: 'workspace_write',
      detail: 'a.ts',
    })
    emit('c1-done', 'tool.completed', {
      callId: 'c1',
      tool: 'repo.edit_file',
      status: 'failed',
      durationMs: 2,
      errorCode: 'READ_BEFORE_EDIT',
      errorMessage: 'Please read /w/a.ts before editing it.',
      truncated: false,
    })
    tui.close()
    const output = `${base.stdoutText()}${base.stderrText()}`
    expect(output).toContain('✗ repo.edit_file a.ts · 失败 · 2ms')
    expect(output).toContain('修改前需先读取该文件')
    expect(output).toContain('READ_BEFORE_EDIT')
  })

  it('运行中显示加载行，任务失败只打印一次原因，收尾统计不重复错误', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 80,
      animate: true,
      spinnerDelayMs: 5,
    })
    tui.splash!({
      workspace: '/w',
      model: 'test-model',
      mode: 'edit',
      status: '就绪',
      version: '0.0.0',
    })
    tui.setStatus('运行中')
    // 等待首帧加载行；高负载下定时器可能被推迟，不能假设 40ms 内一定画出来。
    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 2_000
      const check = (): void => {
        if (base.stdoutText().includes('等待模型响应') || Date.now() >= deadline) resolve()
        else setTimeout(check, 10)
      }
      check()
    })
    tui.event({
      eventId: 'f1',
      taskId: 't1',
      type: 'task.failed',
      timestamp: new Date().toISOString(),
      payload: { code: 'MODEL_AUTH_FAILED', message: 'auth failed' },
    } as never)
    tui.final!({
      exitCode: 1,
      durationMs: 1500,
      usage: {
        rounds: 1,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        startedAt: 0,
        repairRounds: 0,
      },
    })
    tui.setStatus('就绪')
    tui.close()

    const output = base.stdoutText()
    const combined = `${output}${base.stderrText()}`
    expect(output).toContain('等待模型响应')
    expect(output).not.toContain('状态：运行中')
    expect(combined).toContain('✗ 任务失败')
    expect(combined).toContain('模型鉴权失败')
    expect(combined).not.toContain('auth failed')
    expect(combined.match(/模型鉴权失败/g)).toHaveLength(1)
    expect(combined).toContain('✗ 失败')
    expect(combined).toContain('模型调用 1')
    expect(combined).toContain('1.5s')
  })

  it('验证结果用中文说明并标出未授权检查；tokens 分列输入与输出', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit', columns: 120 })
    tui.event({
      eventId: 'v1',
      taskId: 't1',
      seq: 1,
      type: 'validation.started',
      timestamp: new Date().toISOString(),
      payload: { checks: ['typecheck', 'lint'] },
    } as never)
    tui.event({
      eventId: 'v2',
      taskId: 't1',
      seq: 2,
      type: 'validation.completed',
      timestamp: new Date().toISOString(),
      payload: {
        status: 'partial',
        checks: 2,
        passed: 0,
        failed: 0,
        blocked: 2,
        skipped: 0,
        blockedChecks: ['typecheck', 'lint'],
      },
    } as never)
    tui.final!({
      exitCode: 0,
      durationMs: 38200,
      usage: {
        rounds: 1,
        toolCalls: 0,
        inputTokens: 16297,
        outputTokens: 141,
        costUsd: 0.051,
        startedAt: 0,
        repairRounds: 0,
      },
    })
    tui.close()

    const output = base.stdoutText()
    const combined = `${output}${base.stderrText()}`
    expect(combined).toContain('验证部分完成')
    expect(combined).not.toContain('验证：partial')
    expect(combined).toContain('未授权 2')
    expect(combined).toContain('typecheck, lint')
    expect(output).toContain('输入 16.3k / 输出 141')
  })

  it('模型步骤的过程元数据不写进滚动历史，正文仍按 Markdown 渲染', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'plan' })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 'task_model',
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      } as never)

    emit('m1', 'model.requested', {
      turn: 1,
      model: 'claude-opus-5-5',
      messages: 2,
      tools: 18,
      streaming: true,
    })
    emit('m2', 'agent.message_delta', {
      turn: 1,
      text: '目前处于**计划模式**：\n- 使用 `repo.read_file` 查看文件\n',
    })
    emit('m3', 'model.responded', {
      turn: 1,
      model: 'claude-opus-5-5',
      durationMs: 1200,
      inputTokens: 16297,
      outputTokens: 141,
      toolCalls: 1,
      stopReason: 'tool_use',
      streamed: true,
    })
    tui.close()

    const output = base.stdoutText()
    expect(output).not.toContain('claude-opus-5-5')
    expect(output).not.toContain('模型响应')
    expect(output).toContain('计划模式')
    expect(output).not.toContain('**计划模式**')
    expect(output).toContain('• 使用 repo.read_file 查看文件')
    expect(output).not.toContain('`repo.read_file`')
  })

  it('预算耗尽失败给出中文原因和下一步，不直接打印 Budget exhausted', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '.', mode: 'plan' })
    tui.event({
      eventId: 'f1',
      taskId: 'task_budget',
      type: 'task.failed',
      timestamp: '2026-11-30T00:00:00.000Z',
      payload: { code: 'BUDGET_EXCEEDED', message: 'Budget exhausted' },
    } as never)
    tui.close()
    const combined = `${base.stdoutText()}${base.stderrText()}`
    expect(combined).toContain('已达到本次任务的轮次、费用或时长上限')
    expect(combined).toContain('/resume')
    expect(combined).toContain('BUDGET_EXCEEDED')
    expect(combined).not.toContain('Budget exhausted')
  })

  it('启动配置警告排在 banner 之后，而不是抢在启动信息前面', async () => {
    const writes: string[] = []
    const answers = ['/exit']
    const base = {
      isTty: true,
      out: (text: string) => {
        writes.push(text)
      },
      err: (text: string) => {
        writes.push(text)
      },
      ask: async () => answers.shift() ?? null,
      close: () => {},
    }
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'plan' })
    const session = {
      runtime: { workspaceRoot: '/w' },
      modelName: 'claude-sonnet-4-5',
      providerInfo: { id: 'anthropic', credentialsPresent: true, authRequired: true, notes: [] },
    } as unknown as CliSession

    await runRepl({
      session,
      io: tui,
      mode: 'plan',
      tui,
      startupWarnings: ['activeProfile "sub-" 不在 profiles 中'],
    })
    tui.close()

    const combined = writes.join('')
    const bannerIndex = combined.indexOf('mod-agent')
    const warningIndex = combined.indexOf('配置')
    expect(bannerIndex).toBeGreaterThanOrEqual(0)
    expect(warningIndex).toBeGreaterThan(bannerIndex)
    expect(combined).toContain('⚠')
    expect(combined).toContain('activeProfile "sub-" 不在 profiles 中')
  })
})

describe('cli/tui · 任务警告文案', () => {
  const warning = {
    eventId: 'w1',
    taskId: 't1',
    type: 'task.warning',
    timestamp: '2026-11-30T00:00:00.000Z',
    payload: { reason: 'context_compacted', beforeTokens: 9000, afterTokens: 3000, folded: 12 },
  } as const

  it('滚动历史界面用与 text 模式一致的人话描述，而不是原始 message/reason', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'edit' })
    tui.event(warning as never)
    tui.close()

    const output = `${base.stdoutText()}${base.stderrText()}`
    expect(output).toContain('上下文已压缩：9000 → 3000 tokens（折叠 12 条）')
    expect(output).not.toContain('context_compacted')
  })

  it('全屏界面把 task.warning 渲染成同文案的系统警告消息', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 20,
      attachResize: false,
    })
    tui.event(warning as never)
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const plain = stripAnsi(base.stdoutText())
    expect(plain).toContain('⚠ 上下文已压缩：9000 → 3000 tokens（折叠 12 条）')
    expect(plain).not.toContain('context_compacted')
  })

  it('滚动历史界面：setMode 在标题就绪后同步终端标题，相同模式不重复写', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, { workspace: '/w', mode: 'plan' })
    // 标题尚未就绪（还没 splash）：只改内部模式，不写 OSC
    tui.setMode('autopilot')
    expect(base.stdoutText()).not.toContain('\x1b]0;')

    tui.splash?.({
      workspace: '/w',
      model: 'claude-sonnet-4-5',
      mode: 'autopilot',
      status: '就绪',
      version: '1.0.0',
    })
    expect(base.stdoutText()).toContain('\x1b]0;✳️ mod-agent · autopilot\x07')

    const before = base.stdoutText().length
    tui.setMode('autopilot')
    expect(base.stdoutText().slice(before)).toBe('')

    tui.setMode('edit')
    expect(base.stdoutText().slice(before)).toBe('\x1b]0;✳️ mod-agent · edit\x07')
    tui.close()
  })

  it('restoreTerminal 在非 TTY 下不写 stdout，TTY 下恢复光标并退出备用屏', () => {
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    const writes: string[] = []
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
        return true
      })
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      restoreTerminal()
      expect(writes).toEqual([])

      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
      restoreTerminal()
      expect(writes.join('')).toBe('\x1b[?25h\x1b[?1049l')
    } finally {
      writeSpy.mockRestore()
      if (original) Object.defineProperty(process.stdout, 'isTTY', original)
      else Reflect.deleteProperty(process.stdout, 'isTTY')
    }
  })
})

describe('cli/tui · 全屏收尾摘要', () => {
  it('final 输出修改文件、验证结果、审批中断与用量', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 30,
      attachResize: false,
    })
    tui.final!({
      exitCode: 2,
      durationMs: 1500,
      usage: {
        rounds: 3,
        toolCalls: 5,
        costUsd: 0.0123,
        inputTokens: 1200,
        outputTokens: 300,
        startedAt: 0,
        repairRounds: 0,
      },
      outcome: {
        changedFiles: ['src/a.ts'],
        validation: {
          status: 'failed',
          checks: [
            { id: 'typecheck', status: 'passed' },
            { id: 'test', status: 'failed', exitCode: 1 },
          ],
        },
      },
      pendingApproval: { approvalId: 'appr_1', tool: 'shell.exec' },
    } as never)
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const plain = stripAnsi(base.stdoutText())
    expect(plain).toContain('修改文件（1 个）：')
    expect(plain).toContain('src/a.ts')
    expect(plain).toContain('验证结果：未通过')
    expect(plain).toContain('未通过')
    expect(plain).toContain('⏸ 等待审批：')
    expect(plain).toContain('（appr_1）')
    expect(plain).toContain('1.5s')
    expect(plain).toContain('⏸ 阻塞')
    expect(plain).toContain('模型调用 3')
  })

  it('fullscreen 的 final 路径（非滚动历史）同样渲染收尾摘要', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'edit',
      columns: 100,
      rows: 30,
      attachResize: false,
    })
    expect(tui.screen).toBe('fullscreen')
    tui.final?.({
      exitCode: 0,
      durationMs: 200,
      outcome: { changedFiles: [], validation: { status: 'not_run', checks: [] } },
    } as never)
    await new Promise((resolve) => setTimeout(resolve, 60))
    tui.close()

    const plain = stripAnsi(base.stdoutText())
    expect(plain).toContain('✓ 完成')
    expect(plain).toContain('未运行验证')
  })

  it('ASCII 回退：旧控制台能力下横幅、正文与终态摘要全部使用 ASCII 符号', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: 'C:\\work\\repo',
      mode: 'plan',
      columns: 80,
      rows: 30,
      capabilities: { color: 'none', unicode: false, altScreen: true, hyperlinks: false },
    })

    tui.splash?.({
      version: '1.2.3',
      model: 'claude-sonnet-4-5',
      mode: 'plan',
      workspace: 'C:\\work\\repo',
      status: '就绪',
    })
    tui.event({
      eventId: 'e1',
      taskId: 'task_1',
      type: 'agent.message_delta',
      timestamp: new Date().toISOString(),
      payload: { turn: 1, text: '- 第一项\n```ts\nconst a = 1\n```\n' },
    } as never)
    tui.final?.({
      exitCode: 0,
      durationMs: 20,
      outcome: { changedFiles: [] },
    } as never)
    tui.close()

    const output = base.stdoutText()
    expect(output).toContain('AI mod-agent')
    expect(output).toContain('dir C:\\work\\repo')
    expect(output).toContain('+ 就绪')
    expect(output).toContain('* AI 回复')
    expect(output).toContain('- 第一项')
    expect(output).toContain('  +-- ts')
    expect(output).toContain('  | const a = 1')
    expect(output).toContain('+ 完成')
    expect(output).not.toMatch(/[🤖📁✓✗⚠●❯─│╭╰•]/u)
  })

  it('流式半行按 40ms 合并帧：同一帧内多个 delta 只重绘一次，定时器推进后才写屏', () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 60,
      rows: 24,
      animate: true,
      spinnerDelayMs: 1_000_000,
      partialFrameMs: 40,
    })
    vi.useFakeTimers()
    try {
      const delta = (text: string): void =>
        tui.event({
          eventId: 'e',
          taskId: 'task_1',
          type: 'agent.message_delta',
          timestamp: new Date().toISOString(),
          payload: { turn: 1, text },
        } as never)
      delta('第一段')
      delta('第二段')
      expect(base.stdoutText()).not.toContain('第一段')
      expect(base.stdoutText()).not.toContain('第二段')

      vi.advanceTimersByTime(40)
      const painted = base.stdoutText()
      expect(painted).toContain('第一段第二段')
      expect(painted.split('\r\x1b[2K').length - 1).toBe(1)

      vi.advanceTimersByTime(200)
      expect(base.stdoutText().split('\r\x1b[2K').length - 1).toBe(1)
    } finally {
      vi.useRealTimers()
      tui.close()
    }
  })

  it('运行中面板一帧的所有行合并在同一次 stdout 写入里', async () => {
    const memory = createMemoryIo({ isTty: true })
    const writes: string[] = []
    const base: CliIo = {
      ...memory,
      out: (text) => {
        writes.push(text)
        memory.out(text)
      },
    }
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 80,
      rows: 30,
      animate: true,
      spinnerDelayMs: 0,
    })
    tui.taskStarted?.('修复分页')
    tui.setStatus('运行中')
    writes.length = 0
    await new Promise((resolve) => setTimeout(resolve, 130))
    tui.close()

    const frames = writes.filter((text) => text.includes('\r\x1b[2K'))
    expect(frames.length).toBeGreaterThan(0)
    // 面板至少 3 行（标题 + 活动行 + 提示行），单帧应一次写出全部行
    const maxLinesInSingleWrite = Math.max(
      ...frames.map((text) => text.split('\r\x1b[2K').length - 1),
    )
    expect(maxLinesInSingleWrite).toBeGreaterThanOrEqual(3)
  })

  it('滚动历史界面 resize：按旧行数擦除后按新宽度重画正在刷新的半行', async () => {
    const base = createMemoryIo({ isTty: true })
    let trigger: (() => void) | undefined
    const options = {
      workspace: '/w',
      mode: 'edit' as const,
      columns: 40,
      rows: 24,
      animate: true,
      spinnerDelayMs: 1_000_000,
      partialFrameMs: 0,
      subscribeResize: (listener: () => void): (() => void) => {
        trigger = listener
        return () => {}
      },
    }
    const tui = createScrollbackTuiIo(base, options)
    tui.event({
      eventId: 'e1',
      taskId: 'task_1',
      type: 'agent.message_delta',
      timestamp: new Date().toISOString(),
      payload: { turn: 1, text: '一二三四五六七八九十'.repeat(2) },
    } as never)

    const before = base.stdoutText()
    expect(before).toContain('一二三四')
    expect(before.split('\r\x1b[2K').length - 1).toBe(2)

    options.columns = 20
    trigger?.()
    await new Promise((resolve) => setTimeout(resolve, 90))

    const after = base.stdoutText()
    const redraw = after.slice(before.length)
    expect(redraw).toContain('\x1b[1A\x1b[J')
    expect(redraw.split('\r\x1b[2K').length - 1).toBe(3)
    expect(stripAnsi(redraw)).toContain('一二三四')
    tui.close()
  })

  it('全屏新视觉：大 logo、信息行、用户输入背景带、边框输入框与底栏 CPU/内存', async () => {
    const previousForce = process.env.FORCE_COLOR
    const previousNoColor = process.env.NO_COLOR
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '1'
    try {
      const base = createMemoryIo({ isTty: true })
      const stdin = createFakeStdin()
      const tui = createTuiIo(base, {
        workspace: '/w',
        mode: 'plan',
        columns: 100,
        rows: 30,
        attachResize: false,
        stdin,
        systemLoad: () => ({ cpuPercent: 12, memoryPercent: 48 }),
      })
      tui.splash?.({
        workspace: '/w',
        model: 'claude-sonnet-4-5',
        mode: 'plan',
        status: '就绪',
        version: '1.2.3',
      })
      const pending = tui.ask('> ')
      await delay(60)
      stdin.write('hello world')
      await delay(40)
      stdin.write('\r')
      await pending
      tui.event({
        eventId: 'ai-1',
        taskId: 'task_1',
        type: 'agent.message_delta',
        timestamp: new Date().toISOString(),
        payload: { turn: 1, text: 'AI answer' },
      } as never)
      await new Promise((resolve) => setTimeout(resolve, 60))
      tui.close()

      const raw = base.stdoutText()
      const plain = stripAnsi(raw)
      expect(plain).toContain(UNICODE_LOGO[0] ?? '')
      expect(plain).toContain('mod-agent v1.2.3 · claude-sonnet-4-5 · plan')
      expect(plain).toContain('📁 /w · ✓ 就绪 · 输入任务开始，/help 查看命令')
      expect(plain).toContain('╭')
      expect(plain).toContain('╰')
      expect(plain).toContain('│ ❯')
      expect(plain).toContain('CPU 12% · 内存 48% · /help 命令 · Ctrl-C 中断')
      // 用户输入整行带背景色；AI 回复用与提示符呼应的实心圆点开头，并带流式光标。
      expect(plain).toContain('❯ hello world')
      expect(
        new RegExp(
          `${ESC}\\[(?:40|48;5;\\d+|48;2;[\\d;]+)m(?:${ESC}\\[[0-9;]*m)*[^\\r\\n]*hello world`,
        ).test(raw),
      ).toBe(true)
      expect(plain).toMatch(/● AI answer[▏|]/)
      // 读输入时定位到框内提示符末尾并显示光标。
      expect(INK_CURSOR_PATTERN.test(raw)).toBe(true)
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_COLOR
      else process.env.FORCE_COLOR = previousForce
      if (previousNoColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = previousNoColor
    }
  })

  it('全屏输入自己接管按键（Ink stdin），可编辑、移动光标并提交', async () => {
    const memory = createMemoryIo({ isTty: true })
    const stdin = createFakeStdin()
    const tui = createTuiIo(memory, {
      workspace: '/w',
      mode: 'plan',
      columns: 100,
      rows: 30,
      attachResize: false,
      stdin,
    })
    const pending = tui.ask('> ')
    await delay(60)
    // 依次输入：你、好、左方向键、啊、Enter；左移后插入应得到「你啊好」。
    stdin.write('你')
    await delay(30)
    stdin.write('好')
    await delay(30)
    stdin.write('\x1b[D')
    await delay(30)
    stdin.write('啊')
    await delay(30)
    stdin.write('\r')
    await expect(pending).resolves.toBe('你啊好')
    tui.close()
    // Ink 卸载时延迟到微任务里关闭 raw 模式，确保退出后终端回显恢复。
    await delay(10)
    expect(stdin.rawMode).toBe(false)

    const raw = memory.stdoutText()
    const plain = stripAnsi(raw)
    expect(plain).toContain('❯ 你啊好')
    expect(plain).toContain('╰───')
    expect(plain).toContain('Ctrl-C 中断')
    // 输入/光标移动都通过 Ink 重绘并定位光标，而不是走 readline 清屏。
    expect(INK_CURSOR_PATTERN.test(raw)).toBe(true)
    expect(raw).toContain('❯ 你啊')
  })

  it('全屏整帧重绘由 Ink 接管，内部事件不进对话区，final 后收起看板', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: '/w',
      mode: 'plan',
      columns: 100,
      rows: 30,
      attachResize: false,
    })
    const emit = (eventId: string, type: string, payload: Record<string, unknown>) =>
      tui.event({
        eventId,
        taskId: 'task_1',
        parentCallId: null,
        seq: 1,
        type,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload,
      })
    tui.taskStarted?.('你是谁')
    emit('model-req', 'model.requested', { round: 1 })
    emit('model-res', 'model.responded', { round: 1 })
    emit('status', 'task.status_changed', { to: 'running' })
    emit('env', 'task.environment', { configFingerprint: 'abc', promptVersion: 'v1' })
    await delay(60)
    tui.final?.({
      exitCode: 0,
      durationMs: 20,
      outcome: { changedFiles: [] },
    } as never)
    await delay(60)
    tui.close()

    const raw = base.stdoutText()
    const frames = inkFrames(raw)
    expect(frames.length).toBeGreaterThan(0)
    const plain = stripAnsi(raw)
    expect(plain).not.toContain('task status')
    expect(plain).not.toContain('model request')
    expect(plain).not.toContain('model response')
    expect(plain).not.toContain('task.environment')
    // 终态重绘不再残留过期看板，完成摘要出现在最后一帧。
    const lastFrame = stripAnsi(lastInkFrame(raw))
    expect(lastFrame).not.toContain('Working')
    expect(lastFrame).not.toContain('你是谁')
    expect(lastFrame).toContain('✓ 完成')
    // 最后一帧仍是整屏高度：看板原来的行被填空为空白行，而不是留在帧里。
    const lastLines = lastFrame.split('\n')
    expect(lastLines).toHaveLength(30)
    for (let lineIndex = 8; lineIndex < 26; lineIndex += 1) {
      const line = lastLines[lineIndex] ?? ''
      expect(line.trim()).not.toContain('Working')
    }
  })

  it('全屏等待心跳只刷新整帧，不再把“已等待”日志留在对话区', async () => {
    const base = createMemoryIo({ isTty: true })
    const tui = createTuiIo(base, {
      workspace: '/w',
      mode: 'plan',
      columns: 100,
      rows: 30,
      attachResize: false,
      animate: true,
      spinnerDelayMs: 1,
      spinnerHeartbeatMs: 20,
      systemLoad: () => ({ cpuPercent: 5, memoryPercent: 30 }),
    })
    tui.event({
      eventId: 'm1',
      taskId: 'task_1',
      type: 'model.requested',
      timestamp: '2026-11-30T00:00:00.000Z',
      payload: { turn: 1, model: 'claude-sonnet-4-5', messages: 1, tools: 3, streaming: true },
    } as never)
    await delay(110)
    const waitingFrames = inkFrames(base.stdoutText())
    const waitingFrame = stripAnsi(waitingFrames[waitingFrames.length - 1] ?? '')
    expect(waitingFrame).toContain('等待模型响应')
    expect(waitingFrame.split('等待模型响应')).toHaveLength(2)

    tui.final?.({ exitCode: 0, durationMs: 20, outcome: { changedFiles: [] } } as never)
    await delay(70)
    tui.close()

    const raw = base.stdoutText()
    expect(raw).not.toContain('已等待')
    expect(raw).not.toContain('⋯')
    const finalFrame = stripAnsi(lastInkFrame(raw))
    expect(finalFrame).not.toContain('等待模型响应')
    expect(finalFrame).toContain('✓ 完成')
  })

  it('全屏收尾摘要整体弱化为暗色，不抢助手正文的视觉重心', async () => {
    const previousForce = process.env.FORCE_COLOR
    const previousNoColor = process.env.NO_COLOR
    delete process.env.NO_COLOR
    process.env.FORCE_COLOR = '1'
    try {
      const base = createMemoryIo({ isTty: true })
      const tui = createTuiIo(base, {
        workspace: '/w',
        mode: 'plan',
        columns: 100,
        rows: 30,
        attachResize: false,
      })
      tui.final?.({
        exitCode: 0,
        durationMs: 36_000,
        outcome: { changedFiles: [] },
        usage: {
          rounds: 1,
          toolCalls: 0,
          inputTokens: 577,
          outputTokens: 33,
          costUsd: 0.1788,
        },
      } as never)
      await delay(70)
      tui.close()

      const finalRaw = lastInkFrame(base.stdoutText())
      // 暗色 SGR（2m）包住未修改文件与完成脚注，不再用成功绿抢眼；错误 / 警告仍走原样强调。
      expect(finalRaw).toContain('\x1b[2m未修改文件（plan 模式）\x1b[22m')
      expect(finalRaw).toContain(
        '\x1b[2m✓ 完成 · 模型调用 1 · 工具 0 · 输入 577 / 输出 33 tokens · $0.1788 · 36.0s\x1b[22m',
      )
    } finally {
      if (previousForce === undefined) delete process.env.FORCE_COLOR
      else process.env.FORCE_COLOR = previousForce
      if (previousNoColor === undefined) delete process.env.NO_COLOR
      else process.env.NO_COLOR = previousNoColor
    }
  })

  it('全屏 ASCII 回退：窄/旧控制台用 ASCII logo 与 +-| 边框，不出现 Unicode 边框字符', () => {
    const base = createMemoryIo({ isTty: true, answers: ['1'] })
    const tui = createTuiIo(base, {
      workspace: '/w',
      mode: 'plan',
      columns: 100,
      rows: 30,
      attachResize: false,
      capabilities: { color: 'none', unicode: false, altScreen: true, hyperlinks: false },
    })
    tui.splash?.({
      workspace: '/w',
      model: 'claude-sonnet-4-5',
      mode: 'plan',
      status: '就绪',
      version: '1.2.3',
    })
    tui.close()

    const raw = base.stdoutText()
    const plain = stripAnsi(raw)
    expect(plain).toContain((ASCII_LOGO[0] ?? '').trimEnd())
    expect(plain).toContain('+')
    expect(plain).toContain('| >')
    expect(plain).not.toMatch(/[╭╮╰╯│─❯]/u)
    expect(plain).toContain('AI mod-agent v1.2.3 · claude-sonnet-4-5 · plan')
    expect(plain).toContain('dir /w · + 就绪 · 输入任务开始，/help 查看命令')
  })

  it('小窗口不显示大 logo，退回单行标题，仍保留输入框与底栏', () => {
    const base = createMemoryIo({ isTty: true, answers: ['1'] })
    const tui = createTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 60,
      rows: 16,
      attachResize: false,
      systemLoad: () => ({ cpuPercent: 5, memoryPercent: 30 }),
    })
    tui.close()

    const plain = stripAnsi(base.stdoutText())
    expect(plain).not.toContain(UNICODE_LOGO[0] ?? '')
    expect(plain).toContain('mod-agent  /w · edit · 就绪')
    expect(plain).toContain('CPU 5% · 内存 30%')
  })

  it('REPL 未覆盖项：--ascii 用 ASCII 符号，/theme 可切换与校验主题', async () => {
    const base = createMemoryIo({
      isTty: true,
      answers: ['/theme', '/theme mono', '/theme nope', '/model', '/exit'],
    })
    const session = {
      runtime: { workspaceRoot: '/w' },
      modelName: 'claude-sonnet-4-5',
      providerInfo: { id: 'anthropic', credentialsPresent: true, authRequired: true, notes: [] },
    } as unknown as CliSession

    const code = await runRepl({
      session,
      io: base,
      mode: 'plan',
      ascii: true,
      theme: 'default',
    })

    expect(code).toBe(0)
    const output = stripAnsi(base.stdoutText())
    const errors = stripAnsi(base.stderrText())
    expect(output).toContain('AI mod-agent')
    expect(output).toContain('dir /w')
    expect(output).toContain('当前主题：default')
    expect(output).toContain('主题已切换为 mono')
    expect(errors).toContain('用法：/theme default | high-contrast | mono')
    expect(output).toContain('AI 当前模型 claude-sonnet-4-5')
    expect(output).not.toMatch(/[🤖📁✓✗⚠🎨]/u)
  })
})
