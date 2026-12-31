/**
 * 滚动历史模式（`--scrollback`）的 React Ink 实现。
 *
 * 与全屏模式共用 Ink 运行时、行编辑与按键归一化，但输出走主屏：
 * - 已完成的对话 / 日志 / 摘要进入 `<Static>`，只写一次并留在终端原生滚动历史里；
 * - 运行中的任务看板、流式半行、输入行与选择菜单放在底部动态区，按帧增量刷新；
 * - `<Static>` 内部不能裁剪数组，因此历史按批更换 key 重挂载，限制内存占用；
 * - 输入由 Ink `useInput` 接管（无 raw 能力的测试替身继续回落 `base.ask` / `base.select`）。
 */

import { useRef, type ReactElement } from 'react'
import {
  Box,
  Static,
  Text,
  render as renderInk,
  useCursor,
  useInput,
  type Instance,
  type Key,
} from 'ink'
import { isRecord } from '../../../../shared/guards'
import type { TaskMode } from '../../../../shared/contracts'
import type { CliIo, CliSelectOption } from '../../../io'
import { createPaletteFor, detectUiCapabilities, type Palette } from '../../shared/color'
import { logoFor, logoWidth } from '../logo'
import { selectSymbols, type Symbols } from '../../shared/symbols'
import { createMarkdownStream, type MarkdownStream } from '../markdown'
import { formatToolFailure, validationStatusLabel } from '../../output/render'
import {
  initialPresentationState,
  projectEvent,
  projectTransient,
} from '../../output/presenters/project'
import type { TaskPresentationState } from '../../output/presenters/types'
import {
  applyBoardEvent,
  boardReadSummary,
  createTaskBoard,
  type TaskBoardState,
  type TaskBoardStep,
} from '../task-board'
import {
  displayWidth,
  fit,
  stripAnsi,
  truncateToWidth,
  wrapAnsi,
  wrapPlain,
} from '../../shared/text'
import {
  buildFinalSummary,
  formatElapsed,
  taskBoardTitle,
  terminalTitle,
  writeTerminalTitle,
  type TuiFinalInfo,
  type TuiIo,
  type TuiOptions,
} from '../shared'
import { classifyEditorKey } from '../input/keys'
import { LineEditor } from '../input/line-editor'
import { buildSelectMenuLines } from '../fullscreen/model'
import { TerminalOutput, supportsRawMode } from '../terminal'

interface HistoryLine {
  id: number
  text: string
}

export interface ScrollbackModel {
  columns: number
  chunkKey: number
  chunkLines: HistoryLine[]
  dynamic: readonly string[]
  cursor?: { x: number; y: number }
}

export interface ScrollbackAppProps {
  model: ScrollbackModel
  onKey: (input: string, key: Key) => void
  inputActive: boolean
}

/** 滚动历史根组件：Static 已提交历史 + 底部动态区（看板 / 半行 / 输入 / 菜单）。 */
export function ScrollbackApp({ model, onKey, inputActive }: ScrollbackAppProps): ReactElement {
  const onKeyRef = useRef(onKey)
  onKeyRef.current = onKey
  useInput(
    (input, key) => {
      onKeyRef.current(input, key)
    },
    { isActive: inputActive },
  )
  const { setCursorPosition } = useCursor()
  setCursorPosition(model.cursor)
  return (
    <>
      <Static key={model.chunkKey} items={model.chunkLines}>
        {(item) => <Text key={item.id}>{item.text}</Text>}
      </Static>
      {model.dynamic.length > 0 ? (
        <Box flexDirection="column" width={model.columns}>
          {model.dynamic.map((line, index) => (
            <Text key={index} wrap="truncate">
              {line.length > 0 ? line : ' '}
            </Text>
          ))}
        </Box>
      ) : null}
    </>
  )
}

const MAX_STATIC_CHUNK_LINES = 200
const CHUNK_REMOUNT_AT = 180

interface SelectState {
  question: string
  options: readonly CliSelectOption[]
  selected: number
  finish: (value: string | null) => void
}

