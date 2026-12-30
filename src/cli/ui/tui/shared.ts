/**
 * TUI 两种渲染模式（全屏 React Ink / 滚动历史）共用的类型、常量和纯函数。
 *
 * 拆出来的原因：全屏实现搬到了 `./ink/`，滚动历史实现仍在 `./tui.ts`；
 * 两边必须共享同一份 `TuiIo` 契约、收尾摘要与标题函数，避免出现两份分叉的副本。
 */

import type { CliIo } from '../../io'
import type { BudgetUsage, TaskEvent, TaskMode } from '../../../shared/contracts'
import type { LoopOutcome } from '../../../runtime/loop/index'
import type { PendingApproval } from '../../../runtime/driver'
import { localizeDisplaySymbols, type Symbols } from '../shared/symbols'
import { stripAnsi } from '../shared/text'
import type { Palette } from '../shared/color'
import type { TerminalCapabilities } from '../shared/capabilities'
import type { SystemLoad } from './system-load'
import type { TaskBoardState } from './task-board'
import { renderFinalSummaryLines, type FinalSummaryLine } from '../output/presenters/line'
import { initialPresentationState, projectFinal } from '../output/presenters/project'
import type { ProjectionContext } from '../output/presenters/types'

export interface TuiOptions {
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
  /**
   * 全屏 TUI 的按键输入源；缺省 `process.stdin`。
   * 测试可注入一个带 `isTTY` / `setRawMode` 的假流驱动 Ink `useInput`。
   */
  stdin?: NodeJS.ReadableStream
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

export interface LogLine {
  kind: 'log'
  text: string
  tone: 'normal' | 'warn'
  /** 由 TUI 自己上色的可信文本（终态摘要）；渲染时保留 SGR，不走 fit() 去色。 */
  rich?: boolean
}

export interface TuiMessage {
  kind: 'message'
  id: string
  role: 'assistant' | 'tool' | 'system' | 'user'
  status: 'streaming' | 'running' | 'completed' | 'failed' | 'pending' | 'resolved'
  text: string
  tone: 'normal' | 'warn'
}

export type TuiEntry = LogLine | TuiMessage
export const MAX_TUI_ENTRIES = 1_000

export const ALT_SCREEN_ON = '\x1b[?1049h'
export const ALT_SCREEN_OFF = '\x1b[?1049l'
export const HIDE_CURSOR = '\x1b[?25l'
export const SHOW_CURSOR = '\x1b[?25h'
export const CLEAR = '\x1b[2J\x1b[H'
export const MAX_LOG_LINE_CHARS = 16_000
export const LINE_TRUNCATION_MARKER = ' …[line truncated]'

/** 运行中耗时：一分钟内保留一位小数，超过后按分秒显示。 */
export function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0.0s'
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.floor(seconds % 60)
  return `${minutes}m ${rest}s`
}

/** 终端窗口 / 标签页标题：短小不截断，用品牌图标；异常时追加状态。 */
export function terminalTitle(mode: string, status: string, symbols: Symbols): string {
  const statusSuffix = status === '就绪' ? '' : ` · ${status}`
  return `${symbols.brand} mod-agent · ${mode}${statusSuffix}`
}

/** 底部看板标题：只取任务首行，避免长 prompt 把整屏撑满。 */
export function taskBoardTitle(prompt: string): string {
  const first = stripAnsi(prompt).trim().split(/\r?\n/u)[0]?.trim() ?? ''
  if (first.length === 0) return ''
  return first.length > 60 ? `${first.slice(0, 59)}…` : first
}

/** 设置终端标题（OSC 0），内容先去掉控制字符，避免工作区路径注入控制序列。 */
export function writeTerminalTitle(base: CliIo, title: string): void {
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
export function buildFinalSummary(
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
