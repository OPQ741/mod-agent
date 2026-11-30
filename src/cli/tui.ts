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
  setStatus(text: string): void
  setMode(mode: string): void
}

interface LogLine {
  text: string
  tone: "normal" | "warn"
}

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
const MAX_LOG_LINES = 1_000
const MAX_LOG_LINE_CHARS = 16_000
const LINE_TRUNCATION_MARKER = " …[line truncated]"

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
  const log: LogLine[] = []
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
      const previous = log[log.length - 1]
      const incoming = isFirst && lineOpen && previous?.tone === tone ? previous.text + part : part
      const bounded =
        incoming.length > MAX_LOG_LINE_CHARS
          ? incoming.slice(0, MAX_LOG_LINE_CHARS - LINE_TRUNCATION_MARKER.length) +
            LINE_TRUNCATION_MARKER
          : incoming
      if (isFirst && lineOpen && previous?.tone === tone) {
        previous.text = bounded
      } else {
        log.push({ text: bounded, tone })
      }
    }

    // 空字符串/单独换行仍然需要正确结束当前行。
    lineOpen = !endsWithNewline && parts.length > 0
    if (log.length > MAX_LOG_LINES) log.splice(0, log.length - MAX_LOG_LINES)
    schedule()
  }

  const render = (force = false): void => {
    if (closed || (reading && !force)) return
    const { columns, rows } = size()
    const bodyRows = rows - 4
    const header = fit(` mod-agent  ${options.workspace} · ${mode} · ${status} `, columns)
    const divider = "─".repeat(columns)
    const wrapped = log.flatMap((line) =>
      wrapPlain(line.text.length === 0 ? " " : line.text, columns).map((text) => ({
        text,
        tone: line.tone,
      })),
    )
    const visible = wrapped.slice(Math.max(0, wrapped.length - bodyRows))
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

function stripAnsi(text: string): string {
  return (
    text
      // OSC: title changes, hyperlinks, clipboard (OSC 52), and other operating-system commands.
      // Support both BEL and ST terminators, plus the 8-bit C1 OSC form.
      .replace(/\\x1b\\][\\s\\S]*?(?:\\x07|\\x1b\\\\)/g, "")
      .replace(/\\u009d[\\s\\S]*?(?:\\x07|\\u009c)/g, "")
      // DCS / SOS / PM / APC strings, terminated by ST.
      .replace(/\\x1b[P^_X][\\s\\S]*?\\x1b\\\\/g, "")
      .replace(/[\\u0090\\u0098\\u009e\\u009f][\\s\\S]*?\\u009c/g, "")
      // CSI cursor, screen, and SGR controls (7-bit and 8-bit forms).
      .replace(/(?:\\x1b\\[|\\u009b)[0-?]*[ -/]*[@-~]/g, "")
      // Remaining two-byte ESC controls.
      .replace(/\\x1b[@-_]/g, "")
      // Tabs are rendered as a single space; strip remaining C0 / DEL / C1 controls.
      .replace(/\\t/g, " ")
      // eslint-disable-next-line no-control-regex
      .replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f]/g, "")
  )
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
