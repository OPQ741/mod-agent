/**
 * 编辑引擎（code-editing.md §2.1）。
 *
 * 以下护栏由代码强制执行：
 * 1. read-before-edit：已存在的文件不在已读表里时，edit / write 直接拒绝；
 * 2. mtime 检测：读时记录 mtime，写前再取，不一致则要求重读，不覆盖外部修改；
 * 3. 唯一匹配：0 次视为模型记忆有误，多于 1 次视为上下文不足，都直接失败；
 * 4. 替换用 split/join，不用 String.replace，避免 `$&`、`$1` 被特殊解释；
 * 5. 引号容错：匹配前先把弯引号规范化，命中后写回文件里的原始字符串。
 *
 * 校验顺序按 I/O 成本从低到高：内存状态、读盘匹配、写盘。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { AppError } from '../shared/errors'
import { contentHash } from '../shared/hash'
import type { EditSession } from '../shared/contracts'

export interface ReadRecord {
  mtimeMs: number
  /** 读取时的内容 hash，用于 patch 的基准校验。 */
  hash: string
  readAt: number
}

export interface ReplaceEditInput {
  path: string
  oldString: string
  newString: string
  /** 默认 false：匹配多于一次直接失败，不静默批量替换。 */
  allowMultiple?: boolean
  /** 期望匹配次数，默认 1。 */
  expectedMatches?: number
}

export interface EditOutcome {
  path: string
  /** 应用后的完整内容。 */
  content: string
  /** 编辑前的 hash（基准）。 */
  baseHash: string
  /** 编辑后的 hash。 */
  newHash: string
  matches: number
  additions: number
  deletions: number
}

/**
 * 排版字符转 ASCII。
 *
 * 每条替换必须保持长度不变（1 字符对 1 字符）。`findOccurrences` 用规范化后的下标
 * 切原始字符串，长度变化会让后续下标整体偏移，导致替换落错位置。
 * 因此破折号统一映射成单个 `-`，`——` 与 `--` 仍可互认。
 */
const CURLY_TO_STRAIGHT: ReadonlyArray<[RegExp, string]> = [
  [/[‘’‛]/gu, "'"],
  [/[“”‟]/gu, '"'],
  [/[–—]/gu, '-'],
  [/\u00a0/gu, ' '],
]

/** 把弯引号等排版字符规范化为 ASCII，仅用于匹配，不用于写入。 */
export function normalizeForMatch(text: string): string {
  let out = text
  for (const [pattern, replacement] of CURLY_TO_STRAIGHT) {
    out = out.replace(pattern, replacement)
  }
  if (out.length !== text.length) {
    // 长度变了说明下标对齐被破坏，直接失败
    throw new AppError(
      'EDIT_NOT_UNIQUE',
      'Internal invariant broken: text normalization changed the string length, ' +
        'so match offsets can no longer be mapped back to the original file. Refusing to edit.',
    )
  }
  return out
}

/** 在规范化后的文本里统计 `needle` 出现次数。 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let index = 0
  for (;;) {
    const found = haystack.indexOf(needle, index)
    if (found === -1) break
    count += 1
    index = found + needle.length
  }
  return count
}

/**
 * 返回 `needle` 在 `haystack` 中的出现位置（规范化比对），下标可用于原始 haystack。
 */
export function findOccurrences(haystack: string, needle: string): number[] {
  if (needle.length === 0) return []
  const normalizedHay = normalizeForMatch(haystack)
  const normalizedNeedle = normalizeForMatch(needle)
  const positions: number[] = []
  let index = 0
  for (;;) {
    const found = normalizedHay.indexOf(normalizedNeedle, index)
    if (found === -1) break
    positions.push(found)
    index = found + normalizedNeedle.length
  }
  return positions
}

/**
 * 用 split/join 式替换，避免 String.replace 的 `$&` / `$1` 语义。
 * 基于原始文本与位置，写回内容保留文件原有字符风格。
 */
export function replaceAtPositions(
  original: string,
  positions: readonly number[],
  oldLength: number,
  newString: string,
): string {
  if (positions.length === 0) return original
  let out = ''
  let cursor = 0
  for (const position of positions) {
    out += original.slice(cursor, position)
    out += newString
    cursor = position + oldLength
  }
  out += original.slice(cursor)
  return out
}

/**
 * 编辑引擎，每个任务一套。
 *
 * 已读表（`readTable`）是 read-before-edit 的依据，必须是任务级状态，
 * 否则任务 A 读过的文件会让任务 B 的未读即改通过校验。装配处见 `AgentRuntime.run()`。
 */
export class EditEngine implements EditSession {
  /** key 为 realpath 后的绝对路径。 */
  private readonly readTable = new Map<string, ReadRecord>()

  /** 记录一次读取（read_file 成功后调用）。 */
  recordRead(absolutePath: string, mtimeMs: number, content: string): void {
    this.readTable.set(path.resolve(absolutePath), {
      mtimeMs,
      hash: contentHash(content),
      readAt: Date.now(),
    })
  }

  /** 写成功后刷新该文件的 mtime 记录（code-editing.md §2.1）。 */
  async recordWrite(absolutePath: string, content: string): Promise<void> {
    const resolved = path.resolve(absolutePath)
    const stat = await fs.stat(resolved)
    this.readTable.set(resolved, {
      mtimeMs: stat.mtimeMs,
      hash: contentHash(content),
      readAt: Date.now(),
    })
  }

  hasRead(absolutePath: string): boolean {
    return this.readTable.has(path.resolve(absolutePath))
  }

