import { describe, expect, it } from 'vitest'
import { createPaletteFor } from '../../src/cli/ui/shared/color'
import type { TerminalCapabilities } from '../../src/cli/ui/shared/capabilities'
import { classifyEditorKey, type TuiKey } from '../../src/cli/ui/tui/input/keys'
import { LineEditor } from '../../src/cli/ui/tui/input/line-editor'
import {
  buildScreenModel,
  type InputSnapshot,
  type ScreenInput,
} from '../../src/cli/ui/tui/fullscreen/model'
import { displayWidth } from '../../src/cli/ui/shared/text'
import { selectSymbols } from '../../src/cli/ui/shared/symbols'
import { createTaskBoard, type TaskBoardState } from '../../src/cli/ui/tui/task-board'
import type { TuiEntry } from '../../src/cli/ui/tui/shared'

const CAPS: TerminalCapabilities = {
  color: 'none',
  unicode: true,
  altScreen: true,
  hyperlinks: false,
}
const SYMBOLS = selectSymbols(CAPS)
const PALETTE = createPaletteFor(CAPS)

const IDLE_INPUT: InputSnapshot = {
  reading: false,
  prompt: `${SYMBOLS.prompt} `,
  chars: [],
  cursor: 0,
  busyMode: false,
  busyBuffer: '',
}

function screenInput(overrides: Partial<ScreenInput> = {}): ScreenInput {
  const base: ScreenInput = {
    columns: 80,
    rows: 24,
    workspace: '/w',
    mode: 'edit',
    status: '就绪',
    capabilities: CAPS,
    symbols: SYMBOLS,
    palette: PALETTE,
    entries: [],
    board: createTaskBoard(),
    spinner: { active: false, frame: '', label: '', startedAt: 0 },
    now: 0,
    input: IDLE_INPUT,
  }
  return { ...base, ...overrides }
}

function key(overrides: Partial<TuiKey> = {}): TuiKey {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageUp: false,
    pageDown: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    ...overrides,
  }
}

describe('LineEditor', () => {
  it('在光标处插入可打印文本并忽略控制字符，按码点编辑不拆断 emoji', () => {
    const editor = new LineEditor()
    expect(editor.insert('\x00\x1b\x7f')).toBe(false)
    expect(editor.insert('a😀b')).toBe(true)
    expect(editor.text).toBe('a😀b')
    expect(editor.cursorIndex).toBe(3)
    // 左移一格是 emoji 这个码点；退格一次只删掉 emoji，而不是拆掉半个代理对。
    expect(editor.moveLeft()).toBe(true)
    expect(editor.backspace()).toBe(true)
    expect(editor.text).toBe('ab')
    expect(editor.cursorIndex).toBe(1)
    expect(editor.charList).toEqual(['a', 'b'])
  })

  it('覆盖光标移动、删除与清空的边界返回值', () => {
    const editor = new LineEditor()
    expect(editor.backspace()).toBe(false)
    expect(editor.deleteForward()).toBe(false)
    expect(editor.moveLeft()).toBe(false)
    expect(editor.moveRight()).toBe(false)
    expect(editor.moveHome()).toBe(false)
    expect(editor.moveEnd()).toBe(false)
    expect(editor.clear()).toBe(false)

    editor.insert('abc')
    expect(editor.moveHome()).toBe(true)
    expect(editor.cursorIndex).toBe(0)
    expect(editor.moveHome()).toBe(false)
    expect(editor.moveLeft()).toBe(false)
    expect(editor.deleteForward()).toBe(true)
    expect(editor.text).toBe('bc')
    expect(editor.moveEnd()).toBe(true)
    expect(editor.moveEnd()).toBe(false)
    expect(editor.moveRight()).toBe(false)
    expect(editor.moveLeft()).toBe(true)
    expect(editor.backspace()).toBe(true)
    expect(editor.text).toBe('c')
    expect(editor.clear()).toBe(true)
    expect(editor.text).toBe('')
  })

  it('历史只记非空输入，上翻/下翻恢复草稿，超过 100 条丢弃最旧记录', () => {
    const editor = new LineEditor()
    expect(editor.historyUp()).toBe(false)
    expect(editor.historyDown()).toBe(false)
    editor.remember('   ')
    expect(editor.historyEntries()).toEqual([])

    editor.remember('one')
    editor.remember('two')
    editor.reset()
    editor.insert('draft')
    expect(editor.historyUp()).toBe(true)
    expect(editor.text).toBe('two')
    expect(editor.historyUp()).toBe(true)
    expect(editor.text).toBe('one')
    expect(editor.historyUp()).toBe(false)
    expect(editor.historyDown()).toBe(true)
    expect(editor.text).toBe('two')
    expect(editor.historyDown()).toBe(true)
    expect(editor.text).toBe('draft')
    expect(editor.historyDown()).toBe(false)

    for (let index = 0; index < 120; index += 1) editor.remember(`task-${index}`)
    expect(editor.historyEntries()).toHaveLength(100)
    expect(editor.historyEntries()[0]).toBe('task-20')
  })
})

