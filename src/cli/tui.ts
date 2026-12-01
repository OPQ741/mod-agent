/**
 * 全屏 TUI（无第三方依赖）。
 *
 * 为什么不用 Ink：仓库的依赖策略是"不擅自升级 / 新增依赖"，而交互层真正
 * 需要的只是**替代屏幕 + 分区重绘 + 行式输入** —— Node 自带的 ANSI 控制符
 * 足够。这里刻意把输入仍交给 readline（同一套 `CliIo.ask`），所以审批、斜杠
 * 命令、Ctrl-D 语义与行式 REPL 完全一致，不会长成两套交互逻辑。
 *
 * 屏幕布局：
 *
 *   mod-agent  <workspace> · <mode> · <status>
 *   ─────────────────────────────────────────
 *   ...最近的事件 / 正文 / 错误...
 *   ─────────────────────────────────────────
 *   > <正在输入>
 *
 * 关键约束：
 * - 正在读输入时**不重绘**，否则会把用户正在敲的字冲掉；
 * - 输出按 40ms 合并一帧，流式正文不会每个 token 重画一次；
 * - 退出时一定恢复光标与主屏幕（异常路径由 `close()` 兜底）。
 */

import type { CliIo } from "./io.js"
import type { TaskEvent } from "../shared/contracts.js"

export interface TuiOptions {
  workspace: string
  mode: string
  /** 测试可固定尺寸；生产环境跟随 `process.stdout.columns/rows`。 */
  columns?: number
  rows?: number
  /** 测试里关掉 resize 监听，避免碰到真实 stdout。 */
  attachResize?: boolean
}

export interface TuiIo extends CliIo {
  event(event: TaskEvent): void
  setStatus(text: string): void
  setMode(mode: string): void
}

interface LogLine {
  kind: "log"
  text: string
  tone: "normal" | "warn"
}

interface TuiMessage {
  kind: "message"
  id: string
  role: "assistant" | "tool" | "system"
  status: "streaming" | "running" | "completed" | "failed" | "pending" | "resolved"
  text: string
  tone: "normal" | "warn"
}

type TuiEntry = LogLine | TuiMessage
const MAX_TUI_ENTRIES = 1_000

const ALT_SCREEN_ON = "\x1b[?1049h"
const ALT_SCREEN_OFF = "\x1b[?1049l"
const HIDE_CURSOR = "\x1b[?25l"
const SHOW_CURSOR = "\x1b[?25h"

/** 强制退出前兜底：只对真实终端输出，避免污染 headless 的 stdout。 */
export function restoreTerminal(): void {
  if (!process.stdout.isTTY) return
  process.stdout.write(`${SHOW_CURSOR}${ALT_SCREEN_OFF}`)
}
const CLEAR = "\x1b[2J\x1b[H"
const RESET = "\x1b[0m"
const REVERSE = "\x1b[7m"
const WARN = "\x1b[33m"
const MAX_LOG_LINE_CHARS = 16_000
const LINE_TRUNCATION_MARKER = " …[line truncated]"

/**
 * Scrollback-first renderer: keep the terminal's native history instead of owning
 * the alternate screen. This is the default interactive experience; it behaves
 * more like a coding conversation and works naturally with terminal scrollback,
 * copy/paste, and screen readers. The full-screen renderer remains opt-in.
 */
