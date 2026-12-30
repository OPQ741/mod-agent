/**
 * 全屏 TUI 的视图模型（纯函数）。
 *
 * 把「状态」投影成「屏幕模型」：头部、对话视口、看板、输入框/选择菜单、底栏与光标位置。
 * React Ink 组件只按这份模型排版，不再各自算宽度/裁剪；单测可以直接断言模型内容，
 * 不需要开终端。
 */

import type { TerminalCapabilities } from '../../shared/capabilities'
import type { Palette } from '../../shared/color'
import { logoFor, logoWidth } from '../logo'
import { renderMarkdown } from '../markdown'
import type { Symbols } from '../../shared/symbols'
import type { SystemLoad } from '../system-load'
import type { TaskBoardState } from '../task-board'
import {
  displayWidth,
  fit,
  fitAnsi,
  truncatePathTail,
  truncateToWidth,
  wrapAnsi,
  wrapPlain,
} from '../../shared/text'
import { formatElapsed, type TuiEntry, type TuiSplashInfo } from '../shared'

export interface TranscriptLine {
  text: string
  band: boolean
}

export interface InputBoxModel {
  top: string
  middle: string
  bottom: string
}

export interface SelectMenuModel {
  lines: string[]
}

export interface CursorPosition {
  x: number
  y: number
}

export interface ScreenModel {
  columns: number
  rows: number
  header: string[]
  body: TranscriptLine[]
  bodyRows: number
  board: string[]
  inputBox?: InputBoxModel
  selectMenu?: SelectMenuModel
  footer: string
  cursor?: CursorPosition
}

export interface SpinnerSnapshot {
  active: boolean
  frame: string
  label: string
  startedAt: number
}

export interface SelectOptionView {
  value: string
  label: string
}

export interface SelectSnapshot {
  question: string
  options: readonly SelectOptionView[]
  selected: number
}

export interface InputSnapshot {
  reading: boolean
  prompt: string
  chars: readonly string[]
  cursor: number
  busyMode: boolean
  busyBuffer: string
  select?: SelectSnapshot
}

export interface ScreenInput {
  columns: number
  rows: number
  workspace: string
  mode: string
  status: string
  splashInfo?: TuiSplashInfo
  capabilities: TerminalCapabilities
  symbols: Symbols
  palette: Palette
  entries: readonly TuiEntry[]
  board: TaskBoardState
  spinner: SpinnerSnapshot
  now: number
  input: InputSnapshot
  load?: SystemLoad
}

export interface SelectLineStyle {
  columns: number
  symbols: Symbols
  palette: Palette
}

/** 选择菜单的边框文本行（全屏输入框位置与滚动模式动态区共用同一套排版）。 */
export function buildSelectMenuLines(style: SelectLineStyle, select: SelectSnapshot): string[] {
  const { columns, symbols, palette } = style
  const width = columns
  const innerWidth = Math.max(4, width - 4)
  const horizontal = symbols.boxHorizontal.repeat(Math.max(0, width - 2))
  const border = (text: string): string => palette.dim(text)
  const middle = (body: string): string =>
    `${border(symbols.boxVertical)} ${body} ${border(symbols.boxVertical)}`
  const lines: string[] = [border(`${symbols.boxTopLeft}${horizontal}${symbols.boxTopRight}`)]
  for (const part of wrapPlain(select.question, innerWidth)) {
    lines.push(middle(palette.accent(fit(part, innerWidth))))
  }
  lines.push(
    middle(palette.dim(fit('↑/↓ 选择 · Enter 确认 · 数字键直接确认 · Esc 取消', innerWidth))),
  )
  select.options.forEach((option, index) => {
    const active = index === select.selected
    const raw = `${active ? symbols.prompt : ' '} ${index + 1}. ${option.label}`
    const fitted = fit(raw, innerWidth)
    lines.push(middle(active ? palette.accent(fitted) : palette.dim(fitted)))
  })
  lines.push(border(`${symbols.boxBottomLeft}${horizontal}${symbols.boxBottomRight}`))
  return lines
}