  readRecord(absolutePath: string): ReadRecord | undefined {
    return this.readTable.get(path.resolve(absolutePath))
  }

  /** 清空已读表（压缩或会话重置时用）。 */
  reset(): void {
    this.readTable.clear()
  }

  get trackedFiles(): string[] {
    return [...this.readTable.keys()]
  }

  /* ---------------- 编辑 ---------------- */

  /** 精确文本替换（默认档）。失败信息包含匹配次数、原因和下一步。 */
  async replace(input: ReplaceEditInput): Promise<EditOutcome> {
    const resolved = path.resolve(input.path)
    const exists = await fileExists(resolved)

    if (!exists) {
      throw new AppError(
        'READ_BEFORE_EDIT',
        `File not found: ${resolved}. Create it with write_file instead of edit_file.`,
      )
    }
    await this.assertReadAndFresh(resolved)

    const before = await fs.readFile(resolved, 'utf8')
    const positions = findOccurrences(before, input.oldString)
    const expected = input.expectedMatches ?? 1

    if (positions.length === 0) {
      // 模型给了文件里不存在的字符串
      throw new AppError(
        'EDIT_NOT_FOUND',
        `old_string not found in ${resolved}. Re-read the file — your memory of its content may be stale.`,
        { details: { path: resolved, oldStringPreview: input.oldString.slice(0, 120) } },
      )
    }
    if (positions.length > 1 && !input.allowMultiple && expected === 1) {
      throw new AppError(
        'EDIT_NOT_UNIQUE',
        `old_string matched ${positions.length} times in ${resolved}. ` +
          'Narrow the context (add surrounding lines) or pass allowMultiple:true explicitly.',
        { details: { path: resolved, matches: positions.length } },
      )
    }

    // 规范化保持等长（见 CURLY_TO_STRAIGHT），规范化下标可直接用于原始文本。
    const oldLength = input.oldString.length
    const content = replaceAtPositions(before, positions, oldLength, input.newString)

    const { additions, deletions } = countLineDelta(
      input.oldString,
      input.newString,
      positions.length,
    )
    return {
      path: resolved,
      content,
      baseHash: contentHash(before),
      newHash: contentHash(content),
      matches: positions.length,
      additions,
      deletions,
    }
  }

  /**
   * 整文件写入，用于新建文件或短小文件；改现有大文件优先补丁化（code-editing.md §2）。
   */
  async writeWhole(
    absolutePath: string,
    content: string,
    options?: { maxBytes?: number },
  ): Promise<EditOutcome> {
    const resolved = path.resolve(absolutePath)
    const exists = await fileExists(resolved)

    if (exists) {
      await this.assertReadAndFresh(resolved)
      const before = await fs.readFile(resolved, 'utf8')
      if ((options?.maxBytes ?? 64 * 1024) < before.length) {
        throw new AppError(
          'PATCH_CONFLICT',
          `Refusing to rewrite ${resolved} wholesale (${before.length} bytes). Use edit_file with search/replace instead.`,
        )
      }
      const { additions, deletions } = countLineDelta(before, content, 1)
      return {
        path: resolved,
        content,
        baseHash: contentHash(before),
        newHash: contentHash(content),
        matches: 1,
        additions,
        deletions,
      }
    }

    // 新建文件无需先读
    return {
      path: resolved,
      content,
      baseHash: '',
      newHash: contentHash(content),
      matches: 0,
      additions: countLines(content),
      deletions: 0,
    }
  }

  /** 写盘前检查：已读过且 mtime 未变。 */
  private async assertReadAndFresh(resolved: string): Promise<void> {
    const record = this.readTable.get(resolved)
    if (!record) {
      throw new AppError(
        'READ_BEFORE_EDIT',
        `Please read ${resolved} before editing it. This guarantees the edit is based on current content, not stale memory.`,
      )
    }
    const stat = await fs.stat(resolved)
    if (Math.floor(stat.mtimeMs) !== Math.floor(record.mtimeMs)) {
      throw new AppError(
        'MTIME_CHANGED',
        `${resolved} changed on disk after you read it (mtime ${record.mtimeMs} → ${stat.mtimeMs}). ` +
          'Re-read the file and redo the edit; refusing to overwrite external changes.',
        { details: { path: resolved, expectedMtime: record.mtimeMs, actualMtime: stat.mtimeMs } },
      )
    }
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export function countLines(text: string): number {
  if (text.length === 0) return 0
  // 末尾换行不计作一行：`"a\n"` 是 1 行。
  const withoutTrailingNewline = text.endsWith('\n') ? text.slice(0, -1) : text
  if (withoutTrailingNewline.length === 0) return 1
  return withoutTrailingNewline.split('\n').length
}

function countLineDelta(
  oldString: string,
  newString: string,
  occurrences: number,
): { additions: number; deletions: number } {
  const deletions = countLines(oldString) * occurrences
  const additions = countLines(newString) * occurrences
  return { additions, deletions }
}

/* ------------------------------------------------------------------ *
 * 结构化配置保护（code-editing.md §2.1）
 * ------------------------------------------------------------------ */

/**
 * 对 JSON 类配置文件，编辑后做一次格式校验，避免把配置写坏。
 */
export function validateStructuredFile(
  filePath: string,
  content: string,
): { ok: true } | { ok: false; error: string } {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
    // jsonc 允许注释：先剥注释再 JSON.parse
    const stripped = stripJsonComments(content)
    try {
      JSON.parse(stripped)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `Edited file is not valid JSON: ${String(err)}` }
    }
  }
  return { ok: true }
}

export function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === undefined) break
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      i -= 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out
}