describe('classifyEditorKey', () => {
  it('Ctrl 组合键归一化为 sigint/eof/clear/home/end/ignore', () => {
    expect(classifyEditorKey('c', key({ ctrl: true }))).toEqual({ kind: 'sigint' })
    expect(classifyEditorKey('d', key({ ctrl: true }))).toEqual({ kind: 'eof' })
    expect(classifyEditorKey('u', key({ ctrl: true }))).toEqual({ kind: 'clear' })
    expect(classifyEditorKey('a', key({ ctrl: true }))).toEqual({ kind: 'home' })
    expect(classifyEditorKey('e', key({ ctrl: true }))).toEqual({ kind: 'end' })
    expect(classifyEditorKey('x', key({ ctrl: true }))).toEqual({ kind: 'ignore' })
  })

  it('方向键、编辑键与特殊键映射到对应编辑器命令', () => {
    expect(classifyEditorKey('', key({ return: true }))).toEqual({ kind: 'return' })
    expect(classifyEditorKey('', key({ backspace: true }))).toEqual({ kind: 'backspace' })
    expect(classifyEditorKey('', key({ delete: true }))).toEqual({ kind: 'delete' })
    expect(classifyEditorKey('', key({ leftArrow: true }))).toEqual({ kind: 'left' })
    expect(classifyEditorKey('', key({ rightArrow: true }))).toEqual({ kind: 'right' })
    expect(classifyEditorKey('', key({ home: true }))).toEqual({ kind: 'home' })
    expect(classifyEditorKey('', key({ end: true }))).toEqual({ kind: 'end' })
    expect(classifyEditorKey('', key({ upArrow: true }))).toEqual({ kind: 'up' })
    expect(classifyEditorKey('', key({ downArrow: true }))).toEqual({ kind: 'down' })
    expect(classifyEditorKey('', key({ meta: true }))).toEqual({ kind: 'ignore' })
    expect(classifyEditorKey('', key({ escape: true }))).toEqual({ kind: 'ignore' })
    expect(classifyEditorKey('', key({ tab: true }))).toEqual({ kind: 'ignore' })
    expect(classifyEditorKey('', key({ pageUp: true }))).toEqual({ kind: 'ignore' })
    expect(classifyEditorKey('', key({ pageDown: true }))).toEqual({ kind: 'ignore' })
  })

  it('普通输入剔除控制字符后作为可打印文本插入', () => {
    expect(classifyEditorKey('你a', key())).toEqual({ kind: 'insert', text: '你a' })
    expect(classifyEditorKey('\x1b\x7f\x00', key())).toEqual({ kind: 'ignore' })
    expect(classifyEditorKey('', key())).toEqual({ kind: 'ignore' })
  })
})

