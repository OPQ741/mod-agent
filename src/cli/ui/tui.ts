/**
 * 全屏 TUI（无第三方依赖）。
 *
 * 不用 Ink：仓库不擅自新增依赖，而这里只需要备用屏幕、分区重绘和行式输入，
 * Node 自带的 ANSI 控制符就够了。非真实终端 / 测试替身仍复用 `CliIo.ask`；
 * 真实终端的全屏输入行自己接管按键（readline 的 `\x1b[0J` 会把输入框下半截清掉）。
 *
 * 屏幕布局（全屏模式，交互默认）：
 *
 *   ███╗   ███╗ ...（大 logo，宽/高不足时退回单行标题）
 *   v0.5.1 | model: <model> · <mode> · ✓ 就绪
 *   ❯ /help 查看命令 · /exit 退出 · Ctrl-C 中断 · Ctrl-U 清空输入
 *   ❯ 用户输入（整行背景带）
 *   助手回复 / 工具输出（无角色前缀，Markdown 渲染）
 *   ╭───────────────────────────────────────╮
 *   │ ❯ 正在输入…                           │
 *   ╰───────────────────────────────────────╯
 *   <model> · <mode> · CPU 12% · 内存 48% · /help 命令 · Ctrl-C 中断
 *
 * 约束：
 * - 正在读输入时其他重绘延后，输入行自己刷新整帧，避免冲掉用户正在敲的字；
 * - 输出按 40ms 合并一帧，流式正文不会每个 token 重画一次；
 * - 整帧绘制期间关闭自动折行、每行补齐到列宽，避免写满末行时触发控制台滚屏；
 * - 退出时一定恢复光标与主屏幕（异常路径由 `close()` 兜底）。
 */

import type { CapturedKey, CliIo } from '../io'
import type { BudgetUsage, TaskEvent, TaskMode } from '../../shared/contracts'
import type { LoopOutcome } from '../../runtime/loop/index'
import type { PendingApproval } from '../../runtime/driver'
import { isRecord } from '../../shared/guards'
import { createPaletteFor, detectUiCapabilities, type Palette } from './color'
import type { TerminalCapabilities } from './capabilities'
import { logoFor, logoWidth } from './logo'
import { createSystemLoadSampler, type SystemLoad, type SystemLoadSampler } from './system-load'
import { localizeDisplaySymbols, selectSymbols, type Symbols } from './symbols'
import { createMarkdownStream, renderMarkdown, type MarkdownStream } from './markdown'
import {
  formatApprovalReason,
  formatTaskFailure,
  formatToolFailure,
  validationStatusLabel,
} from './render'
import { renderFinalSummaryLines, type FinalSummaryLine } from './presenters/line'
import { initialPresentationState, projectFinal } from './presenters/project'
import type { ProjectionContext } from './presenters/types'
import { describeTaskWarning } from './presenters/task-presenter'
import {
  applyBoardEvent,
  boardReadSummary,
  classifyTool,
  createTaskBoard,
  type TaskBoardState,
  type TaskBoardStep,
} from './task-board'
import { fit, fitAnsi, stripAnsi, truncateToWidth, wrapAnsi, wrapPlain, displayWidth } from './text'

interface TuiOptions {
  workspace: string
  mode: string
  /** 测试可固定尺寸；生产环境跟随 `process.stdout.columns/rows`。 */
  columns?: number
  rows?: number
  /** 测试里关掉 resize 监听，避免碰到真实 stdout。 */
  attachResize?: boolean
  /** 测试可注入终端尺寸变化订阅；缺省在真实 TTY 上挂 process.stdout 的 resize。 */
  subscribeResize?: (listener: () => void) => () => void
  /** 测试可注入终端能力；缺省按当前进程探测。 */
  capabilities?: TerminalCapabilities
  /** 终端配色主题名（`--theme` / `settings.ui.theme`）；未知值回落 default。 */
  theme?: string
  /** 测试可注入系统负载来源（CPU / 内存占用率）；缺省仅在真实 TTY 上按秒采样。 */
  systemLoad?: () => SystemLoad | undefined
  /** 流式半行合并帧间隔（ms）；缺省动画开启时 40ms，关闭时同步刷新。 */
  partialFrameMs?: number
  /** 运行中动画；默认只有真实 TTY 开启，避免污染测试与重定向输出。 */
  animate?: boolean
  /** 动画延迟出现，避免极短任务闪一下。 */
  spinnerDelayMs?: number
  /** 心跳选项保留兼容：状态已固定在单行刷新，不再往历史里追加进度行。 */
  spinnerHeartbeatMs?: number
}

export interface TuiFinalInfo {
  /** 当前任务的 taskId，供终态摘要里的 `mod --resume <taskId>` 提示使用。 */
  taskId?: string
  exitCode: number
  durationMs: number
  usage?: BudgetUsage
  outcome?: LoopOutcome
  pendingApproval?: PendingApproval
}

export interface TuiSplashInfo {
  workspace: string
  model: string
  mode: string
  status: string
  version: string
}

function asTaskMode(value: string): TaskMode {
  return value === 'ask' || value === 'plan' || value === 'edit' || value === 'autopilot'
    ? value
    : 'edit'
}

function paintSummaryLine(line: FinalSummaryLine, palette: Palette, quiet = false): string {
  // 全屏对话里正文才是主角：收尾摘要整体压暗（错误 / 警告仍保留强调），
  // 避免“完成 · tokens · 耗时”这类脚注抢走助手回复的视觉重心。
  if (quiet && !line.error) return palette.dim(line.text)
  switch (line.tone) {
    case 'success':
      return palette.success(line.text)
    case 'warning':
      return palette.warn(line.text)
    case 'error':
      return palette.error(line.text)
    case 'dim':
      return palette.dim(line.text)
    case 'plain':
      return line.text
  }
}

