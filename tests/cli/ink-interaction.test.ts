import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryIo, type CliIo, type CliSelectOption } from '../../src/cli/io'
import { createScrollbackTuiIo, createTuiIo } from '../../src/cli/ui/tui'
import { stripAnsi } from '../../src/cli/ui/shared/text'
import { createFakeStdin, delay, type FakeStdin } from './fake-stdin'

const ESC = String.fromCharCode(0x1b)

function inkFrames(raw: string): string[] {
  return raw
    .split(`${ESC}[?2026h`)
    .slice(1)
    .map((part) => part.split(`${ESC}[?2026l`)[0] ?? '')
}

function lastPlain(base: CliIo & { stdoutText: () => string }): string {
  const frames = inkFrames(base.stdoutText())
  return stripAnsi(frames[frames.length - 1] ?? '')
}

const SELECT_OPTIONS: readonly CliSelectOption[] = [
  { value: '1', label: '允许一次' },
  { value: '2', label: '总是允许' },
  { value: '3', label: '拒绝' },
]

function setup(overrides: { subscribeResize?: (listener: () => void) => () => void } = {}): {
  base: ReturnType<typeof createMemoryIo>
  stdin: FakeStdin
  tui: ReturnType<typeof createTuiIo>
} {
  const base = createMemoryIo({ isTty: true })
  const stdin = createFakeStdin()
  const tui = createTuiIo(base, {
    workspace: '/w',
    mode: 'edit',
    columns: 100,
    rows: 30,
    attachResize: false,
    stdin,
    ...(overrides.subscribeResize ? { subscribeResize: overrides.subscribeResize } : {}),
  })
  return { base, stdin, tui }
}