describe('buildScreenModel', () => {
  it('大窗口展示 logo 与两行信息，空闲输入框为占位提示且无光标', () => {
    const model = buildScreenModel(screenInput())
    expect(model.header).toHaveLength(8)
    expect(model.header.join('\n')).toContain('mod-agent')
    expect(model.header.join('\n')).toContain('输入任务开始，/help 查看命令')
    expect(model.inputBox?.middle).toContain(`❯ 输入任务开始，/help 查看命令`)
    // 整行不越过终端列宽；长工作区路径只收窄路径尾部，固定引导文案保持完整。
    for (const line of [...model.header, model.footer, ...model.body.map((item) => item.text)]) {
      expect(displayWidth(line)).toBeLessThanOrEqual(model.columns)
    }
    expect(model.cursor).toBeUndefined()
    expect(model.footer).toContain('/help 命令 · Ctrl-C 中断')
    expect(model.body).toHaveLength(model.bodyRows)
  })

  it('小窗口退回单行紧凑标题，并展示 CPU / 内存（缺省 CPU 记 --）', () => {
    const model = buildScreenModel(
      screenInput({
        columns: 60,
        rows: 16,
        mode: 'plan',
        load: { cpuPercent: undefined, memoryPercent: 30 },
      }),
    )
    expect(model.header).toHaveLength(1)
    expect(model.header[0]).toContain('mod-agent  /w · plan · 就绪')
    expect(model.footer).toContain('CPU -- · 内存 30%')
  })

  it('选择菜单抢占输入框位置：高亮当前项且不显示输入框/光标', () => {
    const model = buildScreenModel(
      screenInput({
        input: {
          ...IDLE_INPUT,
          select: {
            question: '允许执行?',
            options: [
              { value: '1', label: '允许一次' },
              { value: '2', label: '拒绝' },
            ],
            selected: 1,
          },
        },
      }),
    )
    expect(model.selectMenu).toBeDefined()
    expect(model.inputBox).toBeUndefined()
    expect(model.cursor).toBeUndefined()
    const menu = model.selectMenu?.lines.join('\n') ?? ''
    expect(menu).toContain('允许执行?')
    expect(menu).toContain('↑/↓ 选择 · Enter 确认 · 数字键直接确认 · Esc 取消')
    expect(menu).toContain('1. 允许一次')
    expect(menu).toContain('❯ 2. 拒绝')
  })

  it('读输入时按列宽截取可见窗口并计算光标坐标', () => {
    const model = buildScreenModel(
      screenInput({
        input: {
          ...IDLE_INPUT,
          reading: true,
          chars: ['你', '好'],
          cursor: 1,
        },
      }),
    )
    expect(model.inputBox?.middle).toContain('❯ 你好')
    expect(model.cursor).toEqual({
      x: 6,
      y: model.header.length + model.bodyRows + model.board.length + 1,
    })
  })

  it('运行中快速输入显示占位或缓冲内容；窄输入窗口只保留光标附近片段', () => {
    const busyEmpty = buildScreenModel(screenInput({ input: { ...IDLE_INPUT, busyMode: true } }))
    expect(busyEmpty.inputBox?.middle).toContain('输入 /status 查看状态 · Ctrl-C 停止')

    const busyTyped = buildScreenModel(
      screenInput({ input: { ...IDLE_INPUT, busyMode: true, busyBuffer: 'harness' } }),
    )
    expect(busyTyped.inputBox?.middle).toContain(`harness${SYMBOLS.cursor}`)

    const narrow = buildScreenModel(
      screenInput({
        columns: 20,
        rows: 16,
        input: {
          ...IDLE_INPUT,
          reading: true,
          prompt: '❯ ',
          chars: [...'abcdefghijklmnop'],
          cursor: 16,
        },
      }),
    )
    // 输入区内部宽度 16，减去提示符宽度后只展示光标附近的一段。
    expect(narrow.inputBox?.middle).not.toContain('abcdefghijklmnop')
    expect(narrow.inputBox?.middle).toContain('klmnop')
  })

  it('对话视口渲染用户背景带、助手 Markdown 与流式光标、警告日志', () => {
    const entries: TuiEntry[] = [
      {
        kind: 'message',
        id: 'u1',
        role: 'user',
        status: 'completed',
        tone: 'normal',
        text: '帮我改一下',
      },
      {
        kind: 'message',
        id: 'a1',
        role: 'assistant',
        status: 'streaming',
        tone: 'normal',
        text: '## 计划\n- **只读** `read_file`',
      },
      { kind: 'log', text: 'permission denied', tone: 'warn' },
    ]
    const model = buildScreenModel(screenInput({ entries }))
    const joined = model.body.map((line) => line.text).join('\n')
    expect(joined).toContain(`${SYMBOLS.prompt} 帮我改一下`)
    expect(joined).toContain(`${SYMBOLS.assistant} ▍ 计划`)
    expect(joined).toContain('只读 read_file')
    expect(joined).toContain(SYMBOLS.cursor)
    expect(joined).toContain('permission denied')
    expect(model.body.some((line) => line.band)).toBe(true)
  })

  it('看板展示标题/耗时/最多三步/剩余步数与当前命令，并在小窗口里裁剪', () => {
    const board: TaskBoardState = {
      ...createTaskBoard('修 bug', 0),
      steps: [
        { id: 'a', title: '分析', status: 'done' },
        { id: 'b', title: '修改', detail: 'model.ts', status: 'in_progress' },
        { id: 'c', title: '验证', status: 'blocked' },
        { id: 'd', title: '收尾', status: 'pending' },
      ],
      command: { text: 'pnpm test', startedAt: 0 },
    }
    const model = buildScreenModel(
      screenInput({
        board,
        now: 5_000,
        spinner: { active: true, frame: '⠋', label: '等待模型响应', startedAt: 0 },
      }),
    )
    const joined = model.board.join('\n')
    expect(joined).toContain('修 bug · Working · 5.0s')
    expect(joined).toContain('… 还有 1 步')
    expect(joined).toContain('$ pnpm test')
    expect(model.header.join('\n')).toContain('⠋ 等待模型响应 · 5.0s')

    const tiny = buildScreenModel(screenInput({ board, columns: 40, rows: 12 }))
    expect(tiny.board.length).toBeLessThanOrEqual(Math.max(0, 12 - tiny.header.length - 3 - 1 - 1))
  })

  it('状态非就绪且未在运行 spinner 时头部/底栏使用告警状态', () => {
    const model = buildScreenModel(screenInput({ status: '运行中' }))
    expect(model.header.join('\n')).toContain('⚠ 运行中')
    // 未注入 load 时不显示 CPU / 内存段落。
    expect(model.footer).not.toContain('CPU')
  })
})