export function createScrollbackTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  if (!base.isTty) {
    return {
      isTty: false,
      out: (text) => base.out(text),
      err: (text) => base.err(text),
      ask: (question) => base.ask(question),
      event: (event) => {
        if (base.event) base.event(event)
        else base.err(`[${event.type}]\\n`)
      },
      setStatus: () => {},
      setMode: () => {},
      getStatus: () => '就绪',
      screen: 'scrollback',
      close: () => base.close(),
    }
  }

  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin
  const inputActive = supportsRawMode(stdin)
  const editor = new LineEditor()

  let closed = false
  let status = '就绪'
  let mode = options.mode
  const presentationStates = new Map<string, TaskPresentationState>()
  const projectionMode = (): TaskMode =>
    mode === 'ask' || mode === 'plan' || mode === 'edit' || mode === 'autopilot' ? mode : 'edit'
  let titleReady = false
  let assistantOpen = false
  let assistantStream: MarkdownStream | undefined
  let partialVisible = false
  let board: TaskBoardState = createTaskBoard()
  const capabilities = options.capabilities ?? detectUiCapabilities(base)
  const symbols: Symbols = selectSymbols(capabilities)
  let palette: Palette = createPaletteFor(capabilities, options.theme)

  const terminalColumns = (): number =>
    Math.max(20, options.columns ?? process.stdout.columns ?? 80)
  const terminalRows = (): number => Math.max(8, options.rows ?? process.stdout.rows ?? 24)
  const size = (): { columns: number; rows: number } => ({
    columns: terminalColumns(),
    rows: terminalRows(),
  })

  // ---- 历史：Static 只追加；按批更换 key 重挂载，避免数组无限增长 ----
  let historySeq = 0
  let chunkSeq = 0
  let chunkLines: HistoryLine[] = []
  let pendingTail = ''
  const pushStaticLine = (text: string): void => {
    if (chunkLines.length >= CHUNK_REMOUNT_AT) {
      // 注意 Static 内部按 index 切片，多个 Static 并列不会追加新内容；
      // 这里用 key 换掉整个实例，新行写入新实例，旧行已留在终端滚动历史里。
      chunkSeq += 1
      chunkLines = []
    }
    chunkLines.push({ id: historySeq, text: text.length > 0 ? text : ' ' })
    historySeq += 1
  }
  const flushPendingTail = (): void => {
    if (pendingTail.length === 0) return
    pushStaticLine(pendingTail)
    pendingTail = ''
  }
  const appendStaticText = (text: string): void => {
    const combined = pendingTail + text
    const parts = combined.split('\n')
    pendingTail = parts.pop() ?? ''
    for (const part of parts) pushStaticLine(part)
    if (chunkLines.length > MAX_STATIC_CHUNK_LINES) {
      chunkSeq += 1
      chunkLines = []
    }
  }

  type ProgressEntry = {
    stream: 'stdout' | 'stderr'
    text: string
  }
  type ProgressState = {
    stream: 'stdout' | 'stderr'
    buffer: string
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

  // ---- Ink 渲染调度 ----
  let instance: Instance | undefined
  let timer: NodeJS.Timeout | undefined
  let resizeTimer: NodeJS.Timeout | undefined
  let unsubscribeResize: (() => void) | undefined
  let reading = false
  let promptActive = false
  let askResolve: ((value: string | null) => void) | undefined
  let selectState: SelectState | undefined
  let footerPrompt = `${symbols.prompt} `
  let busyInputHandler: ((line: string) => void) | undefined
  let busyBuffer = ''
  let panelLines: string[] = []
  let partialLines: string[] = []
  let spinnerVisible = false

  const busyMode = (): boolean =>
    Boolean(busyInputHandler) && inputActive && !reading && !promptActive && !selectState

  const buildInputLine = (columns: number): { line: string; cursorX: number } | undefined => {
    if (!reading) return undefined
    const prompt = footerPrompt.replace(/^\n+/u, '')
    const promptWidth = displayWidth(prompt)
    const lineWidth = columns
    const innerWidth = Math.max(4, lineWidth - 2)
    const maxInputWidth = Math.max(1, innerWidth - promptWidth - 1)
    const chars = editor.charList
    let start = 0
    while (
      start < editor.cursorIndex &&
      displayWidth(chars.slice(start, editor.cursorIndex).join('')) > maxInputWidth
    ) {
      start += 1
    }
    let end = editor.cursorIndex
    while (
      end < chars.length &&
      displayWidth(chars.slice(start, end + 1).join('')) <= maxInputWidth
    ) {
      end += 1
    }
    const view = chars.slice(start, end).join('')
    const rawLine = `${prompt}${view}`
    return {
      line: palette.accent(fit(rawLine, lineWidth)),
      cursorX: Math.max(
        0,
        Math.min(
          columns - 1,
          displayWidth(prompt + chars.slice(start, editor.cursorIndex).join('')),
        ),
      ),
    }
  }

  const buildModel = (): ScrollbackModel => {
    const { columns } = size()
    const dynamic: string[] = []
    if (spinnerVisible) dynamic.push(...panelLines)
    if (partialVisible) dynamic.push(...partialLines)
    if (pendingTail.length > 0) dynamic.push(...pendingTail.split('\n'))
    let cursor: { x: number; y: number } | undefined
    if (selectState) {
      const lines = buildSelectMenuLines(
        { columns, symbols, palette },
        {
          question: selectState.question,
          options: selectState.options,
          selected: selectState.selected,
        },
      )
      dynamic.push(...lines)
    } else if (reading) {
      const inputLine = buildInputLine(columns)
      if (inputLine) {
        dynamic.push(inputLine.line)
        cursor = { x: inputLine.cursorX, y: dynamic.length - 1 }
      }
    }
    return {
      columns,
      chunkKey: chunkSeq,
      chunkLines: [...chunkLines],
      dynamic,
      ...(cursor ? { cursor } : {}),
    }
  }

  const modelHasContent = (model: ScrollbackModel): boolean =>
    model.chunkLines.length > 0 || model.dynamic.length > 0
  let output: TerminalOutput | undefined
  const ensureMounted = (): Instance | undefined => {
    if (closed) return undefined
    if (instance) return instance
    const nextModel = buildModel()
    if (!modelHasContent(nextModel)) return undefined
    output ??= new TerminalOutput(base, size)
    instance = renderInk(
      <ScrollbackApp model={nextModel} onKey={handleKey} inputActive={inputActive} />,
      {
        stdout: output,
        stderr: output,
        stdin,
        exitOnCtrlC: false,
        patchConsole: false,
        interactive: true,
      },
    )
    return instance
  }
  const flushNow = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (closed) return
    const current = ensureMounted()
    if (!current) return
    current.rerender(
      <ScrollbackApp model={buildModel()} onKey={handleKey} inputActive={inputActive} />,
    )
  }
  const schedule = (): void => {
    if (closed || timer) return
    timer = setTimeout(() => {
      timer = undefined
      flushNow()
    }, 16)
    timer.unref?.()
  }

  // ---- 运行中面板 / 流式半行 ----
  const spinnerFrames = symbols.spinner
  const animate = options.animate ?? (base.isTty && process.stdout.isTTY === true)
  const spinnerDelayMs = options.spinnerDelayMs ?? 180
  const partialFrameMs = options.partialFrameMs ?? (animate ? 40 : 0)
  let partialTimer: NodeJS.Timeout | undefined
  let pendingPartial: string | undefined
  let lastPartialText: string | undefined
  let spinnerTimer: NodeJS.Timeout | undefined
  let spinnerDelayTimer: NodeJS.Timeout | undefined
  let retryLabelTimer: NodeJS.Timeout | undefined
  let spinnerActive = false
  let spinnerFrameIndex = 0
  let spinnerLabel = '等待模型响应'
  let activityDetail = ''
  let spinnerStartedAt = 0
  let contentSinceRule = false
  const activeTools = new Map<string, string>()
  const toolDetailByCall = new Map<string, string>()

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
      const lines = [`${palette.accent(frame)} ${palette.dim(clipPanelText(summary))}`]
      if (busyMode()) {
        const placeholder = clipPanelText('输入 /status 查看状态 · Ctrl-C 停止', panelWidth() - 4)
        const shown =
          busyBuffer.length > 0
            ? clipPanelText(busyBuffer, panelWidth() - 4)
            : palette.dim(placeholder)
        lines.push(`  ${palette.accent(symbols.prompt)} ${shown}`)
      }
      return lines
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
    if (busyMode()) {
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
    spinnerVisible = false
    panelLines = []
    schedule()
  }
  const drawSpinner = (): void => {
    if (!spinnerActive || closed || !animate) return
    const frame = spinnerFrames[spinnerFrameIndex % spinnerFrames.length] ?? spinnerFrames[0] ?? '*'
    panelLines = buildPanelLines(frame)
    spinnerVisible = true
    // 面板包含重试原因这类瞬时信息，下一拍可能被覆盖；立即交给 Ink 排帧。
    flushNow()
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
  const runningStatusText = (): string => {
    const elapsed = formatElapsed((Date.now() - (board.startedAt || spinnerStartedAt)) / 1000)
    const done = board.steps.filter((step) => step.status === 'done').length
    const active = board.steps.find((step) => step.status === 'in_progress')
    const parts: string[] = []
    if (board.steps.length > 0) parts.push(`步骤 ${done}/${board.steps.length}`)
    if (active) parts.push(`当前：${active.title}${active.detail ? ` · ${active.detail}` : ''}`)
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

  const cancelPendingPartial = (): void => {
    if (partialTimer) clearTimeout(partialTimer)
    partialTimer = undefined
    pendingPartial = undefined
  }
  const clearPartial = (): void => {
    cancelPendingPartial()
    lastPartialText = undefined
    if (!partialVisible) return
    partialVisible = false
    partialLines = []
    schedule()
  }
  const write = (text: string, _error = false): void => {
    if (closed || text.length === 0) return
    clearPartial()
    eraseSpinner()
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    appendStaticText(safe)
    if (safe.trim().length > 0) contentSinceRule = true
    schedule()
  }
  const line = (text: string, error = false): void => {
    write(`${text}\n`, error)
  }
  const openAssistant = (): void => {
    if (assistantOpen) return
    line(`${palette.accent(symbols.assistant)} ${palette.badge('AI 回复')}`)
    assistantOpen = true
  }
  const hasVisibleContent = (rows: string[]): boolean =>
    rows.some((row) => stripAnsi(row).trim().length > 0)

  const writePartial = (text: string): void => {
    if (closed || text.length === 0) return
    cancelPendingPartial()
    eraseSpinner()
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    const width = Math.max(8, terminalColumns() - 1)
    let rows = wrapAnsi(safe, width)
    const maxRows = Math.max(2, Math.min(6, terminalRows() - 4))
    if (rows.length > maxRows) rows = ['…', ...rows.slice(-(maxRows - 1))]
    partialLines = rows
    partialVisible = true
    lastPartialText = text
    schedule()
  }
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

  const commitUserInput = (text: string): void => {
    const columns = terminalColumns()
    const lineWidth = columns
    const width = Math.max(4, lineWidth - 4)
    wrapPlain(text, width).forEach((part, index) => {
      const lead = index === 0 ? `${symbols.prompt} ` : '  '
      pushStaticLine(palette.userBand(fit(` ${lead}${part}`, lineWidth)))
    })
  }

  // ---- 键盘处理：读输入 / 运行中快速输入 / 审批单选 ----
  const handleReadingKey = (input: string, key: Key): void => {
    const finish = askResolve
    if (!finish) return
    const cmd = classifyEditorKey(input, key)
    switch (cmd.kind) {
      case 'sigint':
        finish(null)
        process.emit('SIGINT', 'SIGINT')
        return
      case 'eof':
        if (editor.text.length === 0) finish(null)
        else if (editor.deleteForward()) flushNow()
        return
      case 'return':
        finish(editor.text)
        return
      case 'backspace':
        if (editor.backspace()) flushNow()
        return
      case 'delete':
        if (editor.deleteForward()) flushNow()
        return
      case 'left':
        if (editor.moveLeft()) flushNow()
        return
      case 'right':
        if (editor.moveRight()) flushNow()
        return
      case 'home':
        if (editor.moveHome()) flushNow()
        return
      case 'end':
        if (editor.moveEnd()) flushNow()
        return
      case 'clear':
        if (editor.clear()) flushNow()
        return
      case 'up':
        if (editor.historyUp()) flushNow()
        return
      case 'down':
        if (editor.historyDown()) flushNow()
        return
      case 'insert':
        if (editor.insert(cmd.text)) flushNow()
        return
      case 'ignore':
        return
    }
  }
  const handleBusyKey = (input: string, key: Key): void => {
    const cmd = classifyEditorKey(input, key)
    switch (cmd.kind) {
      case 'sigint':
        process.emit('SIGINT', 'SIGINT')
        return
      case 'return': {
        const submitted = busyBuffer
        busyBuffer = ''
        flushNow()
        if (submitted.trim().length > 0) busyInputHandler?.(submitted)
        return
      }
      case 'backspace':
        busyBuffer = [...busyBuffer].slice(0, -1).join('')
        flushNow()
        return
      case 'clear':
        busyBuffer = ''
        flushNow()
        return
      case 'insert':
        busyBuffer += cmd.text
        flushNow()
        return
      case 'eof':
      case 'delete':
      case 'left':
      case 'right':
      case 'home':
      case 'end':
      case 'up':
      case 'down':
      case 'ignore':
        return
    }
  }
  const handleSelectKey = (input: string, key: Key): void => {
    const state = selectState
    if (!state) return
    if (key.ctrl && input === 'c') {
      state.finish(null)
      return
    }
    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1
      state.selected = (state.selected + delta + state.options.length) % state.options.length
      flushNow()
      return
    }
    if (key.return) {
      state.finish(state.options[state.selected]?.value ?? null)
      return
    }
    if (key.escape) {
      state.finish(null)
      return
    }
    if (key.ctrl || key.meta) return
    const normalized = [...input]
      .filter((ch) => ch >= ' ')
      .join('')
      .normalize('NFKC')
      .trim()
    if (normalized.length === 0) return
    const index = state.options.findIndex((option) => option.value === normalized)
    if (index >= 0) {
      state.selected = index
      state.finish(state.options[index]?.value ?? null)
    }
  }
  const handleKey = (input: string, key: Key): void => {
    if (closed) return
    if (selectState) {
      handleSelectKey(input, key)
      return
    }
    if (reading) {
      handleReadingKey(input, key)
      return
    }
    if (busyInputHandler && !promptActive) {
      handleBusyKey(input, key)
      return
    }
    if (key.ctrl && input === 'c') process.emit('SIGINT', 'SIGINT')
  }

  const readInkLine = (isUserPrompt: boolean): Promise<string | null> =>
    new Promise((resolve) => {
      let settled = false
      const finish = (value: string | null): void => {
        if (settled) return
        settled = true
        askResolve = undefined
        if (value !== null && isUserPrompt) editor.remember(value)
        resolve(closed ? null : value)
      }
      askResolve = finish
      if (closed) finish(null)
    })

  const selectInk = (
    question: string,
    selectOptions: readonly CliSelectOption[],
    defaultIndex = selectOptions.length - 1,
  ): Promise<string | null> => {
    if (closed || selectOptions.length === 0) return Promise.resolve(null)
    flushPendingTail()
    return new Promise((resolve) => {
      let settled = false
      const finish = (value: string | null): void => {
        if (settled) return
        settled = true
        selectState = undefined
        if (!closed) {
          pushStaticLine(fit(question, terminalColumns()))
          pushStaticLine(
            palette.dim(
              fit('↑/↓ 选择 · Enter 确认 · 1/2/3 直接确认 · Esc 取消', terminalColumns()),
            ),
          )
          if (value === null) {
            pushStaticLine(palette.dim('已取消'))
          } else {
            const index = selectOptions.findIndex((option) => option.value === value)
            const label =
              index >= 0 ? `${index + 1} ${selectOptions[index]?.label ?? value}` : value
            pushStaticLine(`${palette.dim('已选择')} ${label}`)
          }
        }
        flushNow()
        resolve(value)
      }
      selectState = {
        question,
        options: selectOptions,
        selected: Math.min(Math.max(defaultIndex, 0), selectOptions.length - 1),
        finish,
      }
      flushNow()
    })
  }

  const tui: TuiIo = {
    isTty: base.isTty,
    getStatus: () => status,
    screen: 'scrollback',
    splash(info) {
      const ready = info.status === '就绪'
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      titleReady = true
      const sep = palette.dim(' · ')
      const logoLines = logoFor(capabilities.unicode)
      if (terminalColumns() >= logoWidth(logoLines)) {
        for (const logoLine of logoLines) write(`${palette.logo(logoLine)}\n`)
      }
      write(
        `${symbols.model} ${palette.brand('mod-agent')} ${palette.dim(`v${info.version}`)}${sep}${palette.accent(info.model)}${sep}${palette.warn(info.mode)}\n`,
      )
      const statusText = ready
        ? palette.success(`${symbols.ok} 就绪`)
        : palette.warn(`${symbols.warn} ${info.status}`)
      const statusPlain = ready ? `${symbols.ok} 就绪` : `${symbols.warn} ${info.status}`
      const guide = '输入任务开始，/help 查看命令'
      const pathBudget = Math.max(
        8,
        terminalColumns() -
          4 -
          displayWidth(`${symbols.folder} `) -
          displayWidth(statusPlain) -
          displayWidth(guide) -
          displayWidth(' · ') * 2,
      )
      const workspaceText = truncateToWidth(info.workspace, pathBudget)
      write(
        `${symbols.folder} ${palette.path(workspaceText)}${sep}${statusText}${sep}${palette.dim(guide)}\n`,
      )
    },
    setTheme(name) {
      palette = createPaletteFor(capabilities, name)
      // 已输出的历史保留原色；动态区与后续输出用新主题。
      if (selectState || spinnerVisible || partialVisible) flushNow()
    },
    out: (text) => write(stripAnsi(text)),
    err: (text) => write(stripAnsi(text), true),
    rich: (text) => write(text),
    richErr: (text) => write(text, true),
    async ask(question: string): Promise<string | null> {
      const wasSpinning = spinnerActive
      const normalized = question.replace(/\s+/g, ' ').trim() || '>'
      const isUserPrompt = normalized === '>'
      if (isUserPrompt && contentSinceRule) {
        line(horizontalRule())
        contentSinceRule = false
      }
      flushPendingTail()
      promptActive = true
      if (wasSpinning) stopSpinner()
      try {
        // 无 raw 输入能力时交回基础 IO（测试内存实现 / 非交互输入流），
        // 不渲染 Ink 输入行，也不重复回显用户输入。
        if (!inputActive) {
          const newline = question.includes('\n') ? '\n' : ''
          const prompt = isUserPrompt
            ? palette.enabled
              ? `${newline}${palette.badge(` ${symbols.prompt} `)} `
              : `${newline}${symbols.prompt} `
            : question
          return await base.ask(prompt)
        }
        const rawPrompt = question.replace(/^\n+/u, '')
        footerPrompt = isUserPrompt
          ? `${symbols.prompt} `
          : rawPrompt.length > 0
            ? rawPrompt
            : `${symbols.prompt} `
        reading = true
        editor.reset()
        flushNow()
        const answer = await readInkLine(isUserPrompt)
        if (answer !== null) {
          const trimmed = answer.trim()
          if (isUserPrompt && trimmed.length > 0) {
            commitUserInput(trimmed)
          } else {
            const pending = pendingTail
            pendingTail = ''
            pushStaticLine(`${pending}${stripAnsi(footerPrompt)}${stripAnsi(answer)}`)
          }
        }
        return answer
      } finally {
        reading = false
        promptActive = false
        footerPrompt = `${symbols.prompt} `
        editor.reset()
        if (wasSpinning && status === '运行中') startSpinner()
        flushNow()
      }
    },
    taskStarted(title) {
      board = createTaskBoard(taskBoardTitle(title), Date.now())
      schedule()
    },
    setBusyInput(handler) {
      if (handler) {
        busyInputHandler = handler
        busyBuffer = ''
      } else {
        busyInputHandler = undefined
        busyBuffer = ''
        if (spinnerActive && spinnerVisible) drawSpinner()
      }
      flushNow()
    },
    getRunningStatus: () => runningStatusText(),
    event(item) {
      const payload = isRecord(item.payload) ? item.payload : {}
      const stringValue = (key: string, fallback = ''): string =>
        typeof payload[key] === 'string' ? stripAnsi(payload[key]) : fallback
      const numberValue = (key: string): number | undefined =>
        typeof payload[key] === 'number' ? payload[key] : undefined
      board = applyBoardEvent(board, item)
      const taskId = item.taskId
      const ctx = { mode: projectionMode(), verbose: false }
      const previousState = presentationStates.get(taskId) ?? initialPresentationState(taskId)

      if (item.type === 'agent.message_delta') {
        const turn = numberValue('turn') ?? 0
        const rawText = typeof payload.text === 'string' ? payload.text : ''
        if (rawText.length === 0) return
        const projected = projectTransient(
          previousState,
          {
            taskId,
            type: 'agent.message_delta',
            timestamp: item.timestamp,
            payload: { turn, text: rawText },
          },
          ctx,
        )
        presentationStates.set(taskId, projected.state)
        for (const display of projected.items) {
          if (display.kind !== 'assistant-delta') continue
          const delta = stripAnsi(display.text)
          if (delta.length === 0) continue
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
        }
        return
      }

      // 视图侧只保留与投影无关的控制动作（spinner / 看板刷新 / 进度缓冲），文案一律交给 DisplayItem。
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
          startSpinner('等待模型响应', meta.join(' · '))
          break
        }
        case 'model.responded':
          closeAssistant()
          stopSpinner()
          break
        case 'task.status_changed':
          if (stringValue('to') === 'running') startSpinner('等待模型响应')
          break
        case 'approval.required':
          stopSpinner()
          closeAssistant()
          break
        case 'file.changed':
        case 'validation.completed':
        case 'task.plan_ready':
        case 'task.plan_updated':
          refreshPanel()
          break
        case 'task.failed':
        case 'task.cancelled':
        case 'task.completed':
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          flushAllProgress(false)
          break
        default:
          break
      }

      const projected = projectEvent(previousState, item, ctx)
      if (
        item.type === 'task.completed' ||
        item.type === 'task.failed' ||
        item.type === 'task.cancelled'
      ) {
        presentationStates.delete(taskId)
      } else {
        presentationStates.set(taskId, projected.state)
      }

      for (const display of projected.items) {
        switch (display.kind) {
          case 'tool-started': {
            const callId = `${taskId}:${display.callId || item.eventId}`
            progressByCall.delete(callId)
            const detail = stripAnsi(display.detail ?? '')
            const label = `${display.tool}${detail.length > 0 ? ` ${detail}` : ''}`
            activeTools.set(callId, label)
            toolDetailByCall.set(callId, detail)
            const kind = display.category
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
            break
          }
          case 'tool-progress': {
            const callId = `${taskId}:${display.callId || item.eventId}`
            consumeProgress(callId, display.stream, stripAnsi(display.text))
            break
          }
          case 'tool-finished': {
            const callId = `${taskId}:${display.callId || item.eventId}`
            activeTools.delete(callId)
            const detail = stripAnsi(display.detail ?? '') || toolDetailByCall.get(callId) || ''
            toolDetailByCall.delete(callId)
            const resultSummary = stripAnsi(display.resultSummary ?? '')
            const duration = display.durationMs > 0 ? display.durationMs : undefined
            const failed = display.status !== 'succeeded'
            const tool = display.tool || 'tool'
            const errorCode = stripAnsi(display.errorCode ?? '')
            const errorMessage = stripAnsi(display.errorText ?? '')
            const payloadCommand = stripAnsi(display.command ?? '')
            const kind = display.category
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
              const reason = formatToolFailure(errorCode || undefined, errorMessage || undefined)
              line(
                `  ${palette.error(symbols.cause)} ${reason}${errorCode ? palette.dim(` · ${errorCode}`) : ''}`,
                true,
              )
              flushProgress(callId, true)
              startSpinner(
                currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'),
              )
              break
            }
            if (kind === 'read' || kind === 'edit') {
              flushProgress(callId, false)
              refreshPanel()
              startSpinner(
                currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'),
              )
              break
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
              break
            }
            line(
              `${palette.success(symbols.ok)} ${palette.accent(tool)}${detail.length > 0 ? palette.dim(` ${detail}`) : ''}${durationText}`,
            )
            flushProgress(callId, false)
            startSpinner(
              currentToolSpinnerLabel(board.title.length > 0 ? '处理中' : '等待模型响应'),
            )
            break
          }
          case 'approval-decided': {
            const allowed = display.allowed
            const decision = display.decision
            const label = allowed
              ? '已允许'
              : decision === 'denied'
                ? '已拒绝'
                : decision || '已处理'
            line(
              `${allowed ? palette.success(symbols.ok) : palette.error(symbols.fail)} 审批：${palette.accent(display.tool || 'tool')} · ${label}`,
            )
            startSpinner('继续执行')
            break
          }
          case 'validation-started': {
            const ids = display.checkIds.map((check) => stripAnsi(check))
            startSpinner('运行验证', ids.length > 0 ? ids.join(' · ') : '检查项')
            break
          }
          case 'validation-finished': {
            const checkStatus = display.status
            if (checkStatus === 'passed') break
            const checks = display.checks
            const passed = display.passed
            const failed = display.failed
            const blocked = display.blocked
            const blockedIds = display.blockedChecks.map((id) => stripAnsi(id))
            const icon =
              checkStatus === 'failed'
                ? palette.error(symbols.fail)
                : checkStatus === 'partial'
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
              checkStatus === 'failed'
                ? palette.error(`验证${validationStatusLabel('failed')}`)
                : checkStatus === 'partial'
                  ? palette.warn(`验证${validationStatusLabel('partial')}`)
                  : palette.dim(`验证${validationStatusLabel('not_run')}`)
            line(`${icon} ${label}${detail ? palette.dim(' · ') + detail : ''}`, true)
            if (blockedIds.length > 0) {
              line(
                `  ${palette.dim('未授权：')}${blockedIds.join(', ')}${palette.dim('（在 permissions.allow 中放行后才会执行）')}`,
              )
            }
            break
          }
          case 'plan': {
            if (display.updated) break
            const steps = display.steps
            const summary = display.summary ?? ''
            const truncate = (value: string): string =>
              value.length > 180 ? value.slice(0, 179) + '…' : value
            const revision = display.revision
            const done = display.done
            const meta = [
              revision > 0 ? `v${revision}` : undefined,
              steps.length > 0 ? `${done}/${steps.length} 完成` : undefined,
            ]
              .filter((part): part is string => part !== undefined)
              .join(' · ')
            const stepCount = display.stepCount > 0 ? display.stepCount : steps.length
            line(
              `${palette.accent(symbols.plan)} 计划：${truncate(summary || `${stepCount} 个步骤`)}${meta ? palette.dim(` · ${meta}`) : ''}`,
            )
            for (const [index, step] of steps.slice(0, 20).entries()) {
              const objective = step.objective.length > 0 ? stripAnsi(step.objective) : '未命名步骤'
              const risk = step.risk
              const mark =
                step.status === 'done'
                  ? palette.success(symbols.ok)
                  : step.status === 'blocked'
                    ? palette.error('!')
                    : step.status === 'in_progress'
                      ? palette.accent(symbols.pointer)
                      : ' '
              line(`  ${mark} ${index + 1}. ${truncate(objective)} · ${palette.dim(risk)}`)
              if (step.files.length > 0) {
                line(`     文件：${step.files.slice(0, 3).map(truncate).join(', ')}`)
              }
            }
            if (steps.length > 20) line(`  … 还有 ${steps.length - 20} 个步骤未展开`)
            for (const command of display.validationCommands.slice(0, 5)) {
              if (command.length > 0) {
                line(`  验证：${truncate(command.map((part) => stripAnsi(part)).join(' '))}`)
              }
            }
            if (display.requiresApproval) line(`  ${palette.warn(symbols.warn)} 该计划需要审批`)
            break
          }
          case 'retry': {
            const attempt = display.attempt > 0 ? display.attempt : '?'
            const maxRetries = display.maxRetries > 0 ? display.maxRetries : '?'
            const retryDelayMs = display.delayMs > 0 ? display.delayMs : undefined
            const retryReason = stripAnsi(display.errorText)
            const retryLabel = `请求失败，等待重试（${attempt}/${maxRetries}）`
            const detail = [
              retryReason || undefined,
              retryDelayMs !== undefined ? `等待 ${retryDelayMs}ms` : undefined,
            ]
              .filter((part): part is string => part !== undefined)
              .join(' · ')
            startSpinner(retryLabel, detail)
            if (retryDelayMs !== undefined) {
              if (retryLabelTimer) clearTimeout(retryLabelTimer)
              retryLabelTimer = setTimeout(() => {
                retryLabelTimer = undefined
                if (spinnerActive && spinnerLabel === retryLabel) {
                  updateSpinner(`等待模型响应（重试 ${attempt}/${maxRetries}）`)
                }
              }, retryDelayMs)
              retryLabelTimer.unref?.()
            }
            break
          }
          case 'warning':
            line(`${palette.warn(symbols.warn)} ${stripAnsi(display.text)}`, true)
            break
          case 'failure': {
            const code = display.code
            line(
              `${palette.error(`${symbols.fail} 任务失败`)} ${palette.error(display.text)}${code ? palette.dim(` · ${code}`) : ''}`,
              true,
            )
            break
          }
          case 'cancelled': {
            const reasonText = display.reasonText || '用户中断'
            line(palette.warn(`${symbols.interrupt} 任务已取消：${reasonText}`))
            break
          }
          case 'assistant-closed':
          case 'assistant-delta':
          case 'status-line':
          case 'model-round':
          case 'approval-requested':
          case 'approval-expired':
          case 'file-changed':
          case 'generic':
          case 'final':
            break
        }
      }
    },
    setStatus(next) {
      if (status === next) return
      status = next
      if (titleReady) writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      if (next === '运行中') startSpinner('等待模型响应')
      else stopSpinner()
      schedule()
    },
    setMode(next) {
      if (mode === next) return
      mode = next
      if (titleReady) writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      schedule()
    },
    final(info: TuiFinalInfo) {
      stopBusy()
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
      stopBusy()
      stopSpinner()
      flushAllProgress()
      closeAssistant()
      cancelPendingPartial()
      if (timer) clearTimeout(timer)
      timer = undefined
      if (timer) clearTimeout(timer)
      timer = undefined
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = undefined
      unsubscribeResize?.()
      unsubscribeResize = undefined
      flushPendingTail()
      const current = instance ?? ensureMounted()
      if (current && !closed) {
        // 先把尚未渲染的静态历史 / 动态区推给 Ink，再卸载，避免同步 close 时丢最后几行。
        closed = true
        current.rerender(
          <ScrollbackApp model={buildModel()} onKey={() => {}} inputActive={false} />,
        )
        askResolve?.(null)
        askResolve = undefined
        selectState?.finish(null)
        selectState = undefined
        instance = undefined
        current.unmount()
        base.close()
        return
      }
      closed = true
      instance = undefined
      askResolve?.(null)
      askResolve = undefined
      selectState?.finish(null)
      selectState = undefined
      current?.unmount()
      base.close()
    },
  }

  function stopBusy(): void {
    busyInputHandler = undefined
    busyBuffer = ''
  }

  if (inputActive) {
    tui.select = selectInk
  } else if (base.select) {
    const baseSelect = base.select.bind(base)
    tui.select = async (question, selectOptions, defaultIndex) => {
      promptActive = true
      flushNow()
      try {
        return await baseSelect(question, selectOptions, defaultIndex)
      } finally {
        promptActive = false
        flushNow()
      }
    }
  }

  const subscribeResize =
    options.subscribeResize ??
    ((listener: () => void): (() => void) => {
      if (options.attachResize === false || process.stdout.isTTY !== true) return () => {}
      process.stdout.on('resize', listener)
      return () => {
        process.stdout.off('resize', listener)
      }
    })
  unsubscribeResize = subscribeResize(() => {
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
      flushNow()
    }, 50)
    resizeTimer.unref?.()
  })

  return tui
}