/**
 * 收尾摘要的逐行内容：滚动历史与全屏 TUI 共用，且与行式 text 共用
 * `projectFinal → renderFinalSummaryLines` 这一份视图（OUT-PIPE-1 / OUT-WORD-9）。
 */
function buildFinalSummary(
  info: TuiFinalInfo,
  board: TaskBoardState,
  palette: Palette,
  mode: string,
  symbols: Symbols,
  quiet = false,
): Array<{ text: string; error: boolean }> {
  const state = {
    ...initialPresentationState(info.taskId ?? ''),
    // TUI 已把 assistant 正文显示在消息区，终态不再重复 summary。
    streamedBody: true,
    changedFiles: new Map([...board.changedFiles.entries()]),
  }
  const context: ProjectionContext = { mode: asTaskMode(mode), verbose: false }
  const finalized = projectFinal(
    state,
    {
      exitCode: info.exitCode,
      durationMs: info.durationMs,
      metrics: { counters: {}, timings: {} },
      ...(info.usage ? { usage: info.usage } : {}),
      ...(info.outcome ? { outcome: info.outcome } : {}),
      ...(info.pendingApproval ? { pendingApproval: info.pendingApproval } : {}),
    },
    context,
  )
  const finalItem = finalized.items.find((item) => item.kind === 'final')
  if (!finalItem || finalItem.kind !== 'final') return []
  return renderFinalSummaryLines(finalItem.view).map((line) => ({
    text: paintSummaryLine(
      { ...line, text: localizeDisplaySymbols(line.text, symbols) },
      palette,
      quiet,
    ),
    error: line.error,
  }))
}

export interface TuiIo extends CliIo {
  event(event: TaskEvent): void
  setStatus(text: string): void
  setMode(mode: string): void
  /** 当前状态文案；REPL 启动横幅直接复用它，避免维护第二份状态。 */
  getStatus?(): string
  /** 打印两行启动横幅（带图标与颜色）；不提供则退回纯文本两行。 */
  splash?(info: TuiSplashInfo): void
  /** 由本层生成的已知安全彩色文本（保留 SGR）；模型输出仍走剥离颜色的 out。 */
  rich?(text: string): void
  /** 同 `rich`，写错误通道（斜杠命令的红色 ✗ 提示）。 */
  richErr?(text: string): void
  /** 开始一个新任务：让底部实时看板显示任务标题与步骤。 */
  taskStarted?(title: string): void
  /** 运行中底部输入行：传入回调后接管单行输入；传 undefined 交还输入。 */
  setBusyInput?(handler: ((line: string) => void) | undefined): void
  /** 运行中 `/status` 用的一行进度摘要。 */
  getRunningStatus?(): string
  /** `fullscreen` 自带标题栏，REPL 不再往正文里塞启动横幅。 */
  readonly screen?: 'scrollback' | 'fullscreen'
  /** 任务收尾摘要：TUI 自己排版与着色，避免和事件流重复打印错误原因。 */
  final?(info: TuiFinalInfo): void
  /** 切换配色主题（`/theme` 命令）；全屏立即整帧重绘，滚动模式影响后续输出。 */
  setTheme?(name: string): void
}

interface LogLine {
  kind: 'log'
  text: string
  tone: 'normal' | 'warn'
  /** 由 TUI 自己上色的可信文本（终态摘要）；渲染时保留 SGR，不走 fit() 去色。 */
  rich?: boolean
}

interface TuiMessage {
  kind: 'message'
  id: string
  role: 'assistant' | 'tool' | 'system' | 'user'
  status: 'streaming' | 'running' | 'completed' | 'failed' | 'pending' | 'resolved'
  text: string
  tone: 'normal' | 'warn'
}

type TuiEntry = LogLine | TuiMessage
const MAX_TUI_ENTRIES = 1_000

const ALT_SCREEN_ON = '\x1b[?1049h'
const ALT_SCREEN_OFF = '\x1b[?1049l'
const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'

/** 运行中耗时：一分钟内保留一位小数，超过后按分秒显示。 */
function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0.0s'
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.floor(seconds % 60)
  return `${minutes}m ${rest}s`
}

/** 终端窗口 / 标签页标题：短小不截断，用品牌图标；异常时追加状态。 */
function terminalTitle(mode: string, status: string, symbols: Symbols): string {
  const statusSuffix = status === '就绪' ? '' : ` · ${status}`
  return `${symbols.brand} mod-agent · ${mode}${statusSuffix}`
}

/** 底部看板标题：只取任务首行，避免长 prompt 把整屏撑满。 */
function taskBoardTitle(prompt: string): string {
  const first = stripAnsi(prompt).trim().split(/\r?\n/u)[0]?.trim() ?? ''
  if (first.length === 0) return ''
  return first.length > 60 ? `${first.slice(0, 59)}…` : first
}

/** 设置终端标题（OSC 0），内容先去掉控制字符，避免工作区路径注入控制序列。 */
function writeTerminalTitle(base: CliIo, title: string): void {
  if (!base.isTty) return
  /* eslint-disable-next-line no-control-regex */
  const safe = stripAnsi(title).replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
  base.out(`\x1b]0;${safe}\x07`)
}

/** 强制退出前兜底：只对真实终端输出，避免污染 headless 的 stdout。 */
export function restoreTerminal(): void {
  if (!process.stdout.isTTY) return
  process.stdout.write(`${SHOW_CURSOR}${ALT_SCREEN_OFF}`)
}
const CLEAR = '\x1b[2J\x1b[H'
const MAX_LOG_LINE_CHARS = 16_000
const LINE_TRUNCATION_MARKER = ' …[line truncated]'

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