export function createScrollbackTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  let closed = false
  let status = "就绪"
  let mode = options.mode
  let assistantOpen = false
  type ProgressState = {
    stream: "stdout" | "stderr"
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
      value.length > maxProgressLineChars ? value.slice(0, maxProgressLineChars - 1) + "…" : value
    line(`  ${state.stream} │ ${truncated}`, state.stream === "stderr")
    state.shownLines += 1
  }

  const flushProgress = (callId: string): void => {
    const state = progressByCall.get(callId)
    if (!state) return
    if (state.buffer.length > 0) emitProgressLine(state, state.buffer)
    if (state.omittedLines > 0) {
      line(`  … ${state.omittedLines} additional output lines omitted`, state.stream === "stderr")
    }
    progressByCall.delete(callId)
  }

  const consumeProgress = (callId: string, stream: "stdout" | "stderr", chunk: string): void => {
    let state = progressByCall.get(callId)
    if (!state) {
      if (progressByCall.size >= maxProgressCalls) {
        const oldest = progressByCall.keys().next().value
        if (oldest !== undefined) flushProgress(oldest)
      }
      state = { stream, buffer: "", shownLines: 0, omittedLines: 0 }
      progressByCall.set(callId, state)
    } else if (state.stream !== stream) {
      if (state.buffer.length > 0) emitProgressLine(state, state.buffer)
      state.buffer = ""
      state.stream = stream
    }

    const boundedChunk =
      chunk.length > maxProgressBufferChars ? chunk.slice(-maxProgressBufferChars) : chunk
    if (chunk.length > maxProgressBufferChars) state.omittedLines += 1
    const combined = state.buffer + boundedChunk
    if (combined.length > maxProgressBufferChars) state.omittedLines += 1
    state.buffer = combined.slice(-maxProgressBufferChars)
    const parts = state.buffer.split(/\r\n|\n|\r/)
    state.buffer = parts.pop() ?? ""
    for (const part of parts) emitProgressLine(state, part)
  }

  const flushAllProgress = (): void => {
    for (const callId of [...progressByCall.keys()]) flushProgress(callId)
  }

  const write = (text: string, error = false): void => {
    if (closed || text.length === 0) return
    const safe = sanitizeTerminalText(text)
    if (error) base.err(safe)
    else base.out(safe)
  }

  // Scrollback mode writes to the terminal directly. Model providers may emit
  // dozens of tiny deltas per second, so coalesce them into bounded 40ms chunks.
  // This keeps the public CliIo contract synchronous while avoiding one syscall
  // per token. Non-delta events and explicit output flush first to preserve order.
  const assistantFlushIntervalMs = 40
  const maxAssistantBufferChars = 8_192
  let assistantBuffer = ""
  let assistantFlushTimer: ReturnType<typeof setTimeout> | undefined

  const flushAssistantBuffer = (): void => {
    if (assistantFlushTimer) {
      clearTimeout(assistantFlushTimer)
      assistantFlushTimer = undefined
    }
    if (assistantBuffer.length === 0) return
    const buffered = assistantBuffer
    assistantBuffer = ""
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
    write("\n")
    assistantOpen = false
  }

  line(`mod-agent · ${options.workspace} · ${mode} · ${status}`)
  line("输入需求开始任务；/help 查看命令，Ctrl-C 中断，Ctrl-D 退出。")

  return {
    isTty: base.isTty,
    out: (text) => {
      flushAssistantBuffer()
      write(text)
    },
    err: (text) => {
      flushAssistantBuffer()
      write(text, true)
    },
    ask: (question) => base.ask(question),
    event(item) {
      if (item.type !== "agent.message_delta") flushAssistantBuffer()
      const payload = isRecord(item.payload) ? item.payload : {}
      const stringValue = (key: string, fallback = ""): string =>
        typeof payload[key] === "string" ? (payload[key] as string) : fallback
      const numberValue = (key: string): number | undefined =>
        typeof payload[key] === "number" ? (payload[key] as number) : undefined

      switch (item.type) {
        case "agent.message_delta": {
          const delta = stringValue("text")
          if (delta.length === 0) return
          if (!assistantOpen) {
            line("assistant")
            assistantOpen = true
          }
          queueAssistantDelta(delta)
          return
        }
        case "tool.started": {
          closeAssistant()
          const callId = `${item.taskId}:${stringValue("callId", item.eventId)}`
          progressByCall.delete(callId)
          line(`▶ ${stringValue("tool", "tool")} · 执行中`)
          return
        }
        case "tool.progress": {
          const callId = `${item.taskId}:${stringValue("callId", item.eventId)}`
          const stream = stringValue("stream") === "stderr" ? "stderr" : "stdout"
          consumeProgress(callId, stream, stringValue("text"))
          return
        }
        case "tool.completed": {
          const callId = `${item.taskId}:${stringValue("callId", item.eventId)}`
          flushProgress(callId)
          const duration = numberValue("durationMs")
          const failed = stringValue("status") !== "succeeded"
          line(
            `${failed ? "✗" : "✓"} ${stringValue("tool", "tool")} · ${failed ? "失败" : "完成"}${duration === undefined ? "" : ` · ${duration}ms`}${stringValue("errorCode") ? ` · ${stringValue("errorCode")}` : ""}`,
            failed,
          )
          return
        }
        case "approval.required":
          closeAssistant()
          line(
            `⚠ 需要确认：${stringValue("tool", "tool")} · ${stringValue("reason", "请检查操作后决定")}`,
            true,
          )
          return
        case "approval.decided":
          line(
            `${stringValue("decision") === "allowed" ? "✓" : "✗"} 审批：${stringValue("tool", "tool")} · ${stringValue("decision", "已处理")}`,
          )
          return
        case "file.changed":
          line(`✎ ${stringValue("path", "文件已修改")}`)
          return
        case "validation.started":
          line(
            `◷ 开始验证：${Array.isArray(payload.checks) ? payload.checks.join(", ") : "检查项"}`,
          )
          return
        case "validation.completed":
          line(
            `${stringValue("status") === "passed" ? "✓" : "⚠"} 验证：${stringValue("status", "已完成")}`,
            stringValue("status") !== "passed",
          )
          return
        case "task.plan_ready": {
          const plan = isRecord(payload.plan) ? payload.plan : undefined
          const steps = Array.isArray(plan?.steps) ? plan.steps : []
          const summary = typeof plan?.summary === "string" ? plan.summary : ""
          const truncate = (value: string): string =>
            value.length > 180 ? value.slice(0, 179) + "…" : value

          line(`▤ 计划：${truncate(summary || `${numberValue("steps") ?? steps.length} 个步骤`)}`)
          for (const [index, rawStep] of steps.slice(0, 20).entries()) {
            if (!isRecord(rawStep)) continue
            const objective =
              typeof rawStep.objective === "string"
                ? rawStep.objective
                : typeof rawStep.id === "string"
                  ? rawStep.id
                  : "未命名步骤"
            const risk =
              rawStep.risk === "high" || rawStep.risk === "medium" || rawStep.risk === "low"
                ? rawStep.risk
                : "low"
            line(`  ${index + 1}. ${truncate(objective)} · ${risk}`)

            const files = Array.isArray(rawStep.filesLikelyAffected)
              ? rawStep.filesLikelyAffected.filter(
                  (file): file is string => typeof file === "string",
                )
              : []
            if (files.length > 0) {
              line(`     文件：${files.slice(0, 3).map(truncate).join(", ")}`)
            }
          }
          if (steps.length > 20) line(`  … 还有 ${steps.length - 20} 个步骤未展开`)

          const validations = Array.isArray(plan?.validation) ? plan.validation : []
          for (const rawValidation of validations.slice(0, 5)) {
            if (!isRecord(rawValidation) || !Array.isArray(rawValidation.command)) continue
            const command = rawValidation.command.filter(
              (part): part is string => typeof part === "string",
            )
            if (command.length > 0) line(`  验证：${truncate(command.join(" "))}`)
          }
          if (plan?.requiresApproval === true) line("  ⚠ 该计划需要审批")
          return
        }
        case "retry.api":
          line(
            `↻ API 重试：第 ${numberValue("attempt") ?? "?"}/${numberValue("maxRetries") ?? "?"} 次，等待 ${numberValue("retryDelayMs") ?? "?"}ms`,
            true,
          )
          return
        case "task.warning":
          line(`⚠ ${stringValue("message", stringValue("reason", "任务警告"))}`, true)
          return
        case "task.failed":
          closeAssistant()
          line(`✗ 任务失败：${stringValue("message", stringValue("code", "未知错误"))}`, true)
          return
        case "task.cancelled":
          closeAssistant()
          line(`■ 任务已取消：${stringValue("reason", "用户中断")}`)
          return
        case "task.completed":
          closeAssistant()
          line("✓ 任务执行完成")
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

/** Remove untrusted terminal control sequences before writing transcript text. */
function sanitizeTerminalText(text: string): string {
  /* eslint-disable no-control-regex */
  return text
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\u009d[\s\S]*?(?:\x07|\u009c)/g, "")
    .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, "")
    .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?\u009c/g, "")
    .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
  /* eslint-enable no-control-regex */
}

