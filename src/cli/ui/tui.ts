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

import type { EventEmitter } from 'node:events'
import type { CliIo } from '../io'
import type { TaskEvent } from '../../shared/contracts'
import { isRecord } from '../../shared/guards'
import { createPalette, detectColorSupport, type Palette } from './color'
import { renderDiffBlock } from './diff'
import { fit, stripAnsi, wrapPlain, displayWidth } from './text'

interface TuiOptions {
  workspace: string
  mode: string
  /** 测试可固定尺寸；生产环境跟随 `process.stdout.columns/rows`。 */
  columns?: number
  rows?: number
  /** 测试里关掉 resize 监听，避免碰到真实 stdout。 */
  attachResize?: boolean
  /** 可注入 resize 事件源，以便在不依赖真实 TTY 的测试中验证尺寸变化。 */
  resizeSource?: Pick<EventEmitter, 'on' | 'off'>
  /** 可注入动态尺寸读取；未提供时跟随 options 或 process.stdout。 */
  getSize?: () => { columns: number; rows: number }
}

export interface TuiIo extends CliIo {
  event(event: TaskEvent): void
  setStatus(text: string): void
  setMode(mode: string): void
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
  let assistantOpen = false
  // Scrollback writes deltas directly, so coalesce tiny token chunks into bounded 40ms writes.
  const assistantFlushIntervalMs = 40
  const maxAssistantBufferChars = 8_192
  let assistantBuffer = ''
  let assistantFlushTimer: ReturnType<typeof setTimeout> | undefined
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

  const write = (text: string, error = false): void => {
    if (closed || text.length === 0) return
    // 保留 SGR：本层自己上的颜色要能活着出去；其余控制序列一律剥掉。
    const safe = sanitizeTerminalText(text, { keepSgr: true })
    if (error) base.err(safe)
    else base.out(safe)
  }
  const flushAssistantBuffer = (): void => {
    if (assistantFlushTimer) {
      clearTimeout(assistantFlushTimer)
      assistantFlushTimer = undefined
    }
    if (assistantBuffer.length === 0) return
    const buffered = assistantBuffer
    assistantBuffer = ''
    write(buffered)
  }

  const queueAssistantDelta = (delta: string): void => {
    if (closed || delta.length === 0) return
    assistantBuffer += delta
    if (assistantBuffer.length >= maxAssistantBufferChars) {
      flushAssistantBuffer()
      return
    }
    if (!assistantFlushTimer) {
      assistantFlushTimer = setTimeout(flushAssistantBuffer, assistantFlushIntervalMs)
      assistantFlushTimer.unref?.()
    }
  }

  const line = (text: string, error = false): void => {
    flushAssistantBuffer()
    write(`\n${text}\n`, error)
  }
  const closeAssistant = (): void => {
    flushAssistantBuffer()
    if (!assistantOpen) return
    write('\n')
    assistantOpen = false
  }

  line(`mod-agent · ${options.workspace} · ${mode} · ${status}`)
  line('输入需求开始任务；/help 查看命令，Ctrl-C 中断，Ctrl-D 退出。')

