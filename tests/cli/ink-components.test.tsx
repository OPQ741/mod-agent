import { describe, expect, it, vi } from 'vitest'
import { render } from 'ink-testing-library'
import { App } from '../../src/cli/ui/tui/fullscreen/components/App'
import { Header } from '../../src/cli/ui/tui/fullscreen/components/Header'
import { InputBox } from '../../src/cli/ui/tui/fullscreen/components/InputBox'
import { SelectMenu } from '../../src/cli/ui/tui/fullscreen/components/SelectMenu'
import { StatusBar } from '../../src/cli/ui/tui/fullscreen/components/StatusBar'
import { TaskBoard } from '../../src/cli/ui/tui/fullscreen/components/TaskBoard'
import { Transcript } from '../../src/cli/ui/tui/fullscreen/components/Transcript'
import type { ScreenModel } from '../../src/cli/ui/tui/fullscreen/model'
import { delay } from './fake-stdin'

function screenModel(overrides: Partial<ScreenModel> = {}): ScreenModel {
  return {
    columns: 40,
    rows: 10,
    header: ['mod-agent  /w · edit · 就绪'],
    body: [{ text: '正文一行', band: false }],
    bodyRows: 1,
    board: [],
    inputBox: { top: '╭──╮', middle: '│ ❯ hi │', bottom: '╰──╯' },
    footer: 'CPU 5% · 内存 30% · /help 命令 · Ctrl-C 中断',
    ...overrides,
  }
}

describe('React Ink TUI 组件', () => {
  it('Header / Transcript / TaskBoard / InputBox / SelectMenu / StatusBar 各自渲染传入的行', () => {
    const header = render(<Header lines={['标题一', '标题二']} />)
    expect(header.lastFrame()).toContain('标题一')
    expect(header.lastFrame()).toContain('标题二')
    header.unmount()

    const transcript = render(
      <Transcript
        lines={[
          { text: '用户消息', band: true },
          { text: '助手回复', band: false },
        ]}
        height={2}
        columns={40}
      />,
    )
    expect(transcript.lastFrame()).toContain('用户消息')
    expect(transcript.lastFrame()).toContain('助手回复')
    transcript.unmount()

    const emptyBoard = render(<TaskBoard lines={[]} />)
    expect(emptyBoard.lastFrame() ?? '').toBe('')
    emptyBoard.unmount()
    const board = render(<TaskBoard lines={['修 bug · Working · 1.0s', '  ✓ 分析']} />)
    expect(board.lastFrame()).toContain('修 bug · Working · 1.0s')
    expect(board.lastFrame()).toContain('✓ 分析')
    board.unmount()

    const input = render(<InputBox model={{ top: '╭──╮', middle: '│ ❯ x │', bottom: '╰──╯' }} />)
    expect(input.lastFrame()).toContain('╭──╮')
    expect(input.lastFrame()).toContain('│ ❯ x │')
    expect(input.lastFrame()).toContain('╰──╯')
    input.unmount()

    const select = render(
      <SelectMenu model={{ lines: ['╭────╮', '│ 允许执行? │', '│ ❯ 1. 允许 │', '╰────╯'] }} />,
    )
    expect(select.lastFrame()).toContain('允许执行?')
    expect(select.lastFrame()).toContain('❯ 1. 允许')
    select.unmount()

    const status = render(<StatusBar line="底栏状态" />)
    expect(status.lastFrame()).toContain('底栏状态')
    status.unmount()
  })

  it('App 依次渲染头部、正文、看板、输入框与底栏', () => {
    const view = render(
      <App model={screenModel({ board: ['任务看板行'] })} onKey={() => {}} inputActive={false} />,
    )
    const frame = view.lastFrame() ?? ''
    expect(frame).toContain('mod-agent  /w · edit · 就绪')
    expect(frame).toContain('正文一行')
    expect(frame).toContain('任务看板行')
    expect(frame).toContain('│ ❯ hi │')
    expect(frame).toContain('CPU 5% · 内存 30%')
    view.unmount()
  })

  it('App 在选择菜单出现时不渲染输入框，并把 stdin 按键转发给 onKey', async () => {
    const onKey = vi.fn()
    const view = render(
      <App
        model={screenModel({
          selectMenu: { lines: ['╭────╮', '│ 允许执行? │', '│ ❯ 1. 允许 │', '╰────╯'] },
        })}
        onKey={onKey}
        inputActive
      />,
    )
    await delay(20)
    const frame = view.lastFrame() ?? ''
    expect(frame).toContain('允许执行?')
    expect(frame).not.toContain('│ ❯ hi │')

    view.stdin.write('a')
    await delay(30)
    expect(onKey).toHaveBeenCalled()
    expect(onKey.mock.calls[0]?.[0]).toBe('a')
    view.unmount()
  })

  it('App 在 inputActive=false 时不监听输入（避免无 raw 模式的流上抛错）', async () => {
    const onKey = vi.fn()
    const view = render(<App model={screenModel()} onKey={onKey} inputActive={false} />)
    await delay(20)
    view.stdin.write('a')
    await delay(30)
    expect(onKey).not.toHaveBeenCalled()
    view.unmount()
  })
})