describe('createTuiIo（React Ink 全屏实现）交互', () => {
  it('审批选择菜单：展示问题与选项，↑/Enter 切换并确认，结束后恢复输入框', async () => {
    const { base, stdin, tui } = setup()
    await delay(20)
    const pending = tui.select?.('允许执行命令?', SELECT_OPTIONS, 2)
    expect(pending).toBeDefined()
    await delay(60)
    const menuFrame = lastPlain(base)
    expect(menuFrame).toContain('允许执行命令?')
    expect(menuFrame).toContain('↑/↓ 选择 · Enter 确认 · 数字键直接确认 · Esc 取消')
    expect(menuFrame).toContain('1. 允许一次')
    expect(menuFrame).toContain('❯ 3. 拒绝')
    expect(menuFrame).not.toContain('❯ 输入任务开始')

    stdin.write(`${ESC}[A`) // 上移一项：3 → 2
    await delay(40)
    expect(lastPlain(base)).toContain('❯ 2. 总是允许')

    stdin.write('\r')
    await expect(pending).resolves.toBe('2')
    await delay(40)
    expect(lastPlain(base)).not.toContain('允许执行命令?')
    expect(lastPlain(base)).toContain('输入任务开始')
    tui.close()
  })

  it('审批选择菜单：数字键直接确认、Esc 取消、空选项直接返回 null', async () => {
    const { stdin, tui } = setup()
    await delay(20)

    const numeric = tui.select?.('确认执行?', SELECT_OPTIONS, 0)
    await delay(40)
    stdin.write('3')
    await expect(numeric).resolves.toBe('3')

    await delay(20)
    const cancelled = tui.select?.('取消测试?', SELECT_OPTIONS, 0)
    await delay(40)
    stdin.write(`${ESC}`) // 单独 ESC：Ink 会在 20ms 缓冲后作为 escape 键派发
    await expect(cancelled).resolves.toBeNull()

    await expect(tui.select?.('没有选项?', [])).resolves.toBeNull()
    tui.close()
  })

  it('读输入支持上翻历史、Ctrl-U 清空与 Ctrl-D 结束', async () => {
    const { stdin, tui } = setup()
    await delay(20)

    const first = tui.ask('> ')
    await delay(40)
    stdin.write('first task')
    await delay(30)
    stdin.write('\r')
    await expect(first).resolves.toBe('first task')

    await delay(30)
    const second = tui.ask('> ')
    await delay(40)
    stdin.write(`${ESC}[A`) // 上翻历史
    await delay(40)
    stdin.write('\r')
    await expect(second).resolves.toBe('first task')

    await delay(30)
    const cleared = tui.ask('> ')
    await delay(40)
    stdin.write('abc')
    await delay(30)
    stdin.write('\x15') // Ctrl-U 清空
    await delay(30)
    stdin.write('xy')
    await delay(30)
    stdin.write('\r')
    await expect(cleared).resolves.toBe('xy')

    await delay(30)
    const eof = tui.ask('> ')
    await delay(40)
    stdin.write('\x04') // 空输入 Ctrl-D
    await expect(eof).resolves.toBeNull()
    tui.close()
  })

  it('读输入 Ctrl-C 结束当前等待并向上转发 SIGINT', async () => {
    const { stdin, tui } = setup()
    await delay(20)
    const onSigint = vi.fn()
    process.once('SIGINT', onSigint)
    try {
      const pending = tui.ask('> ')
      await delay(40)
      stdin.write('\x03')
      await expect(pending).resolves.toBeNull()
      expect(onSigint).toHaveBeenCalledTimes(1)
    } finally {
      process.removeListener('SIGINT', onSigint)
      tui.close()
    }
  })

  it('运行中快速输入：占位提示、退格编辑、Enter 提交给 busyInputHandler', async () => {
    const { base, stdin, tui } = setup()
    await delay(20)
    const submitted: string[] = []
    tui.setBusyInput?.((line) => submitted.push(line))
    await delay(40)
    expect(lastPlain(base)).toContain('输入 /status 查看状态 · Ctrl-C 停止')

    stdin.write('st')
    await delay(40)
    stdin.write('\x7f') // 退格
    await delay(40)
    stdin.write('a')
    await delay(30)
    stdin.write('t')
    await delay(60)
    expect(lastPlain(base)).toContain('sat')
    stdin.write('\r')
    await delay(40)
    expect(submitted).toEqual(['sat'])

    tui.setBusyInput?.(undefined)
    await delay(30)
    expect(lastPlain(base)).toContain('输入任务开始')
    tui.close()
  })

  it('关闭时清理未完成的输入/选择、取消 resize 订阅，关闭后忽略输入', async () => {
    let unsubscribed = false
    let resizeListener: (() => void) | undefined
    const { stdin, tui } = setup({
      subscribeResize: (listener) => {
        resizeListener = listener
        return () => {
          unsubscribed = true
        }
      },
    })
    resizeListener?.() // 触发去抖计时器路径
    await delay(80)

    const pendingAsk = tui.ask('> ')
    await delay(30)
    stdin.write('ignored after close')
    tui.close()
    await expect(pendingAsk).resolves.toBeNull()
    expect(unsubscribed).toBe(true)
    // close 之后的输入不应抛错。
    stdin.write('\r')

    const { stdin: stdin2, tui: tui2 } = setup()
    await delay(20)
    const pendingSelect = tui2.select?.('关闭中的选择?', SELECT_OPTIONS, 0)
    await delay(40)
    tui2.close()
    await expect(pendingSelect).resolves.toBeNull()
    stdin2.write('\r')
  })

  it('无 raw 模式 stdin 时退回复用 base.select，并保留主题/状态等门面方法', async () => {
    const memory = createMemoryIo({ isTty: true })
    const select = vi.fn(
      async (_q: string, options: readonly CliSelectOption[], index?: number) => {
        return options[index ?? 0]?.value ?? null
      },
    )
    const base: CliIo = { ...memory, select }
    const tui = createTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 80,
      rows: 24,
      attachResize: false,
      stdin: new PassThrough(),
    })
    await expect(tui.select?.('选择?', SELECT_OPTIONS, 1)).resolves.toBe('2')
    expect(select).toHaveBeenCalledTimes(1)

    tui.splash?.({
      workspace: '/w',
      model: 'claude-sonnet-4-5',
      mode: 'edit',
      status: '就绪',
      version: '1.2.3',
    })
    tui.setTheme?.('mono')
    tui.setMode('plan')
    tui.setStatus('运行中')
    expect(tui.getStatus?.()).toBe('运行中')
    expect(tui.getRunningStatus?.()).toContain('已运行')
    tui.setStatus('就绪')
    tui.close()
  })
})

