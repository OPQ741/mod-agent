/**
 * 全屏 TUI（无第三方依赖）。
 *
 * 不用 Ink：仓库不擅自新增依赖，而这里只需要备用屏幕、分区重绘和行式输入，
 * Node 自带的 ANSI 控制符就够了。输入仍交给 readline（同一套 `CliIo.ask`），
 * 审批、斜杠命令、Ctrl-D 语义与行式 REPL 保持一致。
 *
 * 屏幕布局：
 *
 *   mod-agent  <workspace> · <mode> · <status>
 *   ─────────────────────────────────────────
 *   ...最近的事件 / 正文 / 错误...
 *   ─────────────────────────────────────────
 *   > <正在输入>
 *
 * 约束：
 * - 正在读输入时不重绘，避免冲掉用户正在敲的字；
 * - 输出按 40ms 合并一帧，流式正文不会每个 token 重画一次；
 * - 退出时一定恢复光标与主屏幕（异常路径由 `close()` 兜底）。
 */

import type { CliIo } from '../io'
import type { BudgetUsage, TaskEvent } from '../../shared/contracts'
import type { LoopOutcome } from '../../runtime/loop/index'
import type { PendingApproval } from '../../runtime/driver'
import { EXIT_BLOCKED } from '../../runtime/driver'
import { isRecord } from '../../shared/guards'
import { createPalette, detectColorSupport, type Palette } from './color'
import { renderDiffBlock } from './diff'
import { createMarkdownStream, renderMarkdown, type MarkdownStream } from './markdown'
import {
  formatApprovalReason,
  formatTokenCount,
  formatToolFailure,
  formatUsageTokens,
  validationStatusLabel,
} from './render'
import { fit, fitAnsi, stripAnsi, wrapAnsi, wrapPlain, displayWidth } from './text'

interface TuiOptions {
  workspace: string
  mode: string
  /** 测试可固定尺寸；生产环境跟随 `process.stdout.columns/rows`。 */
  columns?: number
  rows?: number
  /** 测试里关掉 resize 监听，避免碰到真实 stdout。 */
  attachResize?: boolean
  /** 运行中动画；默认只有真实 TTY 开启，避免污染测试与重定向输出。 */
  animate?: boolean
  /** 动画延迟出现，避免极短任务闪一下。 */
  spinnerDelayMs?: number
  /** 长时间等待时多久追加一条进度日志；默认 10s，测试可调小。 */
  spinnerHeartbeatMs?: number
}

export interface TuiFinalInfo {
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
  /** `fullscreen` 自带标题栏，REPL 不再往正文里塞启动横幅。 */
  readonly screen?: 'scrollback' | 'fullscreen'
  /** 任务收尾摘要：TUI 自己排版与着色，避免和事件流重复打印错误原因。 */
  final?(info: TuiFinalInfo): void
}

interface LogLine {
  kind: 'log'
  text: string
  tone: 'normal' | 'warn'
}

