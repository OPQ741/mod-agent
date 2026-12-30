/**
 * 文档生成块（repo-stats 标记块）的通用读写工具。
 *
 * 约定：需要由脚本维护的数据放在成对的标记之间，块外的人工正文永远不动：
 *
 *   <!-- repo-stats:begin name="counts" -->
 *   ……生成内容……
 *   <!-- repo-stats:end -->
 *
 * 块可以整体位于引用块里（每行带 `> ` 前缀），提取与写回时按 begin 行的前缀还原。
 * 生成内容先经 Prettier 的 markdown 格式化，再写进文档，保证 format:check 不会因为
 * 表格列宽变化而报错；校验脚本对期望内容走同一套格式化，因此可以逐字比对。
 */

import prettier, { type Options } from 'prettier'

const BEGIN_RE = /<!-- repo-stats:begin name="([\w-]+)" -->/
const END_MARKER = '<!-- repo-stats:end -->'

export const HISTORICAL_MARKER = '<!-- repo-stats:historical-start -->'

/** 文档里的一个生成块（行号从 0 起，含 begin/end 行）。 */
export interface DocumentBlock {
  name: string
  prefix: string
  content: string
  startLine: number
  endLine: number
}

/** 解析目标文档的 Prettier 配置（沿用仓库 .prettierrc.json）。 */
export async function resolveMarkdownOptions(docPath: string): Promise<Options> {
  const config = (await prettier.resolveConfig(docPath)) ?? {}
  return { ...config, parser: 'markdown' }
}

/** 对块内容（不带引用前缀）做 markdown 格式化，返回去掉尾部空行的文本。 */
export async function formatBlockContent(markdown: string, options: Options): Promise<string> {
  const formatted = await prettier.format(markdown, options)
  return formatted.trim()
}

/** 把块内容套上引用前缀：空行写成 `>`，其余行写成 `<prefix>text`。 */
function withPrefix(content: string, prefix: string): string {
  if (!prefix) return content
  return content
    .split('\n')
    .map((line) => (line === '' ? prefix.trimEnd() : `${prefix}${line}`))
    .join('\n')
}

/**
 * 解析文档里的全部生成块。
 * 返回 Map<name, { prefix, content, startLine, endLine }>（行号从 0 起，含 begin/end 行）。
 */
export function extractBlocks(text: string): Map<string, DocumentBlock> {
  const lines = text.split('\n')
  const blocks = new Map<string, DocumentBlock>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const match = BEGIN_RE.exec(line)
    if (!match) continue
    const name = match[1] ?? ''
    const prefix = line.slice(0, match.index)
    const content: string[] = []
    let end = -1
    for (let j = i + 1; j < lines.length; j++) {
      const current = lines[j] ?? ''
      const idx = current.indexOf(END_MARKER)
      if (idx === -1) {
        let body = current
        if (prefix) {
          if (body === prefix.trimEnd()) body = ''
          else if (body.startsWith(prefix)) body = body.slice(prefix.length)
        }
        content.push(body)
        continue
      }
      end = j
      break
    }
    if (end === -1) throw new Error(`生成块 "${name}" 只有 begin 标记，缺少 repo-stats:end`)
    // Prettier 会在 HTML 注释与相邻段落之间补空行（引用块里是单独的 `>`），
    // 取内容时把首尾空行裁掉，块内正文不受影响。
    while (content.length > 0 && (content[0] ?? '').trim() === '') content.shift()
    while (content.length > 0 && (content[content.length - 1] ?? '').trim() === '') content.pop()
    if (blocks.has(name)) throw new Error(`生成块 "${name}" 在文档里出现了多次`)
    blocks.set(name, { name, prefix, content: content.join('\n'), startLine: i, endLine: end })
    i = end
  }
  return blocks
}

/**
 * 用期望内容重写文档里的全部生成块，返回新文本。
 * 期望内容以「不带前缀」的 markdown 给出；缺失或多余的块都视为错误。
 */
export async function applyBlocks(
  text: string,
  expected: ReadonlyMap<string, string>,
  options: Options,
): Promise<string> {
  const existing = extractBlocks(text)
  const missing = [...expected.keys()].filter((name) => !existing.has(name))
  const extra = [...existing.keys()].filter((name) => !expected.has(name))
  if (missing.length > 0) throw new Error(`文档缺少生成块：${missing.join(', ')}`)
  if (extra.length > 0) throw new Error(`文档出现未知生成块：${extra.join(', ')}`)

  const lines = text.split('\n')
  // 从后往前替换，避免前面的行数变化影响后面的行号
  const ordered = [...existing.values()].sort((a, b) => b.startLine - a.startLine)
  for (const block of ordered) {
    const desired = expected.get(block.name) ?? ''
    const body = withPrefix(desired.replace(/\n+$/, ''), block.prefix)
    const beginLine = lines[block.startLine] ?? ''
    const endLine = lines[block.endLine] ?? END_MARKER
    lines.splice(block.startLine, block.endLine - block.startLine + 1, beginLine, body, endLine)
  }
  // 整篇再走一次 Prettier：引用块里的标记注释、空行分隔等由整篇上下文决定，
  // 只格式化块内容会与 format:check 的全文件结果不一致。
  return prettier.format(lines.join('\n'), options)
}

/** 表格渲染：columns 为表头，rows 为单元格数组（单元格内的 `|` 需调用方自行避免）。 */
export function renderTable(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const header = `| ${columns.join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => `| ${row.join(' | ')} |`)
  return [header, divider, ...body].join('\n')
}

/** 千分位格式化整数，与文档里既有写法一致（如 23,481）。 */
export const formatNumber = (value: number): string => value.toLocaleString('en-US')
