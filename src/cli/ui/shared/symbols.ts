/**
 * 终端符号表（Unicode / ASCII 两套）。
 *
 * 默认终端用 `UNICODE_SYMBOLS`，输出与历史版本逐字节一致；
 * 旧版 Windows 控制台、`TERM=dumb` 或 `MOD_AGENT_TERM=ascii` 时切到 `ASCII_SYMBOLS`，
 * 避免盲文转圈 / emoji / 框线在缺少字形或 UTF-8 代码页的终端里变成乱码。
 *
 * 符号只在这里定义；TUI、Markdown 渲染与最终摘要都从传入的符号集取，不各写一份。
 */

import type { TerminalCapabilities } from './capabilities'

export interface Symbols {
  /** 终端标题里的品牌图标。 */
  brand: string
  /** 启动横幅里的模型图标。 */
  model: string
  /** 启动横幅里的工作区图标。 */
  folder: string
  /** 助手回复标题前的标记。 */
  assistant: string
  /** 输入提示符。 */
  prompt: string
  /** 输入光标块。 */
  cursor: string
  /** 运行中动画帧。 */
  spinner: readonly string[]
  ok: string
  fail: string
  warn: string
  /** 未开始 / 待处理的步骤标记。 */
  pending: string
  /** 计划步骤进行中的标记。 */
  pointer: string
  /** 失败原因前的引导符。 */
  cause: string
  /** 水平分隔线字符。 */
  rule: string
  plan: string
  /** 未运行验证的标记。 */
  waiting: string
  interrupt: string
  pause: string
  arrow: string
  spark: string
  bullet: string
  heading: string
  subheading: string
  quotePrefix: string
  codePrefix: string
  fenceOpen: string
  fenceClose: string
  /** 输入框边框。 */
  boxTopLeft: string
  boxTopRight: string
  boxBottomLeft: string
  boxBottomRight: string
  boxHorizontal: string
  boxVertical: string
  /** 行式 REPL 的前缀符号（/diff、/files、/cost 等）。 */
  stats: string
  files: string
  cost: string
  pinned: string
  profiles: string
  style: string
  queued: string
  active: string
}

export const UNICODE_SYMBOLS: Symbols = {
  brand: '✳️',
  model: '🤖',
  folder: '📁',
  assistant: '●',
  prompt: '❯',
  cursor: '▏',
  spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
  ok: '✓',
  fail: '✗',
  warn: '⚠',
  pending: '○',
  pointer: '▸',
  cause: '↳',
  rule: '─',
  plan: '▤',
  waiting: '◷',
  interrupt: '■',
  pause: '⏸',
  arrow: '→',
  spark: '✦',
  bullet: '•',
  heading: '▍',
  subheading: '›',
  quotePrefix: '│ ',
  codePrefix: '  │ ',
  fenceOpen: '  ╭─',
  fenceClose: '  ╰─',
  boxTopLeft: '╭',
  boxTopRight: '╮',
  boxBottomLeft: '╰',
  boxBottomRight: '╯',
  boxHorizontal: '─',
  boxVertical: '│',
  stats: '📊',
  files: '📝',
  cost: '💰',
  pinned: '📌',
  profiles: '📦',
  style: '🎨',
  queued: '⏳',
  active: '●',
}

export const ASCII_SYMBOLS: Symbols = {
  brand: '*',
  model: 'AI',
  folder: 'dir',
  assistant: '*',
  prompt: '>',
  cursor: '|',
  spinner: ['|', '/', '-', '\\'],
  ok: '+',
  fail: 'x',
  warn: '!',
  pending: 'o',
  pointer: '>',
  cause: '->',
  rule: '-',
  plan: '#',
  waiting: '~',
  interrupt: '!',
  pause: '||',
  arrow: '->',
  spark: '*',
  bullet: '-',
  heading: '#',
  subheading: '>',
  quotePrefix: '| ',
  codePrefix: '  | ',
  fenceOpen: '  +--',
  fenceClose: '  +--',
  boxTopLeft: '+',
  boxTopRight: '+',
  boxBottomLeft: '+',
  boxBottomRight: '+',
  boxHorizontal: '-',
  boxVertical: '|',
  stats: '#',
  files: '=',
  cost: '$',
  pinned: '@',
  profiles: '=',
  style: '%',
  queued: '~',
  active: '*',
}

export function selectSymbols(capabilities: Pick<TerminalCapabilities, 'unicode'>): Symbols {
  return capabilities.unicode ? UNICODE_SYMBOLS : ASCII_SYMBOLS
}

/**
 * 终态摘要沿用 `presenters/vocabulary.ts` 的 `DISPLAY_SYMBOLS`（投影层不感知终端）。
 * ASCII 模式下在视图层把其中的 Unicode 符号换成 ASCII 对应项，默认模式下原样返回。
 */
const DISPLAY_GLYPH_TO_SYMBOL: ReadonlyArray<readonly [glyph: string, key: keyof Symbols]> = [
  ['✓', 'ok'],
  ['✗', 'fail'],
  ['⚠', 'warn'],
  ['⏸', 'pause'],
  ['■', 'interrupt'],
  ['▤', 'plan'],
  ['✦', 'spark'],
  ['→', 'arrow'],
]

export function localizeDisplaySymbols(text: string, symbols: Symbols): string {
  if (symbols.ok === UNICODE_SYMBOLS.ok) return text
  let output = text
  for (const [glyph, key] of DISPLAY_GLYPH_TO_SYMBOL) {
    const replacement = symbols[key]
    if (typeof replacement === 'string' && replacement !== glyph) {
      output = output.split(glyph).join(replacement)
    }
  }
  return output
}
