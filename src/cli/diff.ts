/**
 * 终端 diff 渲染。
 *
 * 数据源是 `patch/diff.ts` 的 `FileDiff`，经 `formatUnifiedDiff()` 变成标准
 * unified diff 文本后进入 `file.changed` 事件；这里只负责"怎么显示"，不负责
 * "算出什么变了"。
 *
 * 三条边界：
 *
 * - **按列宽裁剪，不按字符数**：中文与 emoji 占两列，按 `String.length` 裁会让
 *   长行在终端里错位（复用 `text.ts` 的宽度算法）。
 * - **默认折叠**：一次重写 800 行的文件，加上下文行能刷满整个屏幕。默认只显示前
 *   `maxLines` 行并在末尾标注省略量，完整内容仍在事件与检查点里。
 * - **先裁剪、后上色**：颜色码本身也有宽度，先上色再量宽必然算错。
 */

import type { Palette } from './color'
import { truncateToWidth } from './text'

export interface DiffRenderOptions {
  /** 终端列宽；行内容按 `columns - 2` 裁剪（留出行首标记与缩进）。 */
  columns: number
  palette: Palette
  /** 最多展示的 diff 行数（含 hunk 头与上下文行），超出折叠。 */
  maxLines?: number
}

/** 默认展示行数：一屏左右，够看清"改了什么"，又不至于把历史冲掉。 */
export const DEFAULT_DIFF_LINES = 40

/**
 * 把 unified diff 文本渲染成若干终端行（已上色、已裁剪）。
 *
 * 空 diff 返回空数组 —— 调用方据此决定要不要打印块。
 */
export function renderDiffBlock(diff: string, options: DiffRenderOptions): string[] {
  const raw = diff.replace(/\r/g, '').split('\n')
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop()
  if (raw.length === 0) return []

  const limit = Math.max(1, options.maxLines ?? DEFAULT_DIFF_LINES)
  const shown = raw.length > limit ? raw.slice(0, limit) : raw
  const width = Math.max(4, options.columns - 2)
  const out = shown.map((line) => colorize(line, width, options.palette))
  if (raw.length > shown.length) {
    out.push(
      options.palette.dim(
        truncateToWidth(`… 另有 ${raw.length - shown.length} 行 diff 未展开`, width),
      ),
    )
  }
  return out
}

function colorize(line: string, width: number, palette: Palette): string {
  const text = truncateToWidth(line, width)
  if (text.startsWith('+++') || text.startsWith('---')) return palette.dim(text)
  if (text.startsWith('@@')) return palette.diffHunk(text)
  if (text.startsWith('+')) return palette.diffAdd(text)
  if (text.startsWith('-')) return palette.diffRemove(text)
  return palette.dim(text)
}

/**
 * 单行摘要：`+12/-3`。
 *
 * 分开成函数而不是各处拼字符串，是因为状态行、收尾摘要、事件渲染都要这一种写法；
 * 任何一处写错（比如把 `-` 写成 `−`）都会让 grep 与断言对不上。
 */
export function formatDiffStat(additions: number, deletions: number): string {
  return `+${additions}/-${deletions}`
}