export function buildScreenModel(screen: ScreenInput): ScreenModel {
  const { columns, rows, symbols, palette, now } = screen
  const width = columns
  const spinnerFrame = screen.spinner.frame || symbols.spinner[0] || '*'
  const { board, spinner } = screen

  // ---- 任务看板 ----
  const boardLines: string[] = []
  if (board.title.length > 0 || board.steps.length > 0) {
    if (board.title.length > 0) {
      const elapsed = formatElapsed((now - (board.startedAt || spinner.startedAt)) / 1000)
      boardLines.push(palette.bold(truncateToWidth(`${board.title} · Working · ${elapsed}`, width)))
    }
    for (const step of board.steps.slice(0, 3)) {
      const icon =
        step.status === 'done'
          ? symbols.ok
          : step.status === 'in_progress'
            ? spinnerFrame
            : step.status === 'blocked'
              ? symbols.fail
              : symbols.pending
      const body = truncateToWidth(
        `${step.title}${step.detail ? ` · ${step.detail}` : ''}`,
        Math.max(4, width - 4),
      )
      const text = `  ${icon} ${body}`
      boardLines.push(
        step.status === 'done'
          ? palette.dim(text)
          : step.status === 'in_progress'
            ? palette.accent(text)
            : step.status === 'blocked'
              ? palette.error(text)
              : palette.dim(text),
      )
    }
    if (board.steps.length > 3) {
      boardLines.push(palette.dim(`  … 还有 ${board.steps.length - 3} 步`))
    }
    if (board.command) {
      boardLines.push(
        palette.dim(`  $ ${truncateToWidth(board.command.text, Math.max(4, width - 4))}`),
      )
    }
  }

  // ---- 头部：大 logo 或单行紧凑标题 ----
  const logoLines = logoFor(screen.capabilities.unicode)
  const showLogo = rows >= 22 && columns >= logoWidth(logoLines)
  const headerStatus = spinner.active
    ? `${spinnerFrame} ${screen.status} · ${spinner.label} · ${formatElapsed((now - spinner.startedAt) / 1000)}`
    : screen.status
  const spinnerText =
    spinner.active && spinner.label.length > 0
      ? `${spinnerFrame} ${spinner.label} · ${formatElapsed((now - spinner.startedAt) / 1000)}`
      : ''
  const statusText = spinnerText
    ? palette.accent(spinnerText)
    : screen.status === '就绪'
      ? palette.success(`${symbols.ok} 就绪`)
      : palette.warn(`${symbols.warn} ${screen.status}`)
  const headerLines: string[] = []
  if (showLogo) {
    for (const line of logoLines) headerLines.push(palette.logo(fit(line, width)))
    const sep = palette.dim(' · ')
    const brand = screen.splashInfo
      ? `${palette.brand('mod-agent')} ${palette.dim(`v${screen.splashInfo.version}`)}`
      : palette.brand('mod-agent')
    const modelName = screen.splashInfo?.model ?? '默认模型'
    const modeName = screen.splashInfo?.mode ?? screen.mode
    const workspacePath = screen.splashInfo?.workspace ?? screen.workspace
    // 与滚动历史启动横幅保持同一套两行标题：第一行品牌 / 模型 / 模式，
    // 第二行工作区 / 状态 / 输入提示；不把模型名写成标签式参数列表。
    headerLines.push(
      fitAnsi(
        ` ${symbols.model} ${brand}${sep}${palette.accent(modelName)}${sep}${palette.warn(modeName)}`,
        width,
      ),
    )
    // 第二行固定保留工作区、状态和输入提示；路径过长时只收窄路径本身（保留尾部），
    // 不再让整行直接截断把「/help 查看命令」这类固定引导文案从中间切掉。
    const hint = '输入任务开始，/help 查看命令'
    const pathPrefix = ` ${symbols.folder} `
    const sepWidth = displayWidth(sep)
    const pathBudget = Math.max(
      8,
      width -
        displayWidth(pathPrefix) -
        sepWidth * 2 -
        displayWidth(statusText) -
        displayWidth(hint),
    )
    headerLines.push(
      fitAnsi(
        `${pathPrefix}${palette.path(truncatePathTail(workspacePath, pathBudget))}${sep}${statusText}${sep}${palette.dim(
          hint,
        )}`,
        width,
      ),
    )
  } else {
    const header = fit(` mod-agent  ${screen.workspace} · ${screen.mode} · ${headerStatus} `, width)
    headerLines.push(palette.badge(header))
  }

  // ---- 输入区域：选择菜单抢占输入框位置 ----
  const innerWidth = Math.max(4, width - 4)
  const selectLines = screen.input.select
    ? buildSelectMenuLines({ columns, symbols, palette }, screen.input.select)
    : undefined
  const inputLineCount = selectLines ? selectLines.length : 3
  const footerLineCount = 1

  // 看板最多占用正文之外的全部行，避免小窗口里整帧超过 rows 触发终端滚动。
  const boardBudget = Math.max(0, rows - headerLines.length - inputLineCount - footerLineCount - 1)
  if (boardLines.length > boardBudget) boardLines.length = boardBudget
  // 看板行同样补齐到整行宽：看板收起时新帧的空白行会盖掉上一帧残留的字。
  for (let index = 0; index < boardLines.length; index += 1) {
    const line = boardLines[index]
    if (line !== undefined) boardLines[index] = fitAnsi(line, width)
  }

  const bodyRows = Math.max(
    1,
    rows - headerLines.length - boardLines.length - inputLineCount - footerLineCount,
  )

  // ---- 对话视口：只从尾部收集需要的行 ----
  type VisibleLine = { text: string; tone: TuiEntry['tone']; rich: boolean; band: boolean }
  const visible: VisibleLine[] = []
  const entries = screen.entries
  for (let index = entries.length - 1; index >= 0 && visible.length < bodyRows; index -= 1) {
    const entry = entries[index]
    if (!entry) continue
    const lines: Array<{ text: string; rich: boolean; band: boolean }> = []
    if (entry.kind === 'message' && entry.role === 'user') {
      // 用户输入：整行背景带，首行带提示符，续行缩进对齐。
      wrapPlain(entry.text, Math.max(4, width - 4)).forEach((line, lineIndex) => {
        const lead = lineIndex === 0 ? `${symbols.prompt} ` : '  '
        lines.push({ text: ` ${lead}${line}`, rich: false, band: true })
      })
    } else if (entry.kind === 'message' && entry.role === 'assistant') {
      // 助手正文：首行用与用户提示符呼应的实心圆点 + 强调色，续行缩进对齐，
      // 让回复在灰色用户消息带与弱化脚注之间一眼可辨；正文仍按 Markdown 渲染。
      const source = entry.status === 'streaming' ? `${entry.text}${symbols.cursor}` : entry.text
      const marker = `${palette.accent(symbols.assistant)} `
      let first = true
      renderMarkdown(source, palette, symbols).forEach((line) => {
        for (const wrapped of wrapAnsi(line, Math.max(4, width - 2))) {
          const prefix = first ? marker : '  '
          first = false
          lines.push({ text: `${prefix}${wrapped}`, rich: true, band: false })
        }
      })
    } else {
      const text = entry.text
      const logRich = entry.kind === 'log' && entry.rich === true
      const wrappedLines = logRich
        ? wrapAnsi(text.length === 0 ? ' ' : text, width)
        : wrapPlain(text.length === 0 ? ' ' : text, width)
      for (const wrapped of wrappedLines) {
        lines.push({ text: wrapped, rich: logRich, band: false })
      }
    }
    for (
      let lineIndex = lines.length - 1;
      lineIndex >= 0 && visible.length < bodyRows;
      lineIndex -= 1
    ) {
      const line = lines[lineIndex]
      if (line) visible.push({ ...line, tone: entry.tone })
    }
  }
  visible.reverse()
  // 对话从头部下方开始向下排列；内容不足一屏时空白留在底部，而不是把内容压在屏幕底端。
  const body: TranscriptLine[] = []
  for (const line of visible) {
    if (line.band) {
      body.push({ text: palette.userBand(fit(line.text, width)), band: true })
    } else if (line.rich) {
      body.push({ text: fitAnsi(line.text, width), band: false })
    } else {
      const fitted = fit(line.text, width)
      body.push({ text: line.tone === 'warn' ? palette.warn(fitted) : fitted, band: false })
    }
  }
  while (body.length < bodyRows) body.push({ text: ' '.repeat(width), band: false })

  // ---- 输入框 / 选择菜单 ----
  let inputBox: InputBoxModel | undefined
  let cursor: CursorPosition | undefined
  if (!selectLines) {
    const horizontal = symbols.boxHorizontal.repeat(Math.max(0, width - 2))
    const border = (text: string): string => palette.dim(text)
    const inputTop = border(`${symbols.boxTopLeft}${horizontal}${symbols.boxTopRight}`)
    const inputBottom = border(`${symbols.boxBottomLeft}${horizontal}${symbols.boxBottomRight}`)
    const { input } = screen
    let rawInput: string
    let placeholder = false
    let inputCursorCol = 4
    if (input.busyMode) {
      const hasBuffer = input.busyBuffer.length > 0
      rawInput = `${symbols.prompt} ${hasBuffer ? `${input.busyBuffer}${symbols.cursor}` : '输入 /status 查看状态 · Ctrl-C 停止'}`
      placeholder = !hasBuffer
    } else if (input.reading) {
      const promptWidth = displayWidth(input.prompt)
      const maxInputWidth = Math.max(1, innerWidth - promptWidth - 1)
      const chars = input.chars
      let start = 0
      while (
        start < input.cursor &&
        displayWidth(chars.slice(start, input.cursor).join('')) > maxInputWidth
      ) {
        start += 1
      }
      let end = input.cursor
      while (
        end < chars.length &&
        displayWidth(chars.slice(start, end + 1).join('')) <= maxInputWidth
      ) {
        end += 1
      }
      const view = chars.slice(start, end).join('')
      rawInput = `${input.prompt}${view}`
      inputCursorCol = 3 + promptWidth + displayWidth(chars.slice(start, input.cursor).join(''))
    } else {
      rawInput = `${symbols.prompt} 输入任务开始，/help 查看命令`
      placeholder = true
    }
    const fittedInput = fit(rawInput, innerWidth)
    const styledInput = placeholder ? palette.dim(fittedInput) : palette.accent(fittedInput)
    inputBox = {
      top: inputTop,
      middle: `${border(symbols.boxVertical)} ${styledInput} ${border(symbols.boxVertical)}`,
      bottom: inputBottom,
    }
    if (input.reading) {
      cursor = {
        x: Math.max(1, Math.min(columns, inputCursorCol)) - 1,
        y: headerLines.length + bodyRows + boardLines.length + 1,
      }
    }
  }

  // ---- 底栏：模型 · 模式 · CPU / 内存占用率 · 帮助与快捷键 ----
  const footerParts: string[] = [screen.splashInfo?.model ?? 'mod-agent', screen.mode]
  if (screen.load) {
    footerParts.push(
      `CPU ${screen.load.cpuPercent === undefined ? '--' : `${screen.load.cpuPercent}%`}`,
    )
    footerParts.push(`内存 ${screen.load.memoryPercent}%`)
  }
  footerParts.push('/help 命令', 'Ctrl-C 中断')
  const footer = palette.dim(fit(` ${footerParts.join(' · ')} `, width))

  return {
    columns,
    rows,
    header: headerLines,
    body,
    bodyRows,
    board: boardLines,
    ...(inputBox ? { inputBox } : {}),
    ...(selectLines ? { selectMenu: { lines: selectLines } } : {}),
    footer,
    ...(cursor ? { cursor } : {}),
  }
}
