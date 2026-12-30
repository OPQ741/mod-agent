/**
 * TUI 入口：滚动历史（scrollback-first）渲染器 + 全屏 React Ink 渲染的再导出。
 *
 * - 全屏 TUI（默认交互模式）已改为 React Ink：实现见 `./ink/tui-io.ts` 与 `./ink/components/*`，
 *   视图模型在 `./ink/model.ts`（纯函数），共享类型/辅助函数在 `./tui-shared.ts`。
 * - 本文件保留 `createScrollbackTuiIo`：按行写入终端历史、配合终端原生回滚的滚动模式（`--scrollback`），
 *   并保留终端控制序列清洗 `sanitizeTerminalText`。
 */

import type { CliIo } from '../io'
import { isRecord } from '../../shared/guards'
import { createPaletteFor, detectUiCapabilities } from './color'
import type { Palette } from './color'
import { logoFor, logoWidth } from './logo'
import { selectSymbols } from './symbols'
import { createMarkdownStream, type MarkdownStream } from './markdown'
import { formatTaskFailure, formatToolFailure, validationStatusLabel } from './render'
import { describeTaskWarning } from './presenters/task-presenter'
import {
  applyBoardEvent,
  boardReadSummary,
  classifyTool,
  createTaskBoard,
  type TaskBoardState,
  type TaskBoardStep,
} from './task-board'
import { stripAnsi, truncateToWidth, wrapAnsi, displayWidth } from './text'
import {
  buildFinalSummary,
  formatElapsed,
  taskBoardTitle,
  terminalTitle,
  writeTerminalTitle,
  type TuiIo,
  type TuiOptions,
} from './tui-shared'

export type { TuiFinalInfo, TuiIo, TuiSplashInfo } from './tui-shared'
export { restoreTerminal } from './tui-shared'
export { createTuiIo } from './ink/tui-io'

/**
 * Scrollback-first renderer: keep the terminal's native history instead of owning
 * the alternate screen. This is the default interactive experience; it behaves
 * more like a coding conversation and works naturally with terminal scrollback,
 * copy/paste, and screen readers. The full-screen renderer remains opt-in.
 */