/**
 * 剥掉不可信的终端控制序列后再写盘/写屏。
 *
 * `keepSgr` 为 true 时保留 SGR（`ESC [ ... m`），这些序列由 `color.ts` 生成，形状可控。
 * 其余控制序列（光标移动、清屏、OSC 52 改剪贴板、DCS 字符串）全部剥掉，
 * 因为模型正文与工具输出不可信。
 */
export function sanitizeTerminalText(text: string, options: { keepSgr?: boolean } = {}): string {
  const keepSgr = options.keepSgr === true
  /* eslint-disable no-control-regex */
  const controlPattern =
    /\x1b\][\s\S]*?(?:\x07|\x1b\\)|\u009d[\s\S]*?(?:\x07|\u009c)|\x1b[P^_X][\s\S]*?\x1b\\|[\u0090\u0098\u009e\u009f][\s\S]*?\u009c|(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]|\x1b[@-_]|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
  const sgrPattern = /^(?:\x1b\[|\u009b)[0-9;]*m$/
  /* eslint-enable no-control-regex */
  return text.replace(/\t/g, ' ').replace(controlPattern, (sequence) => {
    if (keepSgr && sgrPattern.test(sequence)) {
      return sequence.replace(/^\u009b/, '\x1b[')
    }
    return ''
  })
}