  return {
    isTty: base.isTty,
    // 模型正文 / 工具输出是不可信内容：连颜色码一起剥，避免它改写终端配色。
    out: (text) => {
      flushAssistantBuffer()
      write(stripAnsi(text))
    },
    err: (text) => {
      flushAssistantBuffer()
      write(stripAnsi(text), true)
    },
    ask: (question) => base.ask(question),
    event(item) {
      if (item.type !== 'agent.message_delta') flushAssistantBuffer()
      const payload = isRecord(item.payload) ? item.payload : {}
      const stringValue = (key: string, fallback = ''): string =>
        typeof payload[key] === 'string' ? stripAnsi(payload[key]) : fallback
      const numberValue = (key: string): number | undefined =>
        typeof payload[key] === 'number' ? payload[key] : undefined

      switch (item.type) {
        case 'agent.message_delta': {
          const delta = stringValue('text')
          if (delta.length === 0) return
          if (!assistantOpen) {
            line('assistant')
            assistantOpen = true
          }
          queueAssistantDelta(delta)
          return
        }
        case 'tool.started': {
          closeAssistant()
          const callId = `${item.taskId}:${stringValue('callId', item.eventId)}`
          progressByCall.delete(callId)
          line(
            `${palette.accent('▶')} ${palette.accent(stringValue('tool', 'tool'))} · ${palette.dim('执行中')}`,
          )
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
          const duration = numberValue('durationMs')
          const failed = stringValue('status') !== 'succeeded'
          line(
            `${failed ? palette.error('✗') : palette.success('✓')} ${palette.accent(stringValue('tool', 'tool'))} · ${failed ? palette.error('失败') : '完成'}${duration === undefined ? '' : palette.dim(` · ${duration}ms`)}${stringValue('errorCode') ? palette.dim(` · ${stringValue('errorCode')}`) : ''}`,
            failed,
          )
          return
        }
        case 'approval.required':
          closeAssistant()
          line(
            `${palette.warn('⚠')} 需要确认：${palette.accent(stringValue('tool', 'tool'))} · ${stringValue('reason', '请检查操作后决定')}`,
            true,
          )
          return
        case 'approval.decided': {
          const allowed = stringValue('decision') === 'allowed'
          line(
            `${allowed ? palette.success('✓') : palette.error('✗')} 审批：${palette.accent(stringValue('tool', 'tool'))} · ${stringValue('decision', '已处理')}`,
          )
          return
        }
        case 'file.changed': {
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
        case 'validation.started':
          line(
            `${palette.dim('◷')} 开始验证：${Array.isArray(payload.checks) ? payload.checks.map((check) => stripAnsi(String(check))).join(', ') : '检查项'}`,
          )
          return
        case 'validation.completed': {
          const passed = stringValue('status') === 'passed'
          line(
            `${passed ? palette.success('✓') : palette.warn('⚠')} 验证：${stringValue('status', '已完成')}`,
            !passed,
          )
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
        case 'retry.api':
          line(
            `${palette.warn('↻')} API 重试：第 ${numberValue('attempt') ?? '?'}/${numberValue('maxRetries') ?? '?'} 次，等待 ${numberValue('retryDelayMs') ?? '?'}ms`,
            true,
          )
          return
        case 'task.warning':
          line(
            `${palette.warn('⚠')} ${stringValue('message', stringValue('reason', '任务警告'))}`,
            true,
          )
          return
        case 'task.failed':
          closeAssistant()
          line(
            `${palette.error('✗')} 任务失败：${stringValue('message', stringValue('code', '未知错误'))}`,
            true,
          )
          return
        case 'task.cancelled':
          closeAssistant()
          line(`■ 任务已取消：${stringValue('reason', '用户中断')}`)
          return
        case 'task.completed':
          closeAssistant()
          line(`${palette.success('✓')} 任务执行完成`)
          return
        default:
          return
      }
    },
    setStatus(next) {
      if (status === next) return
      status = next
      line(`状态：${status}`)
    },
    setMode(next) {
      if (mode === next) return
      mode = next
      line(`模式：${mode}`)
    },
    close() {
      if (closed) return
      flushAssistantBuffer()
      flushAllProgress()
      closeAssistant()
      if (assistantFlushTimer) clearTimeout(assistantFlushTimer)
      assistantFlushTimer = undefined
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
  /* eslint-disable no-control-regex */
  return text
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\u009d[\s\S]*?(?:\x07|\u009c)/g, '')
    .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, '')
    .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?\u009c/g, '')
    .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, (sequence) =>
      keepSgr && /^[\x1b\u009b]\[[0-9;]*m$/.test(sequence) ? sequence : '',
    )
    .replace(/\x1b[@-_]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
  /* eslint-enable no-control-regex */
}

export function createTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  // 非 TTY 直通：重定向到文件时不写控制符，也不进入备用屏幕。
  if (!base.isTty) {
    return {
      isTty: false,
      out: (text) => base.out(text),
      err: (text) => base.err(text),
      drain: () => base.drain?.() ?? Promise.resolve(),
      ask: (question) => base.ask(question),
      event: (event) => {
        if (base.event) base.event(event)
        else base.err(`[${event.type}]\\n`)
      },
      setStatus: () => {},
      setMode: () => {},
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

  const size = (): { columns: number; rows: number } => {
    const current = options.getSize?.()
    return {
      columns: Math.max(20, options.columns ?? current?.columns ?? process.stdout.columns ?? 80),
      rows: Math.max(10, options.rows ?? current?.rows ?? process.stdout.rows ?? 24),
    }
  }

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
        upsertMessage({
          kind: 'message',
          id,
          role: 'tool',
          status: 'running',
          tone: 'normal',
          text: `tool · ${tool} · running`,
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
        const error = typeof payload.errorCode === 'string' ? ` · ${payload.errorCode}` : ''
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
          ? `approval · pending · ${tool} · ${
              typeof payload.reason === 'string' ? payload.reason : 'decision required'
            }`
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
    const header = fit(` mod-agent  ${options.workspace} · ${mode} · ${status} `, columns)
    const divider = '─'.repeat(columns)
    // 只从尾部收集视口需要的行，渲染成本与可见行数成正比。
    const visible: Array<{ text: string; tone: LogLine['tone'] }> = []
    for (let index = entries.length - 1; index >= 0 && visible.length < bodyRows; index -= 1) {
      const entry = entries[index]
      if (!entry) continue
      const text =
        entry.kind === 'message' ? `[${entry.role} · ${entry.status}] ${entry.text}` : entry.text
      const lines = wrapPlain(text.length === 0 ? ' ' : text, columns)
      for (
        let lineIndex = lines.length - 1;
        lineIndex >= 0 && visible.length < bodyRows;
        lineIndex -= 1
      ) {
        visible.push({ text: lines[lineIndex] ?? '', tone: entry.tone })
      }
    }
    visible.reverse()
    const body: string[] = new Array<string>(Math.max(0, bodyRows - visible.length)).fill('')
    for (const line of visible) {
      const fitted = fit(line.text, columns)
      body.push(line.tone === 'warn' ? palette.warn(fitted) : fitted)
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
  render()

  const resizeSource = options.resizeSource ?? process.stdout
  if (options.attachResize !== false && (options.resizeSource || process.stdout.isTTY)) {
    onResize = () => {
      renderNow()
    }
    resizeSource.on('resize', onResize)
  }

  return {
    isTty: base.isTty,
    out: (text) => append(text, 'normal'),
    err: (text) => append(text, 'warn'),
    drain: () => base.drain?.() ?? Promise.resolve(),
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
      schedule()
    },
    setMode(next) {
      if (mode === next) return
      mode = next
      schedule()
    },
    close(): void {
      if (closed) return
      closed = true
      if (timer) clearTimeout(timer)
      timer = undefined
      if (onResize) resizeSource.off('resize', onResize)
      base.out(`${SHOW_CURSOR}${ALT_SCREEN_OFF}`)
      base.close()
    },
  }
}