export function createScrollbackTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  let closed = false
  let status = '就绪'
  let mode = options.mode
  /** splash 之后才有值；用于状态 / 模式变化时同步刷新终端标题。 */
  let titleReady = false
  let assistantOpen = false
  let assistantStream: MarkdownStream | undefined
  let partialVisible = false
  let board: TaskBoardState = createTaskBoard()
  /** 终端能力（颜色档位、符号集）只探测一次；测试可注入。 */
  const capabilities = options.capabilities ?? detectUiCapabilities(base)
  const symbols = selectSymbols(capabilities)
  /** 颜色只在真实终端开启；测试与重定向输出拿到的是恒等函数。 */
  let palette: Palette = createPaletteFor(capabilities, options.theme)
  /** diff 块的裁剪宽度；与备用屏的 `size()` 同源，但不需要 rows。 */
  const terminalColumns = (): number =>
    Math.max(20, options.columns ?? process.stdout.columns ?? 80)
  const terminalRows = (): number => Math.max(8, options.rows ?? process.stdout.rows ?? 24)
  type ProgressEntry = {
    stream: 'stdout' | 'stderr'
    text: string
  }
  type ProgressState = {
    stream: 'stdout' | 'stderr'
    buffer: string
    /** 只保留尾部若干行：运行中滚动在状态行，失败时才落进历史。 */
    tail: ProgressEntry[]
    omittedLines: number
  }
  const progressByCall = new Map<string, ProgressState>()
  const maxProgressCalls = 128
  const maxProgressLinesPerCall = 5
  const maxProgressLineChars = 240
  const maxProgressBufferChars = 4_096

  const recordProgressLine = (
    state: ProgressState,
    stream: 'stdout' | 'stderr',
    value: string,
  ): void => {
    const clean = stripAnsi(value).replace(/\s+$/u, '')
    if (clean.trim().length === 0) return
    const truncated =
      clean.length > maxProgressLineChars ? clean.slice(0, maxProgressLineChars - 1) + '…' : clean
    if (state.tail.length >= maxProgressLinesPerCall) {
      state.tail.shift()
      state.omittedLines += 1
    }
    state.tail.push({ stream, text: truncated })
  }

  const updateProgressActivity = (state: ProgressState): void => {
    const latest =
      state.buffer.length > 0
        ? { stream: state.stream, text: state.buffer }
        : state.tail[state.tail.length - 1]
    if (!latest) return
    const clean = stripAnsi(latest.text).replace(/\s+/gu, ' ').trim()
    if (clean.length === 0) return
    updateSpinner(
      currentToolSpinnerLabel('等待模型响应'),
      `${latest.stream} ${symbols.quotePrefix}${clean}`,
    )
  }

  const flushProgress = (callId: string, persist: boolean): void => {
    const state = progressByCall.get(callId)
    if (!state) return
    if (state.buffer.length > 0) {
      recordProgressLine(state, state.stream, state.buffer)
      state.buffer = ''
    }
    progressByCall.delete(callId)
    if (!persist) return
    for (const entry of state.tail) {
      line(`  ${entry.stream} ${symbols.quotePrefix}${entry.text}`, entry.stream === 'stderr')
    }
    if (state.omittedLines > 0) {
      line(`  ${palette.dim(`… 省略 ${state.omittedLines} 行输出`)}`)
    }
  }

  const consumeProgress = (callId: string, stream: 'stdout' | 'stderr', chunk: string): void => {
    let state = progressByCall.get(callId)
    if (!state) {
      if (progressByCall.size >= maxProgressCalls) {
        const oldest = progressByCall.keys().next().value
        if (oldest !== undefined) flushProgress(oldest, false)
      }
      state = { stream, buffer: '', tail: [], omittedLines: 0 }
      progressByCall.set(callId, state)
    } else if (state.stream !== stream) {
      if (state.buffer.length > 0) recordProgressLine(state, state.stream, state.buffer)
      state.buffer = ''
      state.stream = stream
    }

    const boundedChunk =
      chunk.length > maxProgressBufferChars ? chunk.slice(-maxProgressBufferChars) : chunk
    if (chunk.length > maxProgressBufferChars) state.omittedLines += 1
    const combined = state.buffer + boundedChunk
    if (combined.length > maxProgressBufferChars) state.omittedLines += 1
    state.buffer = combined.slice(-maxProgressBufferChars)
    const parts = state.buffer.split(/\r\n|\n|\r/)
    state.buffer = parts.pop() ?? ''
    for (const part of parts) recordProgressLine(state, state.stream, part)
    updateProgressActivity(state)
  }

  const flushAllProgress = (persist = false): void => {
    for (const callId of [...progressByCall.keys()]) flushProgress(callId, persist)
  }

  // 运行中的临时状态行：只在真实 TTY / 显式开启时绘制，用回车覆盖同一行。
  const spinnerFrames = symbols.spinner
  const animate = options.animate ?? (base.isTty && process.stdout.isTTY === true)
  const spinnerDelayMs = options.spinnerDelayMs ?? 180
  /** 流式半行合并帧：动画开启时按 40ms 合帧，关闭时保持同步刷新。 */
  const partialFrameMs = options.partialFrameMs ?? (animate ? 40 : 0)
  let partialTimer: NodeJS.Timeout | undefined
  let pendingPartial: string | undefined
  let lastPartialText: string | undefined
  let resizeTimer: NodeJS.Timeout | undefined
  let detachResize: (() => void) | undefined
  let spinnerTimer: NodeJS.Timeout | undefined
  let spinnerDelayTimer: NodeJS.Timeout | undefined
  let retryLabelTimer: NodeJS.Timeout | undefined
  let spinnerActive = false
  let spinnerVisible = false
  let spinnerFrameIndex = 0
  let spinnerLabel = '等待模型响应'
  let activityDetail = ''
  let spinnerStartedAt = 0
  let cursorAtLineStart = true
  let panelRows = 0
  /** 正在原位刷新的模型半行占了几行（终端自动折行后的实际行数）。 */
  let partialRows = 0
  const activeTools = new Map<string, string>()
  const toolDetailByCall = new Map<string, string>()
  let busyInputHandler: ((line: string) => void) | undefined
  let busyBuffer = ''
  let busyCaptureRelease: (() => void) | undefined
  let promptActive = false
  let contentSinceRule = false

  const horizontalRule = (width = terminalColumns()): string =>
    palette.dim(symbols.rule.repeat(Math.max(8, Math.min(48, width - 2))))

  const panelWidth = (): number => Math.max(12, terminalColumns() - 2)
  const clipPanelText = (text: string, width = panelWidth()): string =>
    truncateToWidth(text, Math.max(4, width))

  const panelStepLine = (step: TaskBoardStep, frame: string): string => {
    const prefixPlain =
      step.status === 'done'
        ? `  ${symbols.ok} `
        : step.status === 'in_progress'
          ? `  ${frame} `
          : step.status === 'blocked'
            ? `  ${symbols.fail} `
            : `  ${symbols.pending} `
    const body = truncateToWidth(
      `${step.title}${step.detail ? ` · ${step.detail}` : ''}`,
      Math.max(4, panelWidth() - displayWidth(prefixPlain)),
    )
    if (step.status === 'done') return `${palette.success(`  ${symbols.ok}`)} ${palette.dim(body)}`
    if (step.status === 'in_progress')
      return `${palette.accent(`  ${frame}`)} ${palette.accent(body)}`
    if (step.status === 'blocked')
      return `${palette.error(`  ${symbols.fail}`)} ${palette.error(body)}`
    return `${palette.dim(`  ${symbols.pending}`)} ${palette.dim(body)}`
  }

  const buildPanelLines = (frame: string): string[] => {
    const showTaskPanel = board.title.length > 0 || board.steps.length > 0
    const elapsedSeconds =
      board.title.length > 0
        ? (Date.now() - (board.startedAt || spinnerStartedAt)) / 1000
        : (Date.now() - spinnerStartedAt) / 1000
    const elapsed = formatElapsed(elapsedSeconds)
    if (!showTaskPanel) {
      const summary = `${spinnerLabel}${activityDetail.length > 0 ? ` · ${activityDetail}` : ''}… ${elapsed}`
      return [`${palette.accent(frame)} ${palette.dim(clipPanelText(summary))}`]
    }

    const lines: string[] = []
    if (board.title.length > 0) {
      const suffix = ` · Working · ${elapsed}`
      const title = clipPanelText(board.title, panelWidth() - displayWidth(suffix))
      lines.push(`${palette.bold(title)}${palette.dim(suffix)}`)
    } else {
      lines.push(
        `${palette.accent(frame)} ${palette.dim(clipPanelText(`${spinnerLabel}… ${elapsed}`))}`,
      )
    }

    const maxSteps = 4
    for (const step of board.steps.slice(0, maxSteps)) {
      lines.push(panelStepLine(step, frame))
    }
    if (board.steps.length > maxSteps) {
      lines.push(palette.dim(`  … 还有 ${board.steps.length - maxSteps} 步`))
    }

    if (board.source === 'plan') {
      const readSummary = boardReadSummary(board)
      if (readSummary.length > 0) {
        lines.push(palette.dim(`  检查代码 · ${clipPanelText(readSummary, panelWidth() - 11)}`))
      }
    }

    const activity = `${spinnerLabel}${activityDetail.length > 0 ? ` · ${activityDetail}` : ''}`
    if (activity.length > 0) {
      lines.push(
        `${palette.accent(`  ${frame}`)} ${palette.dim(clipPanelText(activity, panelWidth() - 4))}`,
      )
    }
    if (board.command) {
      lines.push(
        `  ${palette.dim('$')} ${palette.accent(clipPanelText(board.command.text, panelWidth() - 4))}`,
      )
    }
    if (busyInputHandler && busyCaptureRelease) {
      const placeholder = clipPanelText('输入 /status 查看状态 · Ctrl-C 停止', panelWidth() - 4)
      const shown =
        busyBuffer.length > 0
          ? clipPanelText(busyBuffer, panelWidth() - 4)
          : palette.dim(placeholder)
      lines.push(`  ${palette.accent(symbols.prompt)} ${shown}`)
    } else if (spinnerActive) {
      lines.push(palette.dim('  Ctrl-C 停止'))
    }
    return lines
  }

  const eraseSpinner = (): void => {
    if (!spinnerVisible) return
    const rows = Math.max(1, panelRows)
    spinnerVisible = false
    panelRows = 0
    cursorAtLineStart = true
    if (rows > 1) base.out(`\r\x1b[${rows - 1}A\x1b[J`)
    else base.out('\r\x1b[2K')
  }
  const drawSpinner = (): void => {
    if (!spinnerActive || closed || !animate) return
    const frame = spinnerFrames[spinnerFrameIndex % spinnerFrames.length] ?? spinnerFrames[0] ?? '*'
    const lines = buildPanelLines(frame)
    // 整帧拼成一个字符串一次写出：多次写会被终端分片刷新，Windows 上更容易闪。
    const chunks: string[] = []
    if (spinnerVisible) {
      const up = panelRows > 1 ? `\x1b[${panelRows - 1}A` : ''
      chunks.push(`\r${up}\x1b[J`)
    } else if (!cursorAtLineStart) {
      chunks.push('\n')
    }
    for (let index = 0; index < lines.length; index += 1) {
      chunks.push(`\r\x1b[2K${lines[index] ?? ''}`)
      if (index < lines.length - 1) chunks.push('\n')
    }
    base.out(chunks.join(''))
    spinnerVisible = true
    panelRows = lines.length
    cursorAtLineStart = false
  }
  const refreshPanel = (): void => {
    if (spinnerActive && spinnerVisible) drawSpinner()
  }
  const stopSpinner = (): void => {
    spinnerActive = false
    activityDetail = ''
    if (spinnerDelayTimer) clearTimeout(spinnerDelayTimer)
    spinnerDelayTimer = undefined
    if (retryLabelTimer) clearTimeout(retryLabelTimer)
    retryLabelTimer = undefined
    if (spinnerTimer) clearInterval(spinnerTimer)
    spinnerTimer = undefined
    eraseSpinner()
  }
  const startSpinner = (label?: string, detail?: string): void => {
    if (label !== undefined) spinnerLabel = label
    activityDetail = detail ?? ''
    if (retryLabelTimer) clearTimeout(retryLabelTimer)
    retryLabelTimer = undefined
    if (!animate || closed) return
    spinnerStartedAt = Date.now()
    spinnerFrameIndex = 0
    if (spinnerActive) {
      if (spinnerVisible) drawSpinner()
      return
    }
    spinnerActive = true
    spinnerDelayTimer = setTimeout(() => {
      spinnerDelayTimer = undefined
      if (!spinnerActive || closed) return
      drawSpinner()
      spinnerTimer = setInterval(() => {
        spinnerFrameIndex += 1
        drawSpinner()
      }, 90)
      spinnerTimer.unref?.()
    }, spinnerDelayMs)
    spinnerDelayTimer.unref?.()
  }
  const updateSpinner = (label: string, detail?: string): void => {
    const nextDetail = detail ?? ''
    if (spinnerLabel === label && activityDetail === nextDetail) return
    if (spinnerLabel !== label) spinnerStartedAt = Date.now()
    spinnerLabel = label
    activityDetail = nextDetail
    if (spinnerActive && spinnerVisible) drawSpinner()
  }
  const stopBusyCapture = (): void => {
    busyCaptureRelease?.()
    busyCaptureRelease = undefined
  }
  const startBusyCapture = (): void => {
    if (closed || promptActive || !busyInputHandler || busyCaptureRelease) return
    const capture = base.captureKeys?.bind(base)
    if (!capture) return
    busyCaptureRelease = capture((key) => {
      if (key.ctrl && key.name === 'c') {
        stopBusyCapture()
        process.emit('SIGINT', 'SIGINT')
        return
      }
      if (key.name === 'return' || key.name === 'enter') {
        const submitted = busyBuffer
        busyBuffer = ''
        const handler = busyInputHandler
        if (spinnerActive) drawSpinner()
        if (submitted.trim().length > 0) handler?.(submitted)
        return
      }
      if (key.name === 'backspace') {
        busyBuffer = [...busyBuffer].slice(0, -1).join('')
        if (spinnerActive) drawSpinner()
        return
      }
      if (key.ctrl && key.name === 'u') {
        busyBuffer = ''
        if (spinnerActive) drawSpinner()
        return
      }
      if (key.ctrl || key.meta) return
      if (
        key.name !== undefined &&
        ([
          'up',
          'down',
          'left',
          'right',
          'escape',
          'tab',
          'delete',
          'home',
          'end',
          'pageup',
          'pagedown',
        ].includes(key.name) ||
          /^f\d+$/u.test(key.name))
      ) {
        return
      }
      const printable = [...key.sequence].filter((ch) => ch >= ' ' && ch !== '\x7f').join('')
      if (printable.length === 0) return
      busyBuffer += printable
      if (spinnerActive) drawSpinner()
    })
    if (spinnerActive) drawSpinner()
  }
  const runningStatusText = (): string => {
    const elapsed = formatElapsed((Date.now() - (board.startedAt || spinnerStartedAt)) / 1000)
    const done = board.steps.filter((step) => step.status === 'done').length
    const active = board.steps.find((step) => step.status === 'in_progress')
    const parts: string[] = []
    if (board.steps.length > 0) parts.push(`步骤 ${done}/${board.steps.length}`)
    if (active) {
      parts.push(`当前：${active.title}${active.detail ? ` · ${active.detail}` : ''}`)
    }
    if (board.command) parts.push(`命令：${board.command.text}`)
    parts.push(`已运行 ${elapsed}`)
    return parts.join(' · ')
  }
  const currentToolSpinnerLabel = (fallback: string): string => {
    if (activeTools.size === 0) return fallback
    if (board.title.length > 0) {
      return activeTools.size === 1 ? fallback : `执行 ${activeTools.size} 个工具`
    }
    if (activeTools.size === 1) return `执行 ${activeTools.values().next().value}`
    return `执行 ${activeTools.size} 个工具`
  }

  /** 取消还没画出去的合并帧半行（内容已被完整行或关闭动作覆盖）。 */
  const cancelPendingPartial = (): void => {
    if (partialTimer) clearTimeout(partialTimer)
    partialTimer = undefined
    pendingPartial = undefined
  }
  /** 清掉正在原位刷新的模型半行（尚未收到换行符），包括终端自动折出的多行。 */
  const clearPartial = (): void => {
    cancelPendingPartial()
    lastPartialText = undefined
    if (!partialVisible) return
    const rows = Math.max(1, partialRows)
    partialVisible = false
    partialRows = 0
    cursorAtLineStart = true
    if (closed) return
    if (rows > 1) base.out(`\r\x1b[${rows - 1}A\x1b[J`)
    else base.out('\r\x1b[2K')
  }
  const write = (text: string, error = false): void => {
    if (closed || text.length === 0) return
    clearPartial()
    eraseSpinner()
    // 保留 SGR：本层自己上的颜色要能活着出去；其余控制序列一律剥掉。
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    if (error) base.err(safe)
    else base.out(safe)
    cursorAtLineStart = safe.endsWith('\n')
    if (safe.trim().length > 0) contentSinceRule = true
  }
  const line = (text: string, error = false): void => {
    const needsBreak = !cursorAtLineStart && !spinnerVisible && !partialVisible
    write(`${needsBreak ? '\n' : ''}${text}\n`, error)
  }
  /** 明确标出下面一整段是助手回复；同一段回复只打印一次。 */
  const openAssistant = (): void => {
    if (assistantOpen) return
    line(`${palette.accent(symbols.assistant)} ${palette.badge('AI 回复')}`)
    assistantOpen = true
  }
  const hasVisibleContent = (rows: string[]): boolean =>
    rows.some((row) => stripAnsi(row).trim().length > 0)
  /**
   * 原位刷新模型半行：按终端宽度折行后整块覆盖，长段落自动折行也不会残留旧行；
   * 只保留最近几行作为滚动窗口，避免一个长段落每次 delta 都全屏重绘。
   * 内容先过控制序列清洗，只保留本层上的 SGR。
   */
  const writePartial = (text: string): void => {
    if (closed || text.length === 0) return
    cancelPendingPartial()
    eraseSpinner()
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    // 折到列宽 - 1：不依赖终端“行尾挂起换行”的行为，避免恰好满宽时下一帧多滚一行。
    const width = Math.max(8, terminalColumns() - 1)
    let rows = wrapAnsi(safe, width)
    const maxRows = Math.max(2, Math.min(6, terminalRows() - 4))
    if (rows.length > maxRows) rows = ['…', ...rows.slice(-(maxRows - 1))]
    const chunks: string[] = []
    if (partialVisible) {
      const up = partialRows > 1 ? `\x1b[${partialRows - 1}A` : ''
      chunks.push(`\r${up}\x1b[J`)
    } else if (!cursorAtLineStart) {
      chunks.push('\n')
    }
    for (let index = 0; index < rows.length; index += 1) {
      chunks.push(`\r\x1b[2K${rows[index] ?? ''}`)
      if (index < rows.length - 1) chunks.push('\n')
    }
    base.out(chunks.join(''))
    partialVisible = true
    partialRows = rows.length
    cursorAtLineStart = false
    lastPartialText = text
  }
  /**
   * 流式半行按帧合并：动画开启时多个 delta 共用一帧，避免每个 token 都重绘多行。
   * 关闭动画（测试 / 重定向）时退化为同步刷新，输出保持确定性。
   */
  const schedulePartial = (text: string): void => {
    if (partialFrameMs <= 0 || closed) {
      writePartial(text)
      return
    }
    pendingPartial = text
    if (partialTimer) return
    partialTimer = setTimeout(() => {
      partialTimer = undefined
      const pending = pendingPartial
      pendingPartial = undefined
      if (pending !== undefined) writePartial(pending)
    }, partialFrameMs)
    partialTimer.unref?.()
  }
  const closeAssistant = (): void => {
    clearPartial()
    if (assistantStream) {
      const rest = assistantStream.flush()
      assistantStream = undefined
      if (hasVisibleContent(rest) || (assistantOpen && rest.length > 0)) {
        openAssistant()
        write(rest.join('\n') + '\n')
      }
    }
    assistantOpen = false
  }

  // 启动横幅由 REPL 统一打印（那里才是唯一知道模型名的地方）。
  const tui: TuiIo = {
    isTty: base.isTty,
    getStatus: () => status,
    screen: 'scrollback',
    splash(info) {
      const ready = info.status === '就绪'
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      titleReady = true
      const sep = palette.dim(' · ')
      // 宽终端先打大 logo（与全屏模式同一份字形），窄终端退回两行紧凑横幅。
      const logoLines = logoFor(capabilities.unicode)
      if (terminalColumns() >= logoWidth(logoLines)) {
        for (const logoLine of logoLines) write(`${palette.logo(logoLine)}\n`)
      }
      // `write` 保留本层 SGR：splash 是唯一允许带颜色的输出入口，模型正文仍走 stripAnsi 的 out。
      write(
        `${symbols.model} ${palette.brand('mod-agent')} ${palette.dim(`v${info.version}`)}${sep}${palette.accent(info.model)}${sep}${palette.warn(info.mode)}\n`,
      )
      const statusText = ready
        ? palette.success(`${symbols.ok} 就绪`)
        : palette.warn(`${symbols.warn} ${info.status}`)
      write(
        `${symbols.folder} ${palette.path(info.workspace)}${sep}${statusText}${sep}${palette.dim('输入任务开始，/help 查看命令')}\n`,
      )
    },
    setTheme(name) {
      palette = createPaletteFor(capabilities, name)
    },
    // 模型正文 / 工具输出是不可信内容：连颜色码一起剥，避免它改写终端配色。
    out: (text) => write(stripAnsi(text)),
    err: (text) => write(stripAnsi(text), true),
    rich: (text) => write(text),
    richErr: (text) => write(text, true),
    ask: async (question) => {
      const wasSpinning = spinnerActive
      promptActive = true
      stopBusyCapture()
      const isUserPrompt = question.replace(/\s+/g, ' ').trim() === '>'
      if (isUserPrompt && contentSinceRule) {
        line(horizontalRule())
        contentSinceRule = false
      }
      if (wasSpinning) stopSpinner()
      try {
        const newline = question.includes('\n') ? '\n' : ''
        const prompt = isUserPrompt
          ? palette.enabled
            ? `${newline}${palette.badge(` ${symbols.prompt} `)} `
            : `${newline}${symbols.prompt} `
          : question
        return await base.ask(prompt)
      } finally {
        promptActive = false
        if (wasSpinning && status === '运行中') startSpinner()
        if (busyInputHandler) startBusyCapture()
      }
    },
    taskStarted(title) {
      board = createTaskBoard(taskBoardTitle(title), Date.now())
    },
    setBusyInput(handler) {
      if (handler) {
        busyInputHandler = handler
        busyBuffer = ''
        startBusyCapture()
      } else {
        stopBusyCapture()
        busyInputHandler = undefined
        busyBuffer = ''
        if (spinnerActive && spinnerVisible) drawSpinner()
      }
    },
    getRunningStatus: () => runningStatusText(),
    event(item) {
      const payload = isRecord(item.payload) ? item.payload : {}
      const stringValue = (key: string, fallback = ''): string =>
        typeof payload[key] === 'string' ? stripAnsi(payload[key]) : fallback
      const numberValue = (key: string): number | undefined =>
        typeof payload[key] === 'number' ? payload[key] : undefined
      board = applyBoardEvent(board, item)
      const eventType: string = item.type

      switch (item.type) {
        case 'model.requested': {
          activeTools.clear()
          const turn = numberValue('turn') ?? 0
          const model = stringValue('model', '模型')
          const contextCount = numberValue('messages')
          const toolCount = numberValue('tools')
          const meta = [
            model,
            turn > 0 ? `第 ${turn} 轮` : undefined,
            contextCount !== undefined ? `${contextCount} 条上下文` : undefined,
            toolCount !== undefined ? `${toolCount} 个工具` : undefined,
            payload.streaming === true ? '流式' : undefined,
          ].filter((part): part is string => part !== undefined)
          // 请求元数据只在运行中的单行状态里更新，不写进滚动历史。
          startSpinner('等待模型响应', meta.join(' · '))
          return
        }
        case 'model.responded': {
          closeAssistant()
          stopSpinner()
          return
        }
        case 'agent.message_delta': {
          const delta = stringValue('text')
          if (delta.length === 0) return
          if (!assistantStream) assistantStream = createMarkdownStream(palette, symbols)
          const rendered = assistantStream.push(delta)
          if (rendered.length > 0) {
            clearPartial()
            stopSpinner()
            if (hasVisibleContent(rendered) || assistantOpen) {
              openAssistant()
              write(rendered.join('\n') + '\n')
            }
          }
          const partial = assistantStream.partial()
          if (partial.length > 0) {
            stopSpinner()
            openAssistant()
            schedulePartial(partial)
          } else if (rendered.length === 0) {
            updateSpinner('模型生成中')
          } else {
            startSpinner('模型生成中')
          }
          return
        }
        case 'task.status_changed': {
          if (stringValue('to') === 'running') startSpinner('等待模型响应')
          return
        }
        case 'tool.started': {
          closeAssistant()
          const callId = `${item.taskId}:${stringValue('callId', item.eventId)}`
          progressByCall.delete(callId)
          const tool = stringValue('tool', 'tool')
          const detail = stringValue('detail')
          const label = `${tool}${detail.length > 0 ? ` ${detail}` : ''}`
          activeTools.set(callId, label)
          toolDetailByCall.set(callId, detail)
          const kind = classifyTool(tool)
          // 工具启动只在底部看板刷新；完成结果才决定要不要写进历史。
          if (board.title.length > 0) {
            const friendly =
              kind === 'read'
                ? '检查代码'
                : kind === 'edit'
                  ? '修改代码'
                  : kind === 'command'
                    ? '运行命令'
                    : `执行 ${label}`
            startSpinner(currentToolSpinnerLabel(friendly), detail || undefined)
          } else {
            startSpinner(currentToolSpinnerLabel(`执行 ${label}`))
          }
          return
        }
        case 'tool.progress': {
          const callId = `${item.taskId}:${stringValue('callId', item.eventId)}`
          const stream = stringValue('stream') === 'stderr' ? 'stderr' : 'stdout'
          consumeProgress(callId, stream, stringValue('text'))
          return
        }
        case 'tool.completed': {
          const callId = `${item.taskId}:${stringValue('callId', item.eventId)}`
          activeTools.delete(callId)
          const detail = stringValue('detail') || toolDetailByCall.get(callId) || ''
          toolDetailByCall.delete(callId)
          const payloadCommand = stringValue('command')
          const resultSummary = stringValue('resultSummary')
          const duration = numberValue('durationMs')
          const failed = stringValue('status') !== 'succeeded'
          const tool = stringValue('tool', 'tool')
          const errorCode = stringValue('errorCode')
          const kind = classifyTool(tool)
          const durationText = duration === undefined ? '' : palette.dim(` · ${duration}ms`)

          if (failed) {
            if (kind === 'command') {
              const command = payloadCommand || detail || tool
              line(
                `${palette.dim('$')} ${palette.accent(command)}  ${palette.error(`${symbols.fail} 失败`)}${durationText}`,
                true,
              )
            } else {
              line(
                `${palette.error(symbols.fail)} ${palette.accent(tool)}${detail.length > 0 ? palette.dim(` ${detail}`) : ''}${palette.error(' · 失败')}${durationText}`,
                true,
              )
            }
            const reason = formatToolFailure(
              errorCode || undefined,
              stringValue('errorMessage') || undefined,
            )
            line(
              `  ${palette.error(symbols.cause)} ${reason}${errorCode ? palette.dim(` · ${errorCode}`) : ''}`,
              true,
            )
            flushProgress(callId, true)
            startSpinner(
              currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'),
            )
            return
          }

          if (kind === 'read' || kind === 'edit') {
            // 内部读取与写文件不逐条写历史：读取聚合到底部看板，写文件由最终摘要统一列出。
            flushProgress(callId, false)
            refreshPanel()
            startSpinner(
              currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'),
            )
            return
          }

          if (kind === 'command') {
            const command = payloadCommand || detail || tool
            const summary = resultSummary.length > 0 ? ` ${palette.success(resultSummary)}` : ''
            line(
              `${palette.dim('$')} ${palette.accent(command)}  ${palette.success(symbols.ok)}${summary}${durationText}`,
            )
            flushProgress(callId, false)
            startSpinner(
              currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'),
            )
            return
          }

          line(
            `${palette.success(symbols.ok)} ${palette.accent(tool)}${detail.length > 0 ? palette.dim(` ${detail}`) : ''}${durationText}`,
          )
          flushProgress(callId, false)
          startSpinner(currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'))
          return
        }
        case 'approval.required':
          // 具体审批卡片由 interactive prompter 打印；这里只收掉 spinner，避免同一条审批重复刷两遍。
          stopSpinner()
          closeAssistant()
          return
        case 'approval.decided': {
          const decision = stringValue('decision')
          const allowed = decision === 'allowed'
          const label = allowed ? '已允许' : decision === 'denied' ? '已拒绝' : decision || '已处理'
          line(
            `${allowed ? palette.success(symbols.ok) : palette.error(symbols.fail)} 审批：${palette.accent(stringValue('tool', 'tool'))} · ${label}`,
          )
          startSpinner('继续执行')
          return
        }
        case 'file.changed': {
          // 改动路径与统计只在底部看板和最终摘要里出现，运行中不再逐文件刷 diff。
          refreshPanel()
          return
        }
        case 'validation.started': {
          const ids = Array.isArray(payload.checks)
            ? payload.checks.map((check) => stripAnsi(String(check)))
            : []
          startSpinner('运行验证', ids.length > 0 ? ids.join(' · ') : '检查项')
          return
        }
        case 'validation.completed': {
          refreshPanel()
          const status = stringValue('status', 'not_run')
          // 成功的验证结果收在最终摘要里逐项列出；失败/部分完成保留一行便于修复循环中及时看到。
          if (status === 'passed') return
          const checks = numberValue('checks') ?? 0
          const passed = numberValue('passed') ?? 0
          const failed = numberValue('failed') ?? 0
          const blocked = numberValue('blocked') ?? 0
          const blockedIds = Array.isArray(payload.blockedChecks)
            ? payload.blockedChecks.map((id) => stripAnsi(String(id)))
            : []
          const icon =
            status === 'passed'
              ? palette.success(symbols.ok)
              : status === 'failed'
                ? palette.error(symbols.fail)
                : status === 'partial'
                  ? palette.warn(symbols.warn)
                  : palette.dim(symbols.waiting)
          const detail = [
            checks > 0 ? `${checks} 项` : undefined,
            passed > 0 ? `通过 ${passed}` : undefined,
            failed > 0 ? `失败 ${failed}` : undefined,
            blocked > 0 ? `未授权 ${blocked}` : undefined,
          ]
            .filter((part): part is string => part !== undefined)
            .join(palette.dim(' · '))
          const label =
            status === 'passed'
              ? palette.success(`验证${validationStatusLabel('passed')}`)
              : status === 'failed'
                ? palette.error(`验证${validationStatusLabel('failed')}`)
                : status === 'partial'
                  ? palette.warn(`验证${validationStatusLabel('partial')}`)
                  : palette.dim(`验证${validationStatusLabel('not_run')}`)
          line(`${icon} ${label}${detail ? palette.dim(' · ') + detail : ''}`, status !== 'passed')
          if (blockedIds.length > 0) {
            line(
              `  ${palette.dim('未授权：')}${blockedIds.join(', ')}${palette.dim('（在 permissions.allow 中放行后才会执行）')}`,
            )
          }
          return
        }
        case 'task.plan_ready':
        case 'task.plan_updated': {
          refreshPanel()
          if (eventType === 'task.plan_updated') return
          const plan = isRecord(payload.plan) ? payload.plan : undefined
          const steps = Array.isArray(plan?.steps) ? plan.steps : []
          const summary = typeof plan?.summary === 'string' ? plan.summary : ''
          const truncate = (value: string): string =>
            value.length > 180 ? value.slice(0, 179) + '…' : value

          const revision = numberValue('revision') ?? 0
          const done = numberValue('done') ?? 0
          const verb = item.type === 'task.plan_updated' ? '计划更新' : '计划'
          const meta = [
            revision > 0 ? `v${revision}` : undefined,
            steps.length > 0 ? `${done}/${steps.length} 完成` : undefined,
          ]
            .filter((part): part is string => part !== undefined)
            .join(' · ')
          line(
            `${palette.accent(symbols.plan)} ${verb}：${truncate(summary || `${numberValue('steps') ?? steps.length} 个步骤`)}${meta ? palette.dim(` · ${meta}`) : ''}`,
          )
          for (const [index, rawStep] of steps.slice(0, 20).entries()) {
            if (!isRecord(rawStep)) continue
            const objective =
              typeof rawStep.objective === 'string'
                ? stripAnsi(rawStep.objective)
                : typeof rawStep.id === 'string'
                  ? stripAnsi(rawStep.id)
                  : '未命名步骤'
            const risk =
              rawStep.risk === 'high' || rawStep.risk === 'medium' || rawStep.risk === 'low'
                ? rawStep.risk
                : 'low'
            const mark =
              rawStep.status === 'done'
                ? palette.success(symbols.ok)
                : rawStep.status === 'blocked'
                  ? palette.error('!')
                  : rawStep.status === 'in_progress'
                    ? palette.accent(symbols.pointer)
                    : ' '
            line(`  ${mark} ${index + 1}. ${truncate(objective)} · ${palette.dim(risk)}`)

            const files = Array.isArray(rawStep.filesLikelyAffected)
              ? rawStep.filesLikelyAffected.filter(
                  (file): file is string => typeof file === 'string',
                )
              : []
            if (files.length > 0) {
              line(`     文件：${files.slice(0, 3).map(truncate).join(', ')}`)
            }
          }
          if (steps.length > 20) line(`  … 还有 ${steps.length - 20} 个步骤未展开`)

          const validations = Array.isArray(plan?.validation) ? plan.validation : []
          for (const rawValidation of validations.slice(0, 5)) {
            if (!isRecord(rawValidation) || !Array.isArray(rawValidation.command)) continue
            const command = rawValidation.command.filter(
              (part): part is string => typeof part === 'string',
            )
            if (command.length > 0) {
              line(`  验证：${truncate(command.map((part) => stripAnsi(part)).join(' '))}`)
            }
          }
          if (plan?.requiresApproval === true)
            line(`  ${palette.warn(symbols.warn)} 该计划需要审批`)
          return
        }
        case 'retry.api': {
          const attempt = numberValue('attempt') ?? '?'
          const maxRetries = numberValue('maxRetries') ?? '?'
          const retryDelayMs = numberValue('retryDelayMs')
          const retryReason = stringValue('error')
          const retryLabel = `请求失败，等待重试（${attempt}/${maxRetries}）`
          const detail = [
            retryReason || undefined,
            retryDelayMs !== undefined ? `等待 ${retryDelayMs}ms` : undefined,
          ]
            .filter((part): part is string => part !== undefined)
            .join(' · ')
          // 重试是过程信息：滚动在单行状态里，重试失败后由 task.failed 给出最终原因。
          startSpinner(retryLabel, detail)
          // 退避结束后切回“等待模型响应”，否则长时间请求会一直显示“等待重试”并计入错误的耗时。
          if (retryDelayMs !== undefined && retryDelayMs >= 0) {
            if (retryLabelTimer) clearTimeout(retryLabelTimer)
            retryLabelTimer = setTimeout(() => {
              retryLabelTimer = undefined
              if (spinnerActive && spinnerLabel === retryLabel) {
                updateSpinner(`等待模型响应（重试 ${attempt}/${maxRetries}）`)
              }
            }, retryDelayMs)
            retryLabelTimer.unref?.()
          }
          return
        }
        case 'task.warning':
          // 与 text 模式共用同一份人话描述；payload 来自事件（非受信文本），先剥控制序列。
          line(
            `${palette.warn(symbols.warn)} ${stripAnsi(describeTaskWarning(item.payload))}`,
            true,
          )
          return
        case 'task.failed': {
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          flushAllProgress(false)
          const code = stringValue('code')
          const reason = formatTaskFailure(code || undefined, stringValue('message') || undefined)
          line(
            `${palette.error(`${symbols.fail} 任务失败`)} ${palette.error(reason)}${code ? palette.dim(` · ${code}`) : ''}`,
            true,
          )
          return
        }
        case 'task.cancelled':
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          flushAllProgress(false)
          line(
            palette.warn(`${symbols.interrupt} 任务已取消：${stringValue('reason', '用户中断')}`),
          )
          return
        case 'task.completed':
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          flushAllProgress(false)
          // 完成标题、改动文件、验证证据与用量统一由 final() 输出，避免与事件行重复。
          return
        default:
          return
      }
    },
    setStatus(next) {
      if (status === next) return
      status = next
      if (titleReady) {
        writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      }
      // 状态常驻在终端标题与输入区，不再往滚动历史里写一行“状态：运行中/就绪”。
      if (next === '运行中') {
        startSpinner('等待模型响应')
      } else {
        stopSpinner()
      }
    },
    setMode(next) {
      if (mode === next) return
      mode = next
      if (titleReady) {
        writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      }
      // 模式切换的确认由 REPL 打印一次（「模式已切换为 …」），这里不再重复一行。
    },
    final(info) {
      stopBusyCapture()
      stopSpinner()
      closeAssistant()
      if (contentSinceRule) {
        line(horizontalRule())
        contentSinceRule = false
      }
      for (const entry of buildFinalSummary(info, board, palette, mode, symbols)) {
        line(entry.text, entry.error)
      }
    },
    close() {
      if (closed) return
      stopBusyCapture()
      stopSpinner()
      flushAllProgress()
      closeAssistant()
      cancelPendingPartial()
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = undefined
      detachResize?.()
      detachResize = undefined
      closed = true
      base.close()
    },
  }

  if (base.select) {
    const baseSelect = base.select.bind(base)
    tui.select = async (question, options, defaultIndex) => {
      const wasSpinning = spinnerActive
      promptActive = true
      stopBusyCapture()
      if (wasSpinning) stopSpinner()
      try {
        return await baseSelect(question, options, defaultIndex)
      } finally {
        promptActive = false
        if (wasSpinning && status === '运行中') startSpinner()
        if (busyInputHandler) startBusyCapture()
      }
    }
  }

  // 终端 resize：去抖后按旧行数擦除、按新宽度重画可见的 spinner 面板 / 半行（OUT-TERM-2）。
  const subscribeResize =
    options.subscribeResize ??
    (options.attachResize !== false && process.stdout.isTTY === true
      ? (listener: () => void): (() => void) => {
          process.stdout.on('resize', listener)
          return () => {
            process.stdout.off('resize', listener)
          }
        }
      : undefined)
  if (subscribeResize) {
    detachResize = subscribeResize(() => {
      if (closed) return
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined
        if (closed) return
        if (partialVisible && lastPartialText !== undefined) {
          const text = lastPartialText
          clearPartial()
          writePartial(text)
        }
        if (spinnerVisible) drawSpinner()
      }, 50)
      resizeTimer.unref?.()
    })
  }
  return tui
}