interface TuiMessage {
  kind: 'message'
  id: string
  role: 'assistant' | 'tool' | 'system'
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

/** 终端窗口 / 标签页标题：短小不截断，用彩色 emoji 当品牌图标；异常时追加状态。 */
function terminalTitle(mode: string, status: string): string {
  const statusSuffix = status === '就绪' ? '' : ` · ${status}`
  return `✳️ mod-agent · ${mode}${statusSuffix}`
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
  /** 是否已经有过第一帧输出：之前的 setStatus 只更新状态，不单独打印一行。 */
  let announced = false
  /** splash 之后才有值；用于状态 / 模式变化时同步刷新终端标题。 */
  let titleReady = false
  let assistantOpen = false
  let assistantStream: MarkdownStream | undefined
  let partialVisible = false
  let sawFileChange = false
  let sawValidation = false
  /** 颜色只在真实终端开启；测试与重定向输出拿到的是恒等函数。 */
  const palette: Palette = createPalette(detectColorSupport(base))
  /** diff 块的裁剪宽度；与备用屏的 `size()` 同源，但不需要 rows。 */
  const terminalColumns = (): number =>
    Math.max(20, options.columns ?? process.stdout.columns ?? 80)
  type ProgressState = {
    stream: 'stdout' | 'stderr'
    buffer: string
    shownLines: number
    omittedLines: number
  }
  const progressByCall = new Map<string, ProgressState>()
  const maxProgressCalls = 128
  const maxProgressLinesPerCall = 5
  const maxProgressLineChars = 240
  const maxProgressBufferChars = 4_096

  const emitProgressLine = (state: ProgressState, value: string): void => {
    if (value.length === 0) return
    if (state.shownLines >= maxProgressLinesPerCall) {
      state.omittedLines += 1
      return
    }
    const truncated =
      value.length > maxProgressLineChars ? value.slice(0, maxProgressLineChars - 1) + '…' : value
    line(`  ${state.stream} │ ${truncated}`, state.stream === 'stderr')
    state.shownLines += 1
  }

  const flushProgress = (callId: string): void => {
    const state = progressByCall.get(callId)
    if (!state) return
    if (state.buffer.length > 0) emitProgressLine(state, state.buffer)
    if (state.omittedLines > 0) {
      line(`  … ${state.omittedLines} additional output lines omitted`, state.stream === 'stderr')
    }
    progressByCall.delete(callId)
  }

  const consumeProgress = (callId: string, stream: 'stdout' | 'stderr', chunk: string): void => {
    let state = progressByCall.get(callId)
    if (!state) {
      if (progressByCall.size >= maxProgressCalls) {
        const oldest = progressByCall.keys().next().value
        if (oldest !== undefined) flushProgress(oldest)
      }
      state = { stream, buffer: '', shownLines: 0, omittedLines: 0 }
      progressByCall.set(callId, state)
    } else if (state.stream !== stream) {
      if (state.buffer.length > 0) emitProgressLine(state, state.buffer)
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
    for (const part of parts) emitProgressLine(state, part)
  }

  const flushAllProgress = (): void => {
    for (const callId of [...progressByCall.keys()]) flushProgress(callId)
  }

  // 运行中的临时状态行：只在真实 TTY / 显式开启时绘制，用回车覆盖同一行。
  const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  const animate = options.animate ?? (base.isTty && process.stdout.isTTY === true)
  const spinnerDelayMs = options.spinnerDelayMs ?? 180
  const spinnerHeartbeatMs = options.spinnerHeartbeatMs ?? 10_000
  let spinnerTimer: NodeJS.Timeout | undefined
  let spinnerDelayTimer: NodeJS.Timeout | undefined
  let spinnerHeartbeatTimer: NodeJS.Timeout | undefined
  let retryLabelTimer: NodeJS.Timeout | undefined
  let spinnerActive = false
  let spinnerVisible = false
  let spinnerFrameIndex = 0
  let spinnerLabel = '等待模型响应'
  let spinnerStartedAt = 0
  const activeTools = new Map<string, string>()
  const toolDetailByCall = new Map<string, string>()

  const eraseSpinner = (): void => {
    if (!spinnerVisible) return
    spinnerVisible = false
    base.out('\r\x1b[2K')
  }
  const drawSpinner = (): void => {
    if (!spinnerActive || closed || !animate) return
    const elapsed = (Date.now() - spinnerStartedAt) / 1000
    const frame = spinnerFrames[spinnerFrameIndex % spinnerFrames.length] ?? '⠋'
    const label = `${spinnerLabel}… ${formatElapsed(elapsed)}`
    base.out(`\r\x1b[2K${palette.accent(frame)} ${palette.dim(label)}`)
    spinnerVisible = true
  }
  const clearHeartbeat = (): void => {
    if (spinnerHeartbeatTimer) clearInterval(spinnerHeartbeatTimer)
    spinnerHeartbeatTimer = undefined
  }
  const scheduleHeartbeat = (): void => {
    clearHeartbeat()
    if (!animate || closed || spinnerHeartbeatMs <= 0) return
    spinnerHeartbeatTimer = setInterval(() => {
      if (!spinnerActive || closed) return
      const elapsed = (Date.now() - spinnerStartedAt) / 1000
      // 长等待不能只刷新同一行：定时把当前阶段写进滚动历史，终端里能看出时间在走。
      line(
        `${palette.accent('⋯')} ${palette.dim(`${spinnerLabel} · 已等待 ${formatElapsed(elapsed)}`)}`,
      )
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
    eraseSpinner()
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
  const updateSpinner = (label: string): void => {
    if (spinnerLabel === label) return
    spinnerLabel = label
    spinnerStartedAt = Date.now()
    scheduleHeartbeat()
    if (spinnerActive && spinnerVisible) drawSpinner()
  }
  const currentToolSpinnerLabel = (fallback: string): string => {
    if (activeTools.size === 0) return fallback
    if (activeTools.size === 1) return `执行 ${activeTools.values().next().value}`
    return `执行 ${activeTools.size} 个工具`
  }

  /** 清掉正在原位刷新的模型半行（尚未收到换行符）。 */
  const clearPartial = (): void => {
    if (!partialVisible) return
    partialVisible = false
    if (!closed) base.out('\r\x1b[2K')
  }
  const write = (text: string, error = false): void => {
    if (closed || text.length === 0) return
    clearPartial()
    eraseSpinner()
    announced = true
    // 保留 SGR：本层自己上的颜色要能活着出去；其余控制序列一律剥掉。
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    if (error) base.err(safe)
    else base.out(safe)
  }
  const line = (text: string, error = false): void => {
    write(`\n${text}\n`, error)
  }
  /**
   * 原位刷新模型半行：用回车覆盖同一行，让正文在换行到达前就能逐段出现，
   * 而不是一直停在 spinner。内容先过控制序列清洗，只保留本层上的 SGR。
   */
  const writePartial = (text: string): void => {
    if (closed || text.length === 0) return
    eraseSpinner()
    announced = true
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    base.out(`\r\x1b[2K${safe}`)
    partialVisible = true
  }
  const closeAssistant = (): void => {
    clearPartial()
    if (assistantStream) {
      const rest = assistantStream.flush()
      assistantStream = undefined
      if (rest.length > 0) {
        if (!assistantOpen) {
          line(palette.accent('assistant'))
          assistantOpen = true
        }
        write(rest.join('\n') + '\n')
      }
    }
    assistantOpen = false
  }

  // 启动横幅由 REPL 统一打印（那里才是唯一知道模型名的地方）。
  return {
    isTty: base.isTty,
    getStatus: () => status,
    screen: 'scrollback',
    splash(info) {
      const ready = info.status === '就绪'
      writeTerminalTitle(base, terminalTitle(mode, status))
      titleReady = true
      const sep = palette.dim(' · ')
      // `write` 保留本层 SGR：splash 是唯一允许带颜色的输出入口，模型正文仍走 stripAnsi 的 out。
      write(
        `🤖 ${palette.brand('mod-agent')} ${palette.dim(`v${info.version}`)}${sep}${palette.accent(info.model)}${sep}${palette.warn(info.mode)}\n`,
      )
      const statusText = ready ? palette.success('✓ 就绪') : palette.warn(`⚠ ${info.status}`)
      write(
        `📁 ${palette.path(info.workspace)}${sep}${statusText}${sep}${palette.dim('输入任务开始，/help 查看命令')}\n`,
      )
    },
    // 模型正文 / 工具输出是不可信内容：连颜色码一起剥，避免它改写终端配色。
    out: (text) => write(stripAnsi(text)),
    err: (text) => write(stripAnsi(text), true),
    rich: (text) => write(text),
    richErr: (text) => write(text, true),
    ask: async (question) => {
      const wasSpinning = spinnerActive
      if (wasSpinning) stopSpinner()
      try {
        return await base.ask(question)
      } finally {
        if (wasSpinning && status === '运行中') startSpinner()
      }
    },
    event(item) {
      const payload = isRecord(item.payload) ? item.payload : {}
      const stringValue = (key: string, fallback = ''): string =>
        typeof payload[key] === 'string' ? stripAnsi(payload[key]) : fallback
      const numberValue = (key: string): number | undefined =>
        typeof payload[key] === 'number' ? payload[key] : undefined

      switch (item.type) {
        case 'model.requested': {
          activeTools.clear()
          const turn = numberValue('turn') ?? 0
          const model = stringValue('model', '模型')
          const contextCount = numberValue('messages')
          const toolCount = numberValue('tools')
          const meta = [
            turn > 0 ? `第 ${turn} 轮` : undefined,
            contextCount !== undefined ? `${contextCount} 条上下文` : undefined,
            toolCount !== undefined ? `${toolCount} 个工具` : undefined,
            payload.streaming === true ? '流式' : undefined,
          ].filter((part): part is string => part !== undefined)
          line(
            `${palette.dim('◷')} ${palette.dim('请求')} ${palette.accent(model)}${meta.length > 0 ? palette.dim(` · ${meta.join(' · ')}`) : ''}`,
          )
          startSpinner('等待模型响应')
          return
        }
        case 'model.responded': {
          closeAssistant()
          stopSpinner()
          const durationMs = numberValue('durationMs') ?? 0
          const inputTokens = numberValue('inputTokens') ?? 0
          const outputTokens = numberValue('outputTokens') ?? 0
          const toolCalls = numberValue('toolCalls') ?? 0
          const detail = [
            `${(durationMs / 1000).toFixed(1)}s`,
            `输入 ${formatTokenCount(inputTokens)} / 输出 ${formatTokenCount(outputTokens)}`,
            toolCalls > 0 ? `${toolCalls} 个工具调用` : undefined,
          ]
            .filter((part): part is string => part !== undefined)
            .join(' · ')
          line(`${palette.success('✓')} 模型响应 ${palette.dim(`· ${detail}`)}`)
          startSpinner(toolCalls > 0 ? '执行工具' : '整理结果')
          return
        }
        case 'agent.message_delta': {
          const delta = stringValue('text')
          if (delta.length === 0) return
          if (!assistantStream) assistantStream = createMarkdownStream(palette)
          const rendered = assistantStream.push(delta)
          if (rendered.length > 0) {
            clearPartial()
            stopSpinner()
            if (!assistantOpen) {
              line(palette.accent('assistant'))
              assistantOpen = true
            }
            write(rendered.join('\n') + '\n')
          }
          const partial = assistantStream.partial()
          if (partial.length > 0) {
            stopSpinner()
            if (!assistantOpen) {
              line(palette.accent('assistant'))
              assistantOpen = true
            }
            writePartial(partial)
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
          activeTools.set(callId, tool)
          if (detail.length > 0) toolDetailByCall.set(callId, detail)
          line(
            `${palette.accent('▶')} ${palette.accent(tool)}${detail.length > 0 ? palette.dim(` ${detail}`) : ''} · ${palette.dim('执行中')}`,
          )
          startSpinner(currentToolSpinnerLabel(`执行 ${tool}`))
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
          flushProgress(callId)
          activeTools.delete(callId)
          const detail = toolDetailByCall.get(callId) ?? ''
          toolDetailByCall.delete(callId)
          const duration = numberValue('durationMs')
          const failed = stringValue('status') !== 'succeeded'
          const tool = stringValue('tool', 'tool')
          const errorCode = stringValue('errorCode')
          line(
            `${failed ? palette.error('✗') : palette.success('✓')} ${palette.accent(tool)}${detail.length > 0 ? palette.dim(` ${detail}`) : ''} · ${failed ? palette.error('失败') : palette.success('完成')}${duration === undefined ? '' : palette.dim(` · ${duration}ms`)}`,
            failed,
          )
          if (failed) {
            const reason = formatToolFailure(
              errorCode || undefined,
              stringValue('errorMessage') || undefined,
            )
            line(
              `  ${palette.error('↳')} ${reason}${errorCode ? palette.dim(` · ${errorCode}`) : ''}`,
              true,
            )
          }
          startSpinner(currentToolSpinnerLabel('等待模型响应'))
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
            `${allowed ? palette.success('✓') : palette.error('✗')} 审批：${palette.accent(stringValue('tool', 'tool'))} · ${label}`,
          )
          startSpinner('继续执行')
          return
        }
        case 'file.changed': {
          sawFileChange = true
          const path = stringValue('path', '文件已修改')
          const additions = numberValue('additions')
          const deletions = numberValue('deletions')
          const stat =
            additions === undefined
              ? ''
              : ` · ${palette.diffAdd(`+${additions}`)}/${palette.diffRemove(`-${deletions ?? 0}`)}`
          line(`✎ ${palette.path(path)}${stat}`)
          // diff 是这次改动唯一可审阅的证据；没有就只报路径，不假装有内容。
          const diff = stringValue('diff')
          if (diff.length > 0) {
            const block = renderDiffBlock(diff, { columns: terminalColumns(), palette })
            // 一次写完：逐行调用 line() 会在每行之间插空行，40 行 diff 立刻变成 80 行。
            if (block.length > 0) line(block.map((row) => `  ${row}`).join('\n'))
          }
          return
        }
        case 'validation.started': {
          updateSpinner('运行验证')
          const ids = Array.isArray(payload.checks)
            ? payload.checks.map((check) => stripAnsi(String(check)))
            : []
          line(
            `${palette.dim('◷')} ${palette.dim('验证')} ${ids.length > 0 ? ids.join(palette.dim(' · ')) : palette.dim('检查项')}`,
          )
          return
        }
        case 'validation.completed': {
          sawValidation = true
          const status = stringValue('status', 'not_run')
          const checks = numberValue('checks') ?? 0
          const passed = numberValue('passed') ?? 0
          const failed = numberValue('failed') ?? 0
          const blocked = numberValue('blocked') ?? 0
          const blockedIds = Array.isArray(payload.blockedChecks)
            ? payload.blockedChecks.map((id) => stripAnsi(String(id)))
            : []
          const icon =
            status === 'passed'
              ? palette.success('✓')
              : status === 'failed'
                ? palette.error('✗')
                : status === 'partial'
                  ? palette.warn('⚠')
                  : palette.dim('◷')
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
            `${palette.accent('▤')} ${verb}：${truncate(summary || `${numberValue('steps') ?? steps.length} 个步骤`)}${meta ? palette.dim(` · ${meta}`) : ''}`,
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
                ? palette.success('✓')
                : rawStep.status === 'blocked'
                  ? palette.error('!')
                  : rawStep.status === 'in_progress'
                    ? palette.accent('▸')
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
          if (plan?.requiresApproval === true) line(`  ${palette.warn('⚠')} 该计划需要审批`)
          return
        }
        case 'retry.api': {
          const attempt = numberValue('attempt') ?? '?'
          const maxRetries = numberValue('maxRetries') ?? '?'
          const retryDelayMs = numberValue('retryDelayMs')
          const retryLabel = `请求失败，等待重试（${attempt}/${maxRetries}）`
          line(
            `${palette.warn('↻')} API 重试：第 ${attempt}/${maxRetries} 次，等待 ${retryDelayMs ?? '?'}ms`,
            true,
          )
          startSpinner(retryLabel)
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
          line(
            `${palette.warn('⚠')} ${stringValue('message', stringValue('reason', '任务警告'))}`,
            true,
          )
          return
        case 'task.failed':
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          line(
            `${palette.error('✗ 任务失败')} ${palette.error(stringValue('message', stringValue('code', '未知错误')))}`,
            true,
          )
          return
        case 'task.cancelled':
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          line(palette.warn(`■ 任务已取消：${stringValue('reason', '用户中断')}`))
          return
        case 'task.completed':
          stopSpinner()
          closeAssistant()
          activeTools.clear()
          toolDetailByCall.clear()
          line(palette.success('✓ 任务执行完成'))
          return
        default:
          return
      }
    },
    setStatus(next) {
      if (status === next) return
      status = next
      if (titleReady) {
        writeTerminalTitle(base, terminalTitle(mode, status))
      }
      if (announced) {
        const tone =
          next === '运行中'
            ? palette.accent(next)
            : next === '就绪'
              ? palette.success(next)
              : palette.warn(next)
        line(`${palette.dim('状态：')}${tone}`)
      }
      if (next === '运行中') {
        sawFileChange = false
        sawValidation = false
        startSpinner('等待模型响应')
      } else {
        stopSpinner()
      }
    },
    setMode(next) {
      if (mode === next) return
      mode = next
      if (titleReady) {
        writeTerminalTitle(base, terminalTitle(mode, status))
      }
      // 模式切换的确认由 REPL 打印一次（「模式已切换为 …」），这里不再重复一行。
    },
    final(info) {
      stopSpinner()
      if (info.outcome?.changedFiles.length && !sawFileChange) {
        line(
          `${palette.accent('✎')} 改动 ${palette.accent(String(info.outcome.changedFiles.length))} 个文件：`,
        )
        for (const file of info.outcome.changedFiles) {
          line(`  ${palette.path(file)}`)
        }
      }
      if (info.outcome?.validation && !sawValidation) {
        const validation = info.outcome.validation
        const icon =
          validation.status === 'passed'
            ? palette.success('✓')
            : validation.status === 'failed'
              ? palette.error('✗')
              : validation.status === 'partial'
                ? palette.warn('⚠')
                : palette.dim('◷')
        line(
          `${icon} 验证${validationStatusLabel(validation.status)}${palette.dim(` · ${validation.checks.length} 项`)}`,
          validation.status !== 'passed',
        )
        for (const check of validation.checks) {
          const ok = check.status === 'passed' || check.status === 'skipped'
          line(
            `  ${ok ? palette.success('✓') : palette.error('✗')} ${check.id}: ${check.status}${check.exitCode !== undefined ? palette.dim(` (exit ${check.exitCode})`) : ''}`,
          )
        }
      }
      if (info.pendingApproval) {
        line(
          `${palette.warn('⏸')} 停在审批：${palette.accent(info.pendingApproval.tool)} ${palette.dim(`（${info.pendingApproval.approvalId}）`)}`,
          true,
        )
      }
      if (info.exitCode === EXIT_BLOCKED) {
        line(palette.warn('⚠ 任务被中断或卡在审批上；改完配置可用 /resume 继续。'), true)
      }
      if (info.usage) {
        const sep = palette.dim(' · ')
        const duration =
          info.durationMs >= 1000
            ? `${(info.durationMs / 1000).toFixed(1)}s`
            : `${info.durationMs}ms`
        const outcome =
          info.exitCode === 0
            ? palette.success('✓')
            : info.exitCode === EXIT_BLOCKED
              ? palette.warn(`⚠ 退出 ${info.exitCode}`)
              : palette.error(`✗ 退出 ${info.exitCode}`)
        line(
          `${palette.dim('✦')} ${palette.dim('轮次')} ${palette.accent(String(info.usage.rounds))}${sep}${palette.dim('工具调用')} ${palette.accent(String(info.usage.toolCalls))}${sep}${palette.dim('tokens')} ${palette.accent(formatUsageTokens(info.usage.inputTokens, info.usage.outputTokens))}${sep}${palette.dim(`$${info.usage.costUsd.toFixed(4)}`)}${sep}${palette.dim(duration)}${sep}${outcome}`,
        )
      } else if (info.exitCode !== 0) {
        line(palette.error(`✗ 退出码 ${info.exitCode}`), true)
      }
    },
    close() {
      if (closed) return
      stopSpinner()
      flushAllProgress()
      closeAssistant()
      closed = true
      base.close()
    },
  }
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
  let closed = false
  let timer: NodeJS.Timeout | undefined
  // 整帧重绘时颜色要在 `fit()` 之后套，否则会被宽度计算剥掉。
  const palette: Palette = createPalette(detectColorSupport(base))
  const entries: TuiEntry[] = []
  const messages = new Map<string, TuiMessage>()
  let entryOffset = 0
  // 模型流式 delta 通常按 token/小片段到达；把同一行的连续片段合并，
  // 避免每个 delta 都变成一条 LogLine，造成视觉碎片和 O(delta × log) 重排。
  let lineOpen = false
  let onResize: (() => void) | undefined
  const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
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

  const clearHeartbeat = (): void => {
    if (spinnerHeartbeatTimer) clearInterval(spinnerHeartbeatTimer)
    spinnerHeartbeatTimer = undefined
  }
  const scheduleHeartbeat = (): void => {
    clearHeartbeat()
    if (!animate || closed || spinnerHeartbeatMs <= 0) return
    spinnerHeartbeatTimer = setInterval(() => {
      if (!spinnerActive || closed) return
      const elapsed = (Date.now() - spinnerStartedAt) / 1000
      append(`⋯ ${spinnerLabel} · 已等待 ${formatElapsed(elapsed)}\n`, 'normal')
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

  const append = (text: string, tone: LogLine['tone']): void => {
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
        entries.push({ kind: 'log', text: bounded, tone })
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
      case 'tool.started':
        startSpinner(`执行 ${typeof payload.tool === 'string' ? payload.tool : 'tool'}`)
        break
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
        text: (current?.text ?? `assistant · turn ${turn}\n`) + delta,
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
        const detail = typeof payload.detail === 'string' ? ` · ${payload.detail}` : ''
        upsertMessage({
          kind: 'message',
          id,
          role: 'tool',
          status: 'running',
          tone: 'normal',
          text: `tool · ${tool} · running${detail}`,
        })
      } else if (item.type === 'tool.progress') {
        const stream = payload.stream === 'stderr' ? 'stderr' : 'stdout'
        const chunk = typeof payload.text === 'string' ? payload.text : ''
        upsertMessage({
          kind: 'message',
          id,
          role: 'tool',
          status: 'running',
          tone: stream === 'stderr' ? 'warn' : 'normal',
          text: (current?.text ?? `tool · ${tool} · running\n`) + chunk,
        })
      } else {
        const status = payload.status === 'succeeded' ? 'completed' : 'failed'
        const duration = typeof payload.durationMs === 'number' ? ` · ${payload.durationMs}ms` : ''
        const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : undefined
        const errorMessage =
          typeof payload.errorMessage === 'string' ? payload.errorMessage : undefined
        const error = errorCode
          ? `\n${formatToolFailure(errorCode, errorMessage)}${errorCode ? ` · ${errorCode}` : ''}`
          : ''
        upsertMessage({
          kind: 'message',
          id,
          role: 'tool',
          status,
          tone: status === 'failed' ? 'warn' : 'normal',
          text: (current?.text ?? `tool · ${tool}`) + `\n${status}${duration}${error}`,
        })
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
      upsertMessage({
        kind: 'message',
        id,
        role: 'system',
        status: required ? 'pending' : 'resolved',
        tone: required || decision === 'denied' ? 'warn' : 'normal',
        text: required
          ? `approval · pending · ${tool} · ${formatApprovalReason(
              typeof payload.reason === 'string' ? payload.reason : undefined,
            )}`
          : `approval · ${decision || 'resolved'} · ${tool}`,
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

    const summaries: Record<string, string> = {
      'task.status_changed': 'task status',
      'task.plan_ready': 'plan ready',
      'task.plan_updated': 'plan updated',
      'model.requested': 'model request',
      'model.responded': 'model response',
      'file.changed': 'file changed',
      'validation.started': 'validation started',
      'validation.completed': 'validation completed',
      'checkpoint.created': 'checkpoint created',
      'task.warning': 'warning',
      'task.completed': 'task completed',
      'task.failed': 'task failed',
      'task.cancelled': 'task cancelled',
      'retry.api': 'API retry',
    }
    const detail = Object.entries(payload)
      .filter(
        (entry): entry is [string, string | number] =>
          [
            'status',
            'path',
            'tool',
            'command',
            'attempt',
            'reason',
            'exitCode',
            'summary',
          ].includes(entry[0]) &&
          (typeof entry[1] === 'string' || typeof entry[1] === 'number'),
      )
      .map(([key, value]) => `${key}=${value}`)
      .join(' · ')

    upsertMessage({
      kind: 'message',
      id: `event:${item.eventId}`,
      role: 'system',
      status:
        item.type === 'task.failed' || item.type === 'task.cancelled' ? 'failed' : 'completed',
      tone: item.type === 'task.failed' || item.type === 'task.warning' ? 'warn' : 'normal',
      text: `${summaries[item.type] ?? item.type}${detail ? ` · ${detail}` : ''}`,
    })
  }

  const render = (force = false): void => {
    if (closed || (reading && !force)) return
    const { columns, rows } = size()
    const bodyRows = rows - 4
    const spinnerFrame = spinnerFrames[spinnerFrameIndex % spinnerFrames.length] ?? '⠋'
    const headerStatus = spinnerActive
      ? `${spinnerFrame} ${status} · ${spinnerLabel} · ${formatElapsed((Date.now() - spinnerStartedAt) / 1000)}`
      : status
    const header = fit(` mod-agent  ${options.workspace} · ${mode} · ${headerStatus} `, columns)
    const divider = '─'.repeat(columns)
    // 只从尾部收集视口需要的行，渲染成本与可见行数成正比。
    const visible: Array<{ text: string; tone: LogLine['tone']; rich: boolean }> = []
    for (let index = entries.length - 1; index >= 0 && visible.length < bodyRows; index -= 1) {
      const entry = entries[index]
      if (!entry) continue
      const prefix = entry.kind === 'message' ? `[${entry.role} · ${entry.status}] ` : ''
      const lines: Array<{ text: string; rich: boolean }> = []
      if (entry.kind === 'message' && entry.role === 'assistant') {
        // 助手正文是 Markdown：按行渲染后保留 SGR，再做 ANSI-aware 折行。
        renderMarkdown(entry.text, palette).forEach((line, lineIndex) => {
          const text = lineIndex === 0 ? `${prefix}${line}` : line
          for (const wrapped of wrapAnsi(text, columns)) lines.push({ text: wrapped, rich: true })
        })
      } else {
        const text = entry.kind === 'message' ? `${prefix}${entry.text}` : entry.text
        for (const wrapped of wrapPlain(text.length === 0 ? ' ' : text, columns)) {
          lines.push({ text: wrapped, rich: false })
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
    const body: string[] = new Array<string>(Math.max(0, bodyRows - visible.length)).fill('')
    for (const line of visible) {
      if (line.rich) {
        body.push(fitAnsi(line.text, columns))
      } else {
        const fitted = fit(line.text, columns)
        body.push(line.tone === 'warn' ? palette.warn(fitted) : fitted)
      }
    }
    // footer 不补齐整行，光标要停在提示符末尾；行尾残留由 `\x1b[J` 擦除。
    const fittedFooter = fit(footerPrompt, columns).trimEnd()
    const footer =
      footerPrompt.endsWith(' ') && displayWidth(fittedFooter) < columns
        ? `${fittedFooter} `
        : fittedFooter
    const screen = [palette.badge(header), divider, ...body, divider, footer].join('\r\n')
    write(`\x1b[H${screen}\x1b[J`)
  }

  write(`${ALT_SCREEN_ON}${HIDE_CURSOR}${CLEAR}`)
  writeTerminalTitle(base, terminalTitle(mode, status))
  render()

  if (options.attachResize !== false && process.stdout.isTTY) {
    onResize = () => {
      renderNow()
    }
    process.stdout.on('resize', onResize)
  }

  return {
    isTty: base.isTty,
    out: (text) => append(text, 'normal'),
    err: (text) => append(text, 'warn'),
    rich: (text) => append(text, 'normal'),
    richErr: (text) => append(text, 'warn'),
    event,
    async ask(question: string): Promise<string | null> {
      const prompt = question.replace(/\s+/g, ' ').trim() || '>'
      footerPrompt = prompt.endsWith(' ') ? prompt : `${prompt} `
      reading = true
      renderNow(true)
      const answer = await base.ask('')
      reading = false
      if (answer !== null) append(`${footerPrompt}${answer}`, 'normal')
      footerPrompt = '> '
      renderNow()
      return answer
    },
    setStatus(text) {
      if (status === text) return
      status = text
      writeTerminalTitle(base, terminalTitle(mode, status))
      if (status === '运行中') startSpinner('等待模型响应')
      else stopSpinner()
      schedule()
    },
    setMode(next) {
      if (mode === next) return
      mode = next
      writeTerminalTitle(base, terminalTitle(mode, status))
      schedule()
    },
    getStatus: () => status,
    screen: 'fullscreen',
    final(info) {
      stopSpinner()
      if (info.pendingApproval) {
        append(
          `停在审批：${info.pendingApproval.tool}（${info.pendingApproval.approvalId}）\n`,
          'warn',
        )
      }
      if (info.exitCode === EXIT_BLOCKED) {
        append('任务被中断或卡在审批上；改完配置可用 /resume 继续。\n', 'warn')
      }
      if (info.usage) {
        const duration =
          info.durationMs >= 1000
            ? `${(info.durationMs / 1000).toFixed(1)}s`
            : `${info.durationMs}ms`
        append(
          `✦ 轮次 ${info.usage.rounds} · 工具调用 ${info.usage.toolCalls} · tokens ${formatUsageTokens(info.usage.inputTokens, info.usage.outputTokens)} · $${info.usage.costUsd.toFixed(4)} · ${duration} · ${info.exitCode === 0 ? '完成' : `退出 ${info.exitCode}`}\n`,
          info.exitCode === 0 ? 'normal' : 'warn',
        )
      }
      schedule()
    },
    close(): void {
      if (closed) return
      closed = true
      stopSpinner()
      if (timer) clearTimeout(timer)
      timer = undefined
      if (onResize) process.stdout.off('resize', onResize)
      base.out(`${SHOW_CURSOR}${ALT_SCREEN_OFF}`)
      base.close()
    },
  }
}