export function createTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  // 非 TTY 直通：重定向到文件时不写控制符，也不进入备用屏幕。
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
      screen: 'fullscreen',
      close: () => base.close(),
    }
  }

  let mode = options.mode
  let status = '就绪'
  let footerPrompt = '> '
  let reading = false
  /** 全屏输入行自己的行编辑器状态：不交给 readline，避免它用 `\x1b[0J` 清掉输入框下方。 */
  let inputChars: string[] = []
  let inputCursor = 0
  let inputCursorCol = 4
  const inputHistory: string[] = []
  let historyIndex = 0
  let historyDraft = ''
  let closed = false
  let timer: NodeJS.Timeout | undefined
  /** 启动横幅信息（版本 / 模型）；由 REPL 的 `splash()` 注入，头部与底栏都从这里取。 */
  let splashInfo: TuiSplashInfo | undefined
  let userMessageCount = 0
  const capabilities = options.capabilities ?? detectUiCapabilities(base)
  const symbols = selectSymbols(capabilities)
  footerPrompt = `${symbols.prompt} `
  // 整帧重绘时颜色要在 `fit()` 之后套，否则会被宽度计算剥掉。
  let palette: Palette = createPaletteFor(capabilities, options.theme)
  /** 底部状态栏的计算机负载；注入时每次渲染现取，否则由采样器定时更新。 */
  let sampledLoad: SystemLoad | undefined
  let loadSampler: SystemLoadSampler | undefined
  if (options.systemLoad) {
    sampledLoad = options.systemLoad()
  } else if (options.attachResize !== false && base.isTty && process.stdout.isTTY === true) {
    loadSampler = createSystemLoadSampler()
  }
  const entries: TuiEntry[] = []
  const messages = new Map<string, TuiMessage>()
  let board: TaskBoardState = createTaskBoard()
  let entryOffset = 0
  // 模型流式 delta 通常按 token/小片段到达；把同一行的连续片段合并，
  // 避免每个 delta 都变成一条 LogLine，造成视觉碎片和 O(delta × log) 重排。
  let lineOpen = false
  let onResize: (() => void) | undefined
  let resizeTimer: NodeJS.Timeout | undefined
  const spinnerFrames = symbols.spinner
  const animate = options.animate ?? (base.isTty && process.stdout.isTTY === true)
  const spinnerDelayMs = options.spinnerDelayMs ?? 180
  const spinnerHeartbeatMs = options.spinnerHeartbeatMs ?? 10_000
  let spinnerTimer: NodeJS.Timeout | undefined
  let spinnerDelayTimer: NodeJS.Timeout | undefined
  let spinnerHeartbeatTimer: NodeJS.Timeout | undefined
  let retryLabelTimer: NodeJS.Timeout | undefined
  let spinnerActive = false
  let spinnerFrameIndex = 0
  let spinnerLabel = '等待模型响应'
  let spinnerStartedAt = 0
  let busyInputHandler: ((line: string) => void) | undefined
  let busyBuffer = ''
  let busyCaptureRelease: (() => void) | undefined
  let promptActive = false

  const clearHeartbeat = (): void => {
    if (spinnerHeartbeatTimer) clearInterval(spinnerHeartbeatTimer)
    spinnerHeartbeatTimer = undefined
  }
  const scheduleHeartbeat = (): void => {
    clearHeartbeat()
    if (!animate || closed || spinnerHeartbeatMs <= 0) return
    // 心跳只负责驱动整帧重绘，让顶部/底部 spinner 的耗时持续刷新；
    // 不再往对话区追加“⋯ 等待模型响应 · 已等待 10.0s”这类事后残留的日志行。
    spinnerHeartbeatTimer = setInterval(() => {
      if (!spinnerActive || closed) return
      schedule()
    }, spinnerHeartbeatMs)
    spinnerHeartbeatTimer.unref?.()
  }
  const stopSpinner = (): void => {
    spinnerActive = false
    if (spinnerDelayTimer) clearTimeout(spinnerDelayTimer)
    spinnerDelayTimer = undefined
    if (retryLabelTimer) clearTimeout(retryLabelTimer)
    retryLabelTimer = undefined
    if (spinnerTimer) clearInterval(spinnerTimer)
    spinnerTimer = undefined
    clearHeartbeat()
  }
  const startSpinner = (label?: string): void => {
    if (label !== undefined) spinnerLabel = label
    if (retryLabelTimer) clearTimeout(retryLabelTimer)
    retryLabelTimer = undefined
    if (!animate || closed) return
    spinnerStartedAt = Date.now()
    spinnerFrameIndex = 0
    scheduleHeartbeat()
    if (spinnerActive) {
      schedule()
      return
    }
    spinnerActive = true
    spinnerDelayTimer = setTimeout(() => {
      spinnerDelayTimer = undefined
      if (!spinnerActive || closed) return
      schedule()
      spinnerTimer = setInterval(() => {
        spinnerFrameIndex += 1
        schedule()
      }, 90)
      spinnerTimer.unref?.()
    }, spinnerDelayMs)
    spinnerDelayTimer.unref?.()
  }
  const updateSpinner = (label: string): void => {
    if (spinnerLabel === label) return
    spinnerLabel = label
    spinnerStartedAt = Date.now()
    scheduleHeartbeat()
    if (spinnerActive) schedule()
  }

  const size = (): { columns: number; rows: number } => ({
    columns: Math.max(20, options.columns ?? process.stdout.columns ?? 80),
    rows: Math.max(10, options.rows ?? process.stdout.rows ?? 24),
  })

  const write = (text: string): void => {
    if (!closed) base.out(text)
  }

  const schedule = (): void => {
    if (closed || reading || timer) return
    timer = setTimeout(() => {
      timer = undefined
      render()
    }, 40)
    // 不让一帧重绘拖住进程退出
    timer.unref?.()
  }

  const renderNow = (force = false): void => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    render(force)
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
        renderNow()
        if (submitted.trim().length > 0) busyInputHandler?.(submitted)
        return
      }
      if (key.name === 'backspace') {
        busyBuffer = [...busyBuffer].slice(0, -1).join('')
        renderNow()
        return
      }
      if (key.ctrl && key.name === 'u') {
        busyBuffer = ''
        renderNow()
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
      renderNow()
    })
    renderNow()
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

  const append = (text: string, tone: LogLine['tone'], rich = false): void => {
    const clean = text.replace(/\r/g, '')
    const parts = clean.split('\n')
    const endsWithNewline = clean.endsWith('\n')
    if (endsWithNewline) parts.pop()

    for (const [index, part] of parts.entries()) {
      const isFirst = index === 0
      const previous = entries[entries.length - 1]
      const incoming =
        isFirst && lineOpen && previous?.kind === 'log' && previous.tone === tone
          ? previous.text + part
          : part
      const bounded =
        incoming.length > MAX_LOG_LINE_CHARS
          ? incoming.slice(0, MAX_LOG_LINE_CHARS - LINE_TRUNCATION_MARKER.length) +
            LINE_TRUNCATION_MARKER
          : incoming
      if (isFirst && lineOpen && previous?.kind === 'log' && previous.tone === tone) {
        previous.text = bounded
      } else {
        entries.push(
          rich
            ? { kind: 'log', text: bounded, tone, rich: true }
            : { kind: 'log', text: bounded, tone },
        )
      }
    }

    // 空字符串/单独换行仍然需要正确结束当前行。
    lineOpen = !endsWithNewline && parts.length > 0
    trimEntries()
    schedule()
  }

  const trimEntries = (): void => {
    const activeCount = entries.length - entryOffset
    if (activeCount <= MAX_TUI_ENTRIES) return

    const removeCount = activeCount - MAX_TUI_ENTRIES
    for (let index = entryOffset; index < entryOffset + removeCount; index += 1) {
      const entry = entries[index]
      if (entry?.kind === 'message') messages.delete(entry.id)
    }
    entryOffset += removeCount

    // 延迟压缩，避免高频事件下每次都 shift / splice。
    if (entryOffset >= MAX_TUI_ENTRIES) {
      entries.splice(0, entryOffset)
      entryOffset = 0
    }
  }

  const upsertMessage = (message: TuiMessage): void => {
    const current = messages.get(message.id)
    if (current) {
      current.role = message.role
      current.status = message.status
      current.text = message.text.slice(0, MAX_LOG_LINE_CHARS)
      current.tone = message.tone
    } else {
      const bounded = { ...message, text: message.text.slice(0, MAX_LOG_LINE_CHARS) }
      messages.set(message.id, bounded)
      entries.push(bounded)
      trimEntries()
    }
    schedule()
  }

  // 事件可能被持久化 / 重连层重发，用有界滑动窗口去重，避免重复追加助手文本。
  const seenEventIds = new Set<string>()
  const eventIdRing = new Array<string | undefined>(4_096).fill(undefined)
  const MAX_SEEN_EVENT_IDS = eventIdRing.length
  let eventIdCursor = 0
  let eventIdCount = 0

  const event = (item: TaskEvent): void => {
    const eventKey = `${item.taskId}:${item.eventId}`
    if (seenEventIds.has(eventKey)) return
    if (eventIdCount < MAX_SEEN_EVENT_IDS) {
      eventIdRing[(eventIdCursor + eventIdCount) % MAX_SEEN_EVENT_IDS] = eventKey
      eventIdCount += 1
    } else {
      const expired = eventIdRing[eventIdCursor]
      if (expired !== undefined) seenEventIds.delete(expired)
      eventIdRing[eventIdCursor] = eventKey
      eventIdCursor = (eventIdCursor + 1) % MAX_SEEN_EVENT_IDS
    }
    seenEventIds.add(eventKey)

    const payload = isRecord(item.payload) ? item.payload : {}
    board = applyBoardEvent(board, item)
    const taskPrefix = item.taskId

    switch (item.type) {
      case 'model.requested':
        startSpinner('等待模型响应')
        break
      case 'model.responded':
        startSpinner('整理响应')
        break
      case 'agent.message_delta':
        stopSpinner()
        break
      case 'task.status_changed':
        if (payload.to === 'running') startSpinner('等待模型响应')
        break
      case 'tool.started': {
        const tool = typeof payload.tool === 'string' ? payload.tool : 'tool'
        const kind = classifyTool(tool)
        const label =
          kind === 'read'
            ? '检查代码'
            : kind === 'edit'
              ? '修改代码'
              : kind === 'command'
                ? '运行命令'
                : `执行 ${tool}`
        startSpinner(label)
        break
      }
      case 'tool.completed':
        startSpinner('等待模型响应')
        break
      case 'approval.required':
        stopSpinner()
        break
      case 'approval.decided':
        startSpinner('继续执行')
        break
      case 'validation.started':
        updateSpinner('运行验证')
        break
      case 'retry.api': {
        const attempt = typeof payload.attempt === 'number' ? payload.attempt : '?'
        const maxRetries = typeof payload.maxRetries === 'number' ? payload.maxRetries : '?'
        const retryDelayMs =
          typeof payload.retryDelayMs === 'number' ? payload.retryDelayMs : undefined
        const retryLabel = `请求失败，等待重试（${attempt}/${maxRetries}）`
        startSpinner(retryLabel)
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
        break
      }
      case 'task.completed':
      case 'task.failed':
      case 'task.cancelled':
        stopSpinner()
        break
      default:
        break
    }

    if (item.type === 'agent.message_delta') {
      const turn = typeof payload.turn === 'number' ? payload.turn : 0
      const id = `assistant:${taskPrefix}:${turn}`
      const current = messages.get(id)
      const delta = typeof payload.text === 'string' ? payload.text : ''
      upsertMessage({
        kind: 'message',
        id,
        role: 'assistant',
        status: 'streaming',
        tone: 'normal',
        text: (current?.text ?? '') + delta,
      })
      return
    }

    if (
      item.type === 'tool.started' ||
      item.type === 'tool.progress' ||
      item.type === 'tool.completed'
    ) {
      const callId = typeof payload.callId === 'string' ? payload.callId : item.eventId
      const id = `tool:${taskPrefix}:${callId}`
      const current = messages.get(id)
      const tool = typeof payload.tool === 'string' ? payload.tool : 'tool'
      const kind = classifyTool(tool)

      // 内部只读与写文件不刷日志：读取聚合到底部看板，改动文件由最终摘要列出。
      if (kind === 'read' || kind === 'edit') return

      if (item.type === 'tool.started') {
        for (const message of messages.values()) {
          if (
            message.id.startsWith(`assistant:${taskPrefix}:`) &&
            message.role === 'assistant' &&
            message.status === 'streaming'
          ) {
            message.status = 'completed'
          }
        }
        const detail = typeof payload.detail === 'string' ? payload.detail : ''
        upsertMessage({
          kind: 'message',
          id,
          role: 'tool',
          status: 'running',
          tone: 'normal',
          text:
            kind === 'command'
              ? `$ ${detail || tool}`
              : `tool · ${tool} · running${detail ? ` · ${detail}` : ''}`,
        })
      } else if (item.type === 'tool.progress') {
        if (!current) return
        const stream = payload.stream === 'stderr' ? 'stderr' : 'stdout'
        const chunk = typeof payload.text === 'string' ? payload.text : ''
        upsertMessage({
          kind: 'message',
          id,
          role: 'tool',
          status: 'running',
          tone: stream === 'stderr' ? 'warn' : 'normal',
          text: current.text + chunk,
        })
      } else {
        const succeeded = payload.status === 'succeeded'
        const status = succeeded ? 'completed' : 'failed'
        const duration = typeof payload.durationMs === 'number' ? ` · ${payload.durationMs}ms` : ''
        const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : undefined
        const errorMessage =
          typeof payload.errorMessage === 'string' ? payload.errorMessage : undefined
        const error = errorCode
          ? `\n${formatToolFailure(errorCode, errorMessage)}${errorCode ? ` · ${errorCode}` : ''}`
          : ''
        if (kind === 'command') {
          const detail = typeof payload.detail === 'string' ? payload.detail : ''
          const command =
            typeof payload.command === 'string' && payload.command.length > 0
              ? payload.command
              : detail || tool
          const summary =
            succeeded &&
            typeof payload.resultSummary === 'string' &&
            payload.resultSummary.length > 0
              ? ` ${payload.resultSummary}`
              : ''
          upsertMessage({
            kind: 'message',
            id,
            role: 'tool',
            status,
            tone: status === 'failed' ? 'warn' : 'normal',
            text: succeeded
              ? `$ ${command} ${symbols.ok}${summary}${duration}`
              : `$ ${command} · 失败${duration}${error}`,
          })
        } else {
          upsertMessage({
            kind: 'message',
            id,
            role: 'tool',
            status,
            tone: status === 'failed' ? 'warn' : 'normal',
            text:
              (current?.text ?? `tool · ${tool}`) +
              `\n${succeeded ? 'completed' : 'failed'}${duration}${error}`,
          })
        }
      }
      return
    }

    if (item.type === 'approval.required' || item.type === 'approval.decided') {
      const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : item.eventId
      const id = `approval:${taskPrefix}:${approvalId}`
      const tool = typeof payload.tool === 'string' ? payload.tool : 'tool'
      const decision =
        payload.decision === 'allowed' ? 'approved' : payload.decision === 'denied' ? 'denied' : ''
      const required = item.type === 'approval.required'
      const reason =
        item.type === 'approval.required'
          ? formatApprovalReason(typeof payload.reason === 'string' ? payload.reason : undefined)
          : undefined
      upsertMessage({
        kind: 'message',
        id,
        role: 'system',
        status: required ? 'pending' : 'resolved',
        tone: required || decision === 'denied' ? 'warn' : 'normal',
        text: required
          ? `${symbols.warn} 等待审批 · ${tool}${reason ? ` · ${reason}` : ''}`
          : decision === 'denied'
            ? `${symbols.fail} 已拒绝 · ${tool}`
            : `${symbols.ok} 已批准 · ${tool}`,
      })
      return
    }

    if (
      item.type === 'task.completed' ||
      item.type === 'task.failed' ||
      item.type === 'task.cancelled'
    ) {
      for (const message of messages.values()) {
        const belongsToTask =
          message.id.startsWith(`assistant:${taskPrefix}:`) ||
          message.id.startsWith(`tool:${taskPrefix}:`)
        if (belongsToTask && (message.status === 'streaming' || message.status === 'running')) {
          message.status = item.type === 'task.completed' ? 'completed' : 'failed'
        }
      }
    }
    // 单行刷新 / 最终摘要会统一交代这些结果，不在这里逐条写日志。
    if (item.type === 'task.completed') return
    if (item.type === 'file.changed' || item.type === 'task.plan_updated') return
    if (item.type === 'validation.completed' && payload.status === 'passed') return

    if (item.type === 'task.warning') {
      // 与 text 模式共用同一份人话描述；先剥控制序列再写入消息列表。
      upsertMessage({
        kind: 'message',
        id: `event:${item.eventId}`,
        role: 'system',
        status: 'completed',
        tone: 'warn',
        text: `${symbols.warn} ${stripAnsi(describeTaskWarning(item.payload))}`,
      })
      return
    }

    // 其余都是内部生命周期事件（model.requested/responded、task.status_changed、task.started、
    // task.environment、checkpoint.created、validation.*、retry.api、plan_ready/updated、
    // task.failed/cancelled、task.completed 等）：它们只驱动看板、spinner 与终态摘要，不进对话区，
    // 避免 `[system · completed] task status` 这类噪声把对话刷满。
  }

  const render = (force = false): void => {
    if (closed || (reading && !force)) return
    const { columns, rows } = size()
    const spinnerFrame =
      spinnerFrames[spinnerFrameIndex % spinnerFrames.length] ?? spinnerFrames[0] ?? '*'
    const boardLines: string[] = []
    if (board.title.length > 0 || board.steps.length > 0) {
      if (board.title.length > 0) {
        const elapsed = formatElapsed((Date.now() - (board.startedAt || spinnerStartedAt)) / 1000)
        boardLines.push(
          palette.bold(truncateToWidth(`${board.title} · Working · ${elapsed}`, columns)),
        )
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
          Math.max(4, columns - 4),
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
          palette.dim(`  $ ${truncateToWidth(board.command.text, Math.max(4, columns - 4))}`),
        )
      }
    }
    const logoLines = logoFor(capabilities.unicode)
    const showLogo = rows >= 22 && columns >= logoWidth(logoLines)
    const headerStatus = spinnerActive
      ? `${spinnerFrame} ${status} · ${spinnerLabel} · ${formatElapsed((Date.now() - spinnerStartedAt) / 1000)}`
      : status
    const spinnerText =
      spinnerActive && spinnerLabel.length > 0
        ? `${spinnerFrame} ${spinnerLabel} · ${formatElapsed((Date.now() - spinnerStartedAt) / 1000)}`
        : ''
    const statusText = spinnerText
      ? palette.accent(spinnerText)
      : status === '就绪'
        ? palette.success(`${symbols.ok} 就绪`)
        : palette.warn(`${symbols.warn} ${status}`)
    const headerLines: string[] = []
    if (showLogo) {
      for (const line of logoLines) headerLines.push(palette.logo(fit(line, columns)))
      const sep = palette.dim(' · ')
      const brand = splashInfo
        ? `${palette.brand('mod-agent')} ${palette.dim(`v${splashInfo.version}`)}`
        : palette.brand('mod-agent')
      const modelName = splashInfo?.model ?? '默认模型'
      const modeName = splashInfo?.mode ?? mode
      const workspacePath = splashInfo?.workspace ?? options.workspace
      // 与滚动历史启动横幅保持同一套两行标题：第一行品牌 / 模型 / 模式，
      // 第二行工作区 / 状态 / 输入提示；不把模型名写成标签式参数列表。
      headerLines.push(
        fitAnsi(
          ` ${symbols.model} ${brand}${sep}${palette.accent(modelName)}${sep}${palette.warn(modeName)}`,
          columns,
        ),
      )
      headerLines.push(
        fitAnsi(
          ` ${symbols.folder} ${palette.path(workspacePath)}${sep}${statusText}${sep}${palette.dim(
            '输入任务开始，/help 查看命令',
          )}`,
          columns,
        ),
      )
    } else {
      const header = fit(` mod-agent  ${options.workspace} · ${mode} · ${headerStatus} `, columns)
      headerLines.push(palette.badge(header))
    }
    const inputLineCount = 3
    const footerLineCount = 1
    // 看板最多占用正文之外的全部行，避免小窗口里整帧超过 rows 触发终端滚动。
    const boardBudget = Math.max(
      0,
      rows - headerLines.length - inputLineCount - footerLineCount - 1,
    )
    if (boardLines.length > boardBudget) boardLines.length = boardBudget
    // 看板行同样补齐到整行宽：看板收起时新帧的空白行会盖掉上一帧残留的字。
    for (let index = 0; index < boardLines.length; index += 1) {
      const line = boardLines[index]
      if (line !== undefined) boardLines[index] = fitAnsi(line, columns)
    }
    const bodyRows = Math.max(
      1,
      rows - headerLines.length - boardLines.length - inputLineCount - footerLineCount,
    )
    // 只从尾部收集视口需要的行，渲染成本与可见行数成正比。
    type VisibleLine = { text: string; tone: LogLine['tone']; rich: boolean; band: boolean }
    const visible: VisibleLine[] = []
    for (let index = entries.length - 1; index >= 0 && visible.length < bodyRows; index -= 1) {
      const entry = entries[index]
      if (!entry) continue
      const lines: Array<{ text: string; rich: boolean; band: boolean }> = []
      if (entry.kind === 'message' && entry.role === 'user') {
        // 用户输入：整行背景带，首行带提示符，续行缩进对齐。
        wrapPlain(entry.text, Math.max(4, columns - 4)).forEach((line, lineIndex) => {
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
          for (const wrapped of wrapAnsi(line, Math.max(4, columns - 2))) {
            const prefix = first ? marker : '  '
            first = false
            lines.push({ text: `${prefix}${wrapped}`, rich: true, band: false })
          }
        })
      } else {
        const text = entry.text
        const logRich = entry.kind === 'log' && entry.rich === true
        const wrappedLines = logRich
          ? wrapAnsi(text.length === 0 ? ' ' : text, columns)
          : wrapPlain(text.length === 0 ? ' ' : text, columns)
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
    const body: string[] = []
    for (const line of visible) {
      if (line.band) {
        body.push(palette.userBand(fit(line.text, columns)))
      } else if (line.rich) {
        body.push(fitAnsi(line.text, columns))
      } else {
        const fitted = fit(line.text, columns)
        body.push(line.tone === 'warn' ? palette.warn(fitted) : fitted)
      }
    }
    while (body.length < bodyRows) body.push(' '.repeat(columns))
    // 输入框：圆角边框 + 一行输入；读输入时把硬件光标停在提示符后，readline 直接就地回显。
    const horizontal = symbols.boxHorizontal.repeat(Math.max(0, columns - 2))
    const border = (text: string): string => palette.dim(text)
    const inputTop = border(`${symbols.boxTopLeft}${horizontal}${symbols.boxTopRight}`)
    const inputBottom = border(`${symbols.boxBottomLeft}${horizontal}${symbols.boxBottomRight}`)
    const busyMode = Boolean(busyInputHandler && busyCaptureRelease)
    const innerWidth = Math.max(4, columns - 4)
    let rawInput: string
    let placeholder = false
    if (busyMode) {
      const hasBuffer = busyBuffer.length > 0
      rawInput = `${symbols.prompt} ${hasBuffer ? `${busyBuffer}${symbols.cursor}` : '输入 /status 查看状态 · Ctrl-C 停止'}`
      placeholder = !hasBuffer
    } else if (reading) {
      const promptWidth = displayWidth(footerPrompt)
      const maxInputWidth = Math.max(1, innerWidth - promptWidth - 1)
      let start = 0
      while (
        start < inputCursor &&
        displayWidth(inputChars.slice(start, inputCursor).join('')) > maxInputWidth
      ) {
        start += 1
      }
      let end = inputCursor
      while (
        end < inputChars.length &&
        displayWidth(inputChars.slice(start, end + 1).join('')) <= maxInputWidth
      ) {
        end += 1
      }
      const view = inputChars.slice(start, end).join('')
      rawInput = `${footerPrompt}${view}`
      inputCursorCol = 3 + promptWidth + displayWidth(inputChars.slice(start, inputCursor).join(''))
    } else {
      rawInput = `${symbols.prompt} 输入任务开始，/help 查看命令`
      placeholder = true
    }
    const fittedInput = fit(rawInput, innerWidth)
    const styledInput = placeholder ? palette.dim(fittedInput) : palette.accent(fittedInput)
    const inputMiddle = `${border(symbols.boxVertical)} ${styledInput} ${border(symbols.boxVertical)}`
    // 最底一行常驻：模型 · 模式 · CPU / 内存占用率 · 帮助与快捷键。
    const load = options.systemLoad ? options.systemLoad() : sampledLoad
    const footerParts: string[] = [splashInfo?.model ?? 'mod-agent', mode]
    if (load) {
      footerParts.push(`CPU ${load.cpuPercent === undefined ? '--' : `${load.cpuPercent}%`}`)
      footerParts.push(`内存 ${load.memoryPercent}%`)
    }
    footerParts.push('/help 命令', 'Ctrl-C 中断')
    const footerLine = palette.dim(fit(` ${footerParts.join(' · ')} `, columns))
    const screen = [
      ...headerLines,
      ...body,
      ...boardLines,
      inputTop,
      inputMiddle,
      inputBottom,
      footerLine,
    ].join('\r\n')
    // 读输入：光标定位到输入框中间的提示符末尾并显示（readline 以空 prompt 就地回显）。
    // 其余状态把光标收回左上角并隐藏，避免停在第最后一行末尾触发待换行状态。
    const cursorSuffix = reading
      ? `\x1b[${headerLines.length + bodyRows + boardLines.length + 2};${Math.max(1, Math.min(columns, inputCursorCol))}H${SHOW_CURSOR}`
      : `\x1b[H${HIDE_CURSOR}`
    // 整帧绘制期间关闭自动折行：每行都补齐到列宽，最后一行写满时若开启自动折行，
    // Windows 控制台（conhost / Windows Terminal）会把整屏向上顶一行，逐帧累积成残影。
    write(`\x1b[?7l\x1b[H${screen}\x1b[J${cursorSuffix}\x1b[?7h`)
  }

  loadSampler?.start((value) => {
    sampledLoad = value
    schedule()
  })
  write(`${ALT_SCREEN_ON}${HIDE_CURSOR}${CLEAR}`)
  writeTerminalTitle(base, terminalTitle(mode, status, symbols))
  render()

  if (options.attachResize !== false && process.stdout.isTTY) {
    // 去抖 50ms：拖拽窗口时 resize 事件很密，每个事件都整帧重绘会明显拖慢。
    onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined
        if (!closed) renderNow()
      }, 50)
      resizeTimer.unref?.()
    }
    process.stdout.on('resize', onResize)
  }

  const tui: TuiIo = {
    isTty: base.isTty,
    out: (text) => append(text, 'normal'),
    err: (text) => append(text, 'warn'),
    rich: (text) => append(text, 'normal'),
    richErr: (text) => append(text, 'warn'),
    event,
    async ask(question: string): Promise<string | null> {
      const rawPrompt = question.replace(/\s+/g, ' ').trim() || '>'
      const isUserPrompt = rawPrompt === '>' || rawPrompt === symbols.prompt
      const displayPrompt = isUserPrompt ? symbols.prompt : rawPrompt
      footerPrompt = displayPrompt.endsWith(' ') ? displayPrompt : `${displayPrompt} `
      promptActive = true
      stopBusyCapture()
      reading = true
      inputChars = []
      inputCursor = 0
      inputCursorCol = 3 + displayWidth(footerPrompt)
      historyIndex = inputHistory.length
      historyDraft = ''
      renderNow(true)
      // 全屏输入行自己接管按键：Node readline 每次重画都会先发 `\x1b[0J` 清屏，
      // 而这里的光标在屏幕中部的输入框里，清屏会把输入框下半截和底栏一起抹掉。
      // 非真实终端（测试替身 / 无 captureKeys）继续走 base.ask。
      const capture = base.isTty ? base.captureKeys?.bind(base) : undefined
      try {
        const answer = capture
          ? await new Promise<string | null>((resolve) => {
              let settled = false
              let release: () => void = () => {}
              const finish = (value: string | null): void => {
                if (settled) return
                settled = true
                release()
                if (value !== null && value.trim().length > 0 && isUserPrompt) {
                  inputHistory.push(value)
                  if (inputHistory.length > 100) inputHistory.shift()
                }
                resolve(closed ? null : value)
              }
              const refresh = (): void => {
                renderNow(true)
              }
              const specialKeys = [
                'left',
                'right',
                'up',
                'down',
                'escape',
                'tab',
                'home',
                'end',
                'pageup',
                'pagedown',
              ]
              release = capture((key: CapturedKey) => {
                if (settled) return
                if (key.ctrl && key.name === 'c') {
                  finish(null)
                  process.emit('SIGINT', 'SIGINT')
                  return
                }
                if (key.ctrl && key.name === 'd') {
                  if (inputChars.length === 0) {
                    finish(null)
                    return
                  }
                  if (inputCursor < inputChars.length) {
                    inputChars.splice(inputCursor, 1)
                    refresh()
                  }
                  return
                }
                if (key.name === 'return' || key.name === 'enter') {
                  finish(inputChars.join(''))
                  return
                }
                if (key.name === 'backspace') {
                  if (inputCursor > 0) {
                    inputChars.splice(inputCursor - 1, 1)
                    inputCursor -= 1
                    refresh()
                  }
                  return
                }
                if (key.name === 'delete') {
                  if (inputCursor < inputChars.length) {
                    inputChars.splice(inputCursor, 1)
                    refresh()
                  }
                  return
                }
                if (key.name === 'left') {
                  if (inputCursor > 0) {
                    inputCursor -= 1
                    refresh()
                  }
                  return
                }
                if (key.name === 'right') {
                  if (inputCursor < inputChars.length) {
                    inputCursor += 1
                    refresh()
                  }
                  return
                }
                if (key.name === 'home' || (key.ctrl && key.name === 'a')) {
                  inputCursor = 0
                  refresh()
                  return
                }
                if (key.name === 'end' || (key.ctrl && key.name === 'e')) {
                  inputCursor = inputChars.length
                  refresh()
                  return
                }
                if (key.ctrl && key.name === 'u') {
                  inputChars = []
                  inputCursor = 0
                  refresh()
                  return
                }
                if (key.name === 'up' || key.name === 'down') {
                  if (inputHistory.length === 0) return
                  if (key.name === 'up') {
                    if (historyIndex === inputHistory.length) historyDraft = inputChars.join('')
                    if (historyIndex > 0) {
                      historyIndex -= 1
                      inputChars = Array.from(inputHistory[historyIndex] ?? '')
                      inputCursor = inputChars.length
                      refresh()
                    }
                  } else if (historyIndex < inputHistory.length) {
                    historyIndex += 1
                    const next =
                      historyIndex === inputHistory.length
                        ? historyDraft
                        : (inputHistory[historyIndex] ?? '')
                    inputChars = Array.from(next)
                    inputCursor = inputChars.length
                    refresh()
                  }
                  return
                }
                if (key.ctrl || key.meta) return
                if (
                  key.name !== undefined &&
                  (specialKeys.includes(key.name) || /^f\d+$/u.test(key.name))
                ) {
                  return
                }
                const chars = [...key.sequence].filter(
                  (ch) => ch >= ' ' && ch !== '\x7f' && ch !== '\x1b',
                )
                if (chars.length === 0) return
                inputChars.splice(inputCursor, 0, ...chars)
                inputCursor += chars.length
                refresh()
              })
              if (closed) finish(null)
            })
          : await base.ask('')
        if (answer !== null) {
          const trimmed = answer.trim()
          if (isUserPrompt && trimmed.length > 0) {
            // 用户输入进对话区：整行背景带，与普通背景的 AI 回复区分。
            userMessageCount += 1
            upsertMessage({
              kind: 'message',
              id: `user:${userMessageCount}`,
              role: 'user',
              status: 'completed',
              tone: 'normal',
              text: trimmed,
            })
          } else {
            append(`${footerPrompt}${answer}`, 'normal')
          }
        }
        return answer
      } finally {
        reading = false
        promptActive = false
        footerPrompt = `${symbols.prompt} `
        inputChars = []
        inputCursor = 0
        if (busyInputHandler) startBusyCapture()
        renderNow()
      }
    },
    splash(info) {
      splashInfo = info
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      renderNow(true)
    },
    setTheme(name) {
      palette = createPaletteFor(capabilities, name)
      renderNow(true)
    },
    setStatus(text) {
      if (status === text) return
      status = text
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      if (status === '运行中') startSpinner('等待模型响应')
      else stopSpinner()
      schedule()
    },
    taskStarted(title) {
      board = createTaskBoard(taskBoardTitle(title), Date.now())
      schedule()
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
      }
      schedule()
    },
    getRunningStatus: () => runningStatusText(),
    setMode(next) {
      if (mode === next) return
      mode = next
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      schedule()
    },
    getStatus: () => status,
    screen: 'fullscreen',
    final(info) {
      stopBusyCapture()
      stopSpinner()
      // 终态收起任务看板：不留着过期的 “Working · 2m52s” 挂在输入框上方。
      board = createTaskBoard()
      for (const entry of buildFinalSummary(info, board, palette, mode, symbols, true)) {
        append(`${entry.text}\n`, entry.error ? 'warn' : 'normal', true)
      }
      schedule()
    },
    close(): void {
      if (closed) return
      closed = true
      stopBusyCapture()
      stopSpinner()
      if (timer) clearTimeout(timer)
      timer = undefined
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = undefined
      if (onResize) process.stdout.off('resize', onResize)
      loadSampler?.stop()
      loadSampler = undefined
      base.out(`${SHOW_CURSOR}${ALT_SCREEN_OFF}\x1b[?7h`)
      base.close()
    },
  }

  if (base.select) {
    const baseSelect = base.select.bind(base)
    tui.select = async (question, options, defaultIndex) => {
      promptActive = true
      stopBusyCapture()
      reading = true
      renderNow(true)
      try {
        return await baseSelect(question, options, defaultIndex)
      } finally {
        reading = false
        promptActive = false
        if (busyInputHandler) startBusyCapture()
        renderNow()
      }
    }
  }
  return tui
}