/**
 * 剥掉不可信的终端控制序列后再写盘/写屏。
 *
 * `keepSgr` 为 true 时保留 SGR（`ESC [ ... m`），这些序列由 `color.ts` 生成，形状可控。
 * 其余控制序列（光标移动、清屏、OSC 52 改剪贴板、DCS 字符串）全部剥掉，
 * 因为模型正文与工具输出不可信。
 */
function sanitizeTerminalText(text: string, options: { keepSgr?: boolean } = {}): string {
  const keepSgr = options.keepSgr === true
  /**
   * 一遍扫描完成：OSC / DCS / CSI / 两字节 ESC / 控制字符按顺序匹配。
   * SGR（`ESC [ 数字... m`）也在 CSI 这一支里，只有 keepSgr 时才放行 ——
   * 以前先保留 SGR 再跑一遍两字节 ESC 与控制字符清洗，会把刚留下的 SGR 又剥掉，
   * 导致终端里看不到任何颜色。
   */
  /* eslint-disable no-control-regex */
  const controlPattern =
    /\x1b\][\s\S]*?(?:\x07|\x1b\\)|\u009d[\s\S]*?(?:\x07|\u009c)|\x1b[P^_X][\s\S]*?\x1b\\|[\u0090\u0098\u009e\u009f][\s\S]*?\u009c|(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]|\x1b[@-_]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
  const sgrPattern = /^(?:\x1b\[|\u009b)[0-9;]*m$/
  /* eslint-enable no-control-regex */
  return text.replace(/\t/g, ' ').replace(controlPattern, (sequence) => {
    if (keepSgr && sgrPattern.test(sequence)) {
      // 8-bit CSI 统一成 7-bit，后续终端兼容性更好
      return sequence.replace(/^\u009b/, '\x1b[')
    }
    return ''
  })
}