describe('createScrollbackTuiIo（React Ink 滚动历史实现）交互', () => {
  function setupScrollback(): {
    base: ReturnType<typeof createMemoryIo>
    stdin: ReturnType<typeof createFakeStdin>
    tui: ReturnType<typeof createScrollbackTuiIo>
  } {
    const base = createMemoryIo({ isTty: true })
    const stdin = createFakeStdin()
    const tui = createScrollbackTuiIo(base, {
      workspace: '/w',
      mode: 'edit',
      columns: 100,
      rows: 30,
      attachResize: false,
      stdin,
    })
    return { base, stdin, tui }
  }

  it('滚动模式读输入：Ink 输入行回显、用户输入进静态历史并支持上翻历史', async () => {
    const { base, stdin, tui } = setupScrollback()
    await delay(20)

    const first = tui.ask('> ')
    await delay(40)
    expect(stripAnsi(base.stdoutText())).toContain('❯')
    stdin.write('first task')
    await delay(40)
    stdin.write('\r')
    await expect(first).resolves.toBe('first task')
    await delay(50)
    expect(stripAnsi(base.stdoutText())).toContain('❯ first task')

    const second = tui.ask('> ')
    await delay(40)
    stdin.write(`${ESC}[A`)
    await delay(40)
    stdin.write('\r')
    await expect(second).resolves.toBe('first task')
    tui.close()
  })

  it('滚动模式选择菜单：↑/Enter 确认写入历史，Esc 取消', async () => {
    const { base, stdin, tui } = setupScrollback()
    await delay(20)

    const pending = tui.select?.('允许执行命令?', SELECT_OPTIONS, 2)
    await delay(60)
    expect(stripAnsi(base.stdoutText())).toContain('❯ 3. 拒绝')
    expect(stripAnsi(base.stdoutText())).toContain('允许执行命令?')
    stdin.write(`${ESC}[A`)
    await delay(50)
    expect(stripAnsi(base.stdoutText())).toContain('❯ 2. 总是允许')
    stdin.write('\r')
    await expect(pending).resolves.toBe('2')
    await delay(50)
    expect(stripAnsi(base.stdoutText())).toContain('已选择 2 总是允许')

    const cancelled = tui.select?.('取消测试?', SELECT_OPTIONS, 0)
    await delay(50)
    stdin.write(`${ESC}`)
    await expect(cancelled).resolves.toBeNull()
    await delay(50)
    expect(stripAnsi(base.stdoutText())).toContain('已取消')
    tui.close()
  })

  it('滚动模式普通提问提交后把提示与答案写入历史，Ctrl-C 结束等待', async () => {
    const { base, stdin, tui } = setupScrollback()
    await delay(20)

    const answer = tui.ask('命名? ')
    await delay(40)
    stdin.write('demo')
    await delay(30)
    stdin.write('\r')
    await expect(answer).resolves.toBe('demo')
    await delay(50)
    expect(stripAnsi(base.stdoutText())).toContain('命名? demo')

    const onSigint = vi.fn()
    process.once('SIGINT', onSigint)
    try {
      const pending = tui.ask('> ')
      await delay(40)
      stdin.write('\x03')
      await expect(pending).resolves.toBeNull()
      expect(onSigint).toHaveBeenCalledTimes(1)
    } finally {
      process.removeListener('SIGINT', onSigint)
      tui.close()
    }
  })
})
