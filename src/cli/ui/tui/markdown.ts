/**
 * 终端内的轻量 Markdown 渲染。
 *
 * 模型回复本身就是 Markdown；直接往终端写原文会出现 `**加粗**`、反引号或
 * ``` 围栏这类“源码感”很重的噪声。这里按**行**渲染：标题、列表、引用、
 * 代码块、行内代码 / 加粗 / 链接都转成语义颜色，未知语法保持原样。
 *
 * 只处理单行内的常见语法，不引入完整 Markdown AST；流式回复按完整行吐出，
 * 因此 `push()` 返回已经可以打印的行，`flush()` 收尾剩余半行。
 */

import type { Palette } from '../shared/color'
import { UNICODE_SYMBOLS, type Symbols } from '../shared/symbols'
import { stripAnsi } from '../../../shared/sanitize'

export interface MarkdownStream {
  /** 喂入一段增量文本，返回已经完整的渲染行（不含换行符）。 */
  push(chunk: string): string[]
  /** 当前还没换行的尾段渲染结果，用于逐字刷新而不破坏 Markdown 语义。 */
  partial(): string
  /** 收尾：把最后未换行的内容渲染出来。 */
  flush(): string[]
}

const CODE_SENTINEL_START = '\uE000'
const CODE_SENTINEL_END = '\uE001'

function renderInline(text: string, palette: Palette): string {
  if (text.length === 0) return text
  const codes: string[] = []
  let value = text.replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(palette.code(code))
    return `${CODE_SENTINEL_START}${codes.length - 1}${CODE_SENTINEL_END}`
  })
  value = value.replace(/\*\*([^*\n]+)\*\*/g, (_, inner: string) => palette.bold(inner))
  value = value.replace(/__([^_\n]+)__/g, (_, inner: string) => palette.bold(inner))
  value = value.replace(
    /(^|[^*])\*([^*\n]+)\*(?!\*)/g,
    (_, prefix: string, inner: string) => `${prefix}${palette.italic(inner)}`,
  )
  value = value.replace(/~~([^~\n]+)~~/g, (_, inner: string) => palette.dim(inner))
  value = value.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_, label: string, url: string) => `${palette.accent(label)}${palette.dim(` (${url})`)}`,
  )
  return value.replace(
    new RegExp(`${CODE_SENTINEL_START}(\\d+)${CODE_SENTINEL_END}`, 'g'),
    (_, index: string) => codes[Number(index)] ?? '',
  )
}

function renderLine(rawLine: string, palette: Palette, inCode: boolean, symbols: Symbols): string {
  const line = stripAnsi(rawLine)
  if (inCode) return `${palette.dim(symbols.codePrefix)}${palette.code(line)}`
  if (line.trim().length === 0) return ''

  const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line)
  if (heading) {
    const level = heading[1]?.length ?? 1
    const text = renderInline((heading[2] ?? '').replace(/\s+#+\s*$/, ''), palette)
    const mark = level <= 2 ? symbols.heading : symbols.subheading
    return level <= 2
      ? `${palette.accent(mark)} ${palette.bold(palette.accent(text))}`
      : `${palette.dim(mark)} ${palette.bold(text)}`
  }

  if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
    return palette.dim(symbols.rule.repeat(36))
  }

  const quote = /^\s{0,3}>\s?(.*)$/.exec(line)
  if (quote)
    return `${palette.dim(symbols.quotePrefix)}${palette.italic(renderInline(quote[1] ?? '', palette))}`

  const bullet = /^(\s*)([-*+])\s+(.*)$/.exec(line)
  if (bullet) {
    return `${bullet[1] ?? ''}${palette.accent(symbols.bullet)} ${renderInline(bullet[3] ?? '', palette)}`
  }

  const ordered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(line)
  if (ordered) {
    return `${ordered[1] ?? ''}${palette.accent(ordered[2] ?? '')} ${renderInline(ordered[3] ?? '', palette)}`
  }

  if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-')) {
    return palette.dim(line)
  }

  return renderInline(line, palette)
}

export function createMarkdownStream(
  palette: Palette,
  symbols: Symbols = UNICODE_SYMBOLS,
): MarkdownStream {
  let buffer = ''
  let inCode = false

  const processLine = (raw: string): string => {
    const fence = /^\s*(```+|~~~+)\s*([^\s`~]*)\s*$/.exec(raw)
    if (fence) {
      if (!inCode) {
        inCode = true
        const lang = fence[2] ?? ''
        return `${palette.dim(symbols.fenceOpen)} ${palette.accent(lang || '代码')}`
      }
      inCode = false
      return palette.dim(symbols.fenceClose)
    }
    return renderLine(raw, palette, inCode, symbols)
  }

  return {
    push(chunk: string): string[] {
      if (chunk.length === 0) return []
      buffer += chunk.replace(/\r\n?/g, '\n')
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''
      return parts.map(processLine)
    },
    partial(): string {
      if (buffer.length === 0) return ''
      // 不完整行也按当前块状态渲染；未闭合的 ** 等标记会原样显示，换行后再转样式。
      return renderLine(buffer, palette, inCode, symbols)
    },
    flush(): string[] {
      if (buffer.length === 0) return []
      const rest = processLine(buffer)
      buffer = ''
      return [rest]
    },
  }
}

/** 一次性渲染完整 Markdown 文本（全屏 TUI / 回放等不需要逐块吐出的场景）。 */
export function renderMarkdown(
  text: string,
  palette: Palette,
  symbols: Symbols = UNICODE_SYMBOLS,
): string[] {
  const stream = createMarkdownStream(palette, symbols)
  return [...stream.push(text), ...stream.flush()]
}