export function createTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  /**
   * 非 TTY 一律直通：调用方可能误判，但真正的保护在这里 ——
   * 重定向到文件时绝不写控制符，也不进入备用屏幕。
   */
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
      close: () => base.close(),
    }
  }

  let mode = options.mode
  let status = "就绪"
  let footerPrompt = "> "
  let reading = false
  let closed = false
  let timer: NodeJS.Timeout | undefined
  const entries: TuiEntry[] = []
  const messages = new Map<string, TuiMessage>()
  let entryOffset = 0
  // 模型流式 delta 通常按 token/小片段到达；把同一行的连续片段合并，
  // 避免每个 delta 都变成一条 LogLine，造成视觉碎片和 O(delta × log) 重排。
  let lineOpen = false
  let onResize: (() => void) | undefined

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

  const append = (text: string, tone: LogLine["tone"]): void => {
    const clean = text.replace(/\r/g, "")
    const parts = clean.split("\n")
    const endsWithNewline = clean.endsWith("\n")
    if (endsWithNewline) parts.pop()

    for (const [index, part] of parts.entries()) {
      const isFirst = index === 0
      const previous = entries[entries.length - 1]
      const incoming =
        isFirst && lineOpen && previous?.kind === "log" && previous.tone === tone
          ? previous.text + part
          : part
      const bounded =
        incoming.length > MAX_LOG_LINE_CHARS
          ? incoming.slice(0, MAX_LOG_LINE_CHARS - LINE_TRUNCATION_MARKER.length) +
            LINE_TRUNCATION_MARKER
          : incoming
      if (isFirst && lineOpen && previous?.kind === "log" && previous.tone === tone) {
        previous.text = bounded
      } else {
        entries.push({ kind: "log", text: bounded, tone })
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
      if (entry?.kind === "message") messages.delete(entry.id)
    }
    entryOffset += removeCount

    // 延迟压缩数组，避免高频事件下每次都 shift / splice 整个历史队列。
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

  // Event delivery may be retried by persistence / reconnect layers. Keep a bounded
  // sliding window so replayed deltas do not append duplicate assistant text.
  const seenEventIds = new Set<string>()
  const eventIdRing: Array<string | undefined> = new Array(4_096)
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

    if (item.type === "agent.message_delta") {
      const turn = typeof payload.turn === "number" ? payload.turn : 0
      const id = `assistant:${taskPrefix}:${turn}`
      const current = messages.get(id)
      const delta = typeof payload.text === "string" ? payload.text : ""
      upsertMessage({
        kind: "message",
        id,
        role: "assistant",
        status: "streaming",
        tone: "normal",
        text: (current?.text ?? `assistant · turn ${turn}\n`) + delta,
      })
      return
    }

    if (
      item.type === "tool.started" ||
      item.type === "tool.progress" ||
      item.type === "tool.completed"
    ) {
      const callId = typeof payload.callId === "string" ? payload.callId : item.eventId
      const id = `tool:${taskPrefix}:${callId}`
      const current = messages.get(id)
      const tool = typeof payload.tool === "string" ? payload.tool : "tool"

      if (item.type === "tool.started") {
        for (const message of messages.values()) {
          if (
            message.id.startsWith(`assistant:${taskPrefix}:`) &&
            message.role === "assistant" &&
            message.status === "streaming"
          ) {
            message.status = "completed"
          }
        }
        upsertMessage({
          kind: "message",
          id,
          role: "tool",
          status: "running",
          tone: "normal",
          text: `tool · ${tool} · running`,
        })
      } else if (item.type === "tool.progress") {
        const stream = payload.stream === "stderr" ? "stderr" : "stdout"
        const chunk = typeof payload.text === "string" ? payload.text : ""
        upsertMessage({
          kind: "message",
          id,
          role: "tool",
          status: "running",
          tone: stream === "stderr" ? "warn" : "normal",
          text: (current?.text ?? `tool · ${tool} · running\n`) + chunk,
        })
      } else {
        const status = payload.status === "succeeded" ? "completed" : "failed"
        const duration = typeof payload.durationMs === "number" ? ` · ${payload.durationMs}ms` : ""
        const error = typeof payload.errorCode === "string" ? ` · ${payload.errorCode}` : ""
        upsertMessage({
          kind: "message",
          id,
          role: "tool",
          status,
          tone: status === "failed" ? "warn" : "normal",
          text: (current?.text ?? `tool · ${tool}`) + `\n${status}${duration}${error}`,
        })
      }
      return
    }

    if (item.type === "approval.required" || item.type === "approval.decided") {
      const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : item.eventId
      const id = `approval:${taskPrefix}:${approvalId}`
      const tool = typeof payload.tool === "string" ? payload.tool : "tool"
      const decision =
        payload.decision === "allowed" ? "approved" : payload.decision === "denied" ? "denied" : ""
      const required = item.type === "approval.required"
      upsertMessage({
        kind: "message",
        id,
        role: "system",
        status: required ? "pending" : "resolved",
        tone: required || decision === "denied" ? "warn" : "normal",
        text: required
          ? `approval · pending · ${tool} · ${
              typeof payload.reason === "string" ? payload.reason : "decision required"
            }`
          : `approval · ${decision || "resolved"} · ${tool}`,
      })
      return
    }

    if (
      item.type === "task.completed" ||
      item.type === "task.failed" ||
      item.type === "task.cancelled"
    ) {
      for (const message of messages.values()) {
        const belongsToTask =
          message.id.startsWith(`assistant:${taskPrefix}:`) ||
          message.id.startsWith(`tool:${taskPrefix}:`)
        if (belongsToTask && (message.status === "streaming" || message.status === "running")) {
          message.status = item.type === "task.completed" ? "completed" : "failed"
        }
      }
    }

    const summaries: Record<string, string> = {
      "task.status_changed": "task status",
      "task.plan_ready": "plan ready",
      "file.changed": "file changed",
      "validation.started": "validation started",
      "validation.completed": "validation completed",
      "checkpoint.created": "checkpoint created",
      "task.warning": "warning",
      "task.completed": "task completed",
      "task.failed": "task failed",
      "task.cancelled": "task cancelled",
      "retry.api": "API retry",
    }
    const detail = Object.entries(payload)
      .filter(
        ([key, value]) =>
          [
            "status",
            "path",
            "tool",
            "command",
            "attempt",
            "reason",
            "exitCode",
            "summary",
          ].includes(key) &&
          (typeof value === "string" || typeof value === "number"),
      )
      .map(([key, value]) => `${key}=${value}`)
      .join(" · ")

    upsertMessage({
      kind: "message",
      id: `event:${item.eventId}`,
      role: "system",
      status:
        item.type === "task.failed" || item.type === "task.cancelled" ? "failed" : "completed",
      tone: item.type === "task.failed" || item.type === "task.warning" ? "warn" : "normal",
      text: `${summaries[item.type] ?? item.type}${detail ? ` · ${detail}` : ""}`,
    })
  }

  const render = (force = false): void => {
    if (closed || (reading && !force)) return
    const { columns, rows } = size()
    const bodyRows = rows - 4
    const header = fit(` mod-agent  ${options.workspace} · ${mode} · ${status} `, columns)
    const divider = "─".repeat(columns)
    // 只从尾部收集当前视口需要的行，避免每次 token / resize 都重排全部历史。
    // 历史条目仍受 MAX_TUI_ENTRIES 限制；视口渲染成本进一步收敛到 O(可见行)。
    const visible: Array<{ text: string; tone: LogLine["tone"] }> = []
    for (let index = entries.length - 1; index >= 0 && visible.length < bodyRows; index -= 1) {
      const entry = entries[index]
      if (!entry) continue
      const text =
        entry.kind === "message" ? `[${entry.role} · ${entry.status}] ${entry.text}` : entry.text
      const lines = wrapPlain(text.length === 0 ? " " : text, columns)
      for (
        let lineIndex = lines.length - 1;
        lineIndex >= 0 && visible.length < bodyRows;
        lineIndex -= 1
      ) {
        visible.push({ text: lines[lineIndex] ?? "", tone: entry.tone })
      }
    }
    visible.reverse()
    const body: string[] = new Array(Math.max(0, bodyRows - visible.length)).fill("")
    for (const line of visible) {
      const fitted = fit(line.text, columns)
      body.push(line.tone === "warn" ? `${WARN}${fitted}${RESET}` : fitted)
    }
    // footer 不能补齐整行：光标要停在提示符末尾，补齐会让输入从下一行开始。
    // 行尾残留由 `\x1b[J` 擦掉，所以这里只需要给出提示符本身。
    const fittedFooter = fit(footerPrompt, columns).trimEnd()
    const footer =
      footerPrompt.endsWith(" ") && displayWidth(fittedFooter) < columns
        ? `${fittedFooter} `
        : fittedFooter
    const screen = [`${REVERSE}${header}${RESET}`, divider, ...body, divider, footer].join("\r\n")
    write(`\x1b[H${screen}\x1b[J`)
  }

  write(`${ALT_SCREEN_ON}${HIDE_CURSOR}${CLEAR}`)
  render()

  if (options.attachResize !== false && process.stdout.isTTY) {
    onResize = () => {
      renderNow()
    }
    process.stdout.on("resize", onResize)
  }

  return {
    isTty: base.isTty,
    out: (text) => append(text, "normal"),
    err: (text) => append(text, "warn"),
    event,
    async ask(question: string): Promise<string | null> {
      const prompt = question.replace(/\s+/g, " ").trim() || ">"
      footerPrompt = prompt.endsWith(" ") ? prompt : `${prompt} `
      reading = true
      renderNow(true)
      const answer = await base.ask("")
      reading = false
      if (answer !== null) append(`${footerPrompt}${answer}`, "normal")
      footerPrompt = "> "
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
      if (onResize) process.stdout.off("resize", onResize)
      base.out(`${SHOW_CURSOR}${ALT_SCREEN_OFF}`)
      base.close()
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stripAnsi(text: string): string {
  /* eslint-disable no-control-regex */
  return (
    text
      // OSC: title changes, hyperlinks, clipboard (OSC 52), and other operating-system commands.
      // Support both BEL and ST terminators, plus the 8-bit C1 OSC form.
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
      .replace(/\u009d[\s\S]*?(?:\x07|\u009c)/g, "")
      // DCS / SOS / PM / APC strings, terminated by ST.
      .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, "")
      .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?\u009c/g, "")
      // CSI cursor, screen, and SGR controls (7-bit and 8-bit forms).
      .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
      // Remaining two-byte ESC controls.
      .replace(/\x1b[@-_]/g, "")
      // Tabs are rendered as a single space; strip remaining C0 / DEL / C1 controls.
      .replace(/\t/g, " ")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
  )
  /* eslint-enable no-control-regex */
}

function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0
  return code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f) ||
      (code >= 0x1f900 && code <= 0x1f9ff))
    ? 2
    : 1
}

function displayWidth(text: string): number {
  let width = 0
  for (const char of stripAnsi(text)) width += charWidth(char)
  return width
}

function fit(text: string, width: number): string {
  const plain = stripAnsi(text)
  if (displayWidth(plain) <= width) return `${plain}${" ".repeat(width - displayWidth(plain))}`
  let out = ""
  let used = 0
  const limit = Math.max(0, width - 1)
  for (const char of plain) {
    const w = charWidth(char)
    if (used + w > limit) break
    out += char
    used += w
  }
  return `${out}…${" ".repeat(Math.max(0, width - used - 1))}`
}

function wrapPlain(text: string, width: number): string[] {
  const lines: string[] = []
  let current = ""
  let used = 0
  for (const char of stripAnsi(text)) {
    const w = charWidth(char)
    if (used + w > width && current.length > 0) {
      lines.push(current)
      current = ""
      used = 0
    }
    current += char
    used += w
  }
  if (current.length > 0 || lines.length === 0) lines.push(current)
  return lines
}
