/**
 * Unified diff 的解析、应用与生成（`repo.apply_patch` 的纯逻辑层）。
 *
 * 行的表示：`splitLines` 去掉末尾换行产生的空哨兵，文件是否以换行结尾单独由
 * `\ No newline at end of file` 标记表达。这样既兼容 git 生成的标准 patch
 * （行尾换行不是内容的一部分），也兼容没有该标记的手写 patch。
 *
 * 职责边界：
 * - 解析只接受标准 unified diff（`---` / `+++` / `@@` / ` ` `+` `-` 行），
 *   重命名、二进制、删除文件一律拒绝，不给"看起来能跑"的半吊子支持；
 * - 应用按 hunk 的旧侧行号定位，允许在 `HUNK_SEARCH_RADIUS` 行内偏移搜索，
 *   任何一行上下文对不上都抛 `PATCH_CONFLICT`，绝不部分写入。
 */

import { AppError } from '../shared/errors'

export interface PatchHunkLine {
  type: 'context' | 'add' | 'remove'
  text: string
}

export interface PatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: PatchHunkLine[]
}

export interface ParsedFilePatch {
  /** 旧路径（已去掉 `a/` 前缀）；新建文件为 null（`--- /dev/null`）。 */
  oldPath: string | null
  /** 新路径（已去掉 `b/` 前缀）。删除文件（`+++ /dev/null`）在解析期直接拒绝。 */
  newPath: string
  hunks: PatchHunk[]
  /** `\ No newline at end of file` 对旧侧的声明；null 表示 patch 未声明。 */
  oldHasNewline: boolean | null
  /** `\ No newline at end of file` 对新侧的声明；null 表示 patch 未声明。 */
  newHasNewline: boolean | null
}

export interface ApplyFileOutcome {
  content: string
  additions: number
  deletions: number
  /** 命中位置相对 hunk 声明行号的最大偏移（行），供诊断。 */
  maxOffsetUsed: number
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u
const NO_NEWLINE_MARKER = '\\ No newline at end of file'
const DEFAULT_CONTEXT = 3
const HUNK_SEARCH_RADIUS = 200
const MAX_LCS_CELLS = 16_000_000

function throwParse(message: string): never {
  throw new AppError('PATCH_PARSE_ERROR', message)
}

/** 去掉末尾换行后的行数组：`"a\n"` → `["a"]`，`"a\n\n"` → `["a", ""]`。 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function clipLine(text: string): string {
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

function parseHeaderPath(header: string, prefix: 'a/' | 'b/'): string | null {
  const withoutTimestamp = header.split('\t')[0]?.trim() ?? ''
  if (withoutTimestamp === '/dev/null') return null
  if (withoutTimestamp.length === 0) throwParse(`Empty path in diff header: ${clipLine(header)}`)
  const unquoted =
    withoutTimestamp.startsWith('"') && withoutTimestamp.endsWith('"')
      ? withoutTimestamp.slice(1, -1)
      : withoutTimestamp
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted
}

/** 解析 unified diff 文本。任何不支持的形态都抛 `PATCH_PARSE_ERROR`。 */
export function parseUnifiedDiff(text: string): ParsedFilePatch[] {
  const normalized = text.replace(/\r\n/gu, '\n')
  const rawLines = normalized.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const files: ParsedFilePatch[] = []
  let index = 0
  while (index < rawLines.length) {
    const line = rawLines[index] ?? ''
    if (line.trim().length === 0) {
      index += 1
      continue
    }
    // git 扩展头：路径以 --- / +++ 为准，其余元数据直接跳过
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ')
    ) {
      index += 1
      continue
    }
    if (
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('copy from ') ||
      line.startsWith('copy to ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('Binary files ') ||
      line.startsWith('GIT binary patch')
    ) {
      throwParse(`Unsupported diff header: ${clipLine(line)}`)
    }
    if (!line.startsWith('--- ')) {
      throwParse(`Line ${index + 1}: expected "--- " file header, got: ${clipLine(line)}`)
    }
    const nextLine = rawLines[index + 1] ?? ''
    if (!nextLine.startsWith('+++ ')) {
      throwParse(
        `Line ${index + 2}: expected "+++ " after "--- " header, got: ${clipLine(nextLine)}`,
      )
    }
    const oldPath = parseHeaderPath(line.slice(4), 'a/')
    const newPath = parseHeaderPath(nextLine.slice(4), 'b/')
    if (newPath === null) {
      throwParse(
        `Deleting files via patch is not supported (+++ /dev/null for ${oldPath ?? 'unknown path'})`,
      )
    }
    index += 2

    const hunks: PatchHunk[] = []
    let oldHasNewline: boolean | null = null
    let newHasNewline: boolean | null = null
    while (index < rawLines.length && (rawLines[index] ?? '').startsWith('@@ ')) {
      const headerLine = rawLines[index] ?? ''
      const match = HUNK_HEADER_RE.exec(headerLine)
      if (!match) throwParse(`Line ${index + 1}: malformed hunk header: ${clipLine(headerLine)}`)
      const oldStart = Number(match[1])
      const oldLines = match[2] === undefined ? 1 : Number(match[2])
      const newStart = Number(match[3])
      const newLines = match[4] === undefined ? 1 : Number(match[4])
      index += 1

      const lines: PatchHunkLine[] = []
      while (index < rawLines.length) {
        const body = rawLines[index] ?? ''
        if (body.startsWith('@@ ') || body.startsWith('--- ') || body.startsWith('diff --git ')) {
          break
        }
        if (body.startsWith('\\')) {
          const previous = lines[lines.length - 1]
          if (!previous) {
            throwParse(`Line ${index + 1}: "${NO_NEWLINE_MARKER}" marker without a preceding line`)
          }
          if (previous.type === 'remove') oldHasNewline = false
          else if (previous.type === 'add') newHasNewline = false
          else {
            oldHasNewline = false
            newHasNewline = false
          }
          index += 1
          continue
        }
        const prefix = body[0]
        if (prefix !== ' ' && prefix !== '+' && prefix !== '-') break
        lines.push({
          type: prefix === ' ' ? 'context' : prefix === '+' ? 'add' : 'remove',
          text: body.slice(1),
        })
        index += 1
      }

      const oldCount = lines.filter((entry) => entry.type !== 'add').length
      const newCount = lines.filter((entry) => entry.type !== 'remove').length
      if (oldCount !== oldLines || newCount !== newLines) {
        throwParse(
          `Hunk at line ${index} declares -${oldLines}/+${newLines} lines but contains -${oldCount}/+${newCount}`,
        )
      }
      hunks.push({ oldStart, oldLines, newStart, newLines, lines })
    }

    if (hunks.length === 0) throwParse(`File patch for ${newPath} has no hunks`)
    files.push({ oldPath, newPath, hunks, oldHasNewline, newHasNewline })
  }

  if (files.length === 0) throwParse('Patch contains no file diffs')
  return files
}

function findHunkPosition(
  lines: readonly string[],
  sequence: readonly string[],
  expected: number,
  radius: number,
): number {
  if (sequence.length === 0) return Math.max(0, Math.min(expected, lines.length))
  const matchesAt = (position: number): boolean => {
    if (position < 0 || position + sequence.length > lines.length) return false
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (lines[position + offset] !== sequence[offset]) return false
    }
    return true
  }
  if (matchesAt(expected)) return expected
  for (let offset = 1; offset <= radius; offset += 1) {
    if (matchesAt(expected - offset)) return expected - offset
    if (matchesAt(expected + offset)) return expected + offset
  }
  return -1
}

/**
 * 把单个文件的 patch 应用到 `original` 上。
 *
 * `original` 为 null 表示新建文件（`--- /dev/null`）。所有 hunk 先全部匹配、后统一产出，
 * 任何一处不匹配都抛 `PATCH_CONFLICT`，不会留下半应用的内容。
 */
export function applyFilePatch(
  original: string | null,
  patch: ParsedFilePatch,
  options?: { searchRadius?: number },
): ApplyFileOutcome {
  const radius = options?.searchRadius ?? HUNK_SEARCH_RADIUS

  if (patch.oldPath === null) {
    if (original !== null && original.length > 0) {
      throw new AppError(
        'PATCH_CONFLICT',
        `${patch.newPath} already exists; a new-file patch cannot overwrite it. Use a regular patch.`,
      )
    }
    const added: string[] = []
    for (const hunk of patch.hunks) {
      for (const line of hunk.lines) {
        if (line.type !== 'add') {
          throw new AppError(
            'PATCH_CONFLICT',
            `New-file patch for ${patch.newPath} must contain only added lines`,
          )
        }
        added.push(line.text)
      }
    }
    const newline = patch.newHasNewline ?? true
    const content = added.length === 0 ? '' : `${added.join('\n')}${newline ? '\n' : ''}`
    return { content, additions: added.length, deletions: 0, maxOffsetUsed: 0 }
  }

  if (original === null) {
    throw new AppError(
      'PATCH_CONFLICT',
      `${patch.newPath} does not exist; use "--- /dev/null" for a new-file patch`,
    )
  }

  const originalLines = splitLines(original)
  const hadTrailingNewline = original.endsWith('\n')
  const out: string[] = []
  let cursor = 0
  let additions = 0
  let deletions = 0
  let maxOffsetUsed = 0
  /** 是否有 hunk 覆盖到原文件最后一行（或追加在末尾）：决定无标记时新侧是否有末尾换行。 */
  let touchedEof = false

  for (const [hunkIndex, hunk] of patch.hunks.entries()) {
    const oldSequence = hunk.lines.filter((line) => line.type !== 'add').map((line) => line.text)
    // 旧侧长度 0 的 hunk 表示纯插入：oldStart 是插入点之前的行数（0 基下标）
    const rawExpected = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1
    const expected = Math.max(0, Math.min(rawExpected, originalLines.length))
    const found = findHunkPosition(originalLines, oldSequence, expected, radius)
    if (found === -1) {
      throw new AppError(
        'PATCH_CONFLICT',
        `Hunk #${hunkIndex + 1} does not match ${patch.newPath} near line ${hunk.oldStart}: ` +
          'the context lines changed or the file is stale. Re-read the file and regenerate the patch.',
        { details: { path: patch.newPath, hunk: hunkIndex + 1, expectedLine: hunk.oldStart } },
      )
    }
    if (found < cursor) {
      throw new AppError(
        'PATCH_CONFLICT',
        `Hunk #${hunkIndex + 1} overlaps an earlier hunk in ${patch.newPath}`,
        { details: { path: patch.newPath, hunk: hunkIndex + 1 } },
      )
    }
    maxOffsetUsed = Math.max(maxOffsetUsed, Math.abs(found - expected))
    if (found + oldSequence.length >= originalLines.length) touchedEof = true

    out.push(...originalLines.slice(cursor, found))
    let position = found
    for (const line of hunk.lines) {
      if (line.type === 'add') {
        out.push(line.text)
        additions += 1
        continue
      }
      if (originalLines[position] !== line.text) {
        throw new AppError(
          'PATCH_CONFLICT',
          `Hunk #${hunkIndex + 1} context mismatch in ${patch.newPath} at line ${position + 1}`,
          { details: { path: patch.newPath, hunk: hunkIndex + 1, line: position + 1 } },
        )
      }
      if (line.type === 'context') out.push(line.text)
      else deletions += 1
      position += 1
    }
    cursor = position
  }

  out.push(...originalLines.slice(cursor))
  // 标准 unified diff 语义：新侧行尾没有 `\ No newline` 标记即表示以换行结尾；
  // patch 完全没声明、且没动到原文件末尾时，保持原文件的末尾换行状态。
  const newline = patch.newHasNewline ?? (touchedEof || hadTrailingNewline || original.length === 0)
  const content = out.length === 0 ? '' : `${out.join('\n')}${newline ? '\n' : ''}`
  return { content, additions, deletions, maxOffsetUsed }
}

/* ------------------------------------------------------------------ *
 * 生成：标准 unified diff
 * ------------------------------------------------------------------ */

type LineOp = {
  type: 'equal' | 'add' | 'remove'
  text: string
  /** 旧侧 0 基行号；add 为 -1。 */
  oldIndex: number
  /** 新侧 0 基行号；remove 为 -1。 */
  newIndex: number
}

function lineOps(before: readonly string[], after: readonly string[]): LineOp[] {
  const n = before.length
  const m = after.length
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...before.map((text, index): LineOp => ({
        type: 'remove',
        text,
        oldIndex: index,
        newIndex: -1,
      })),
      ...after.map((text, index): LineOp => ({ type: 'add', text, oldIndex: -1, newIndex: index })),
    ]
  }
  const width = m + 1
  const dp = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        before[i] === after[j]
          ? (dp[(i + 1) * width + (j + 1)] ?? 0) + 1
          : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + (j + 1)] ?? 0)
    }
  }
  const ops: LineOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ type: 'equal', text: before[i] ?? '', oldIndex: i, newIndex: j })
      i += 1
      j += 1
    } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + (j + 1)] ?? 0)) {
      ops.push({ type: 'remove', text: before[i] ?? '', oldIndex: i, newIndex: -1 })
      i += 1
    } else {
      ops.push({ type: 'add', text: after[j] ?? '', oldIndex: -1, newIndex: j })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ type: 'remove', text: before[i] ?? '', oldIndex: i, newIndex: -1 })
    i += 1
  }
  while (j < m) {
    ops.push({ type: 'add', text: after[j] ?? '', oldIndex: -1, newIndex: j })
    j += 1
  }
  return ops
}

/**
 * 生成标准 unified diff 文本。`before` 为 null 表示新建文件（输出 `--- /dev/null`）。
 * 内容没有变化时返回空串。
 */
export function createFilePatch(relPath: string, before: string | null, after: string): string {
  const oldLines = before === null ? [] : splitLines(before)
  const newLines = splitLines(after)
  const oldEndsNewline = before === null || before.length === 0 ? true : before.endsWith('\n')
  const newEndsNewline = after.length === 0 ? true : after.endsWith('\n')
  const ops = lineOps(oldLines, newLines)
  if (ops.every((op) => op.type === 'equal')) return ''

  const oldLineAt: number[] = []
  const newLineAt: number[] = []
  let oldLine = 1
  let newLine = 1
  for (const op of ops) {
    oldLineAt.push(oldLine)
    newLineAt.push(newLine)
    if (op.type !== 'add') oldLine += 1
    if (op.type !== 'remove') newLine += 1
  }

  const changed: number[] = []
  ops.forEach((op, index) => {
    if (op.type !== 'equal') changed.push(index)
  })
  const ranges: Array<[number, number]> = []
  for (const index of changed) {
    const start = Math.max(0, index - DEFAULT_CONTEXT)
    const end = Math.min(ops.length - 1, index + DEFAULT_CONTEXT)
    const last = ranges[ranges.length - 1]
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else ranges.push([start, end])
  }

  const lines: string[] = [
    `--- ${before === null ? '/dev/null' : `a/${relPath}`}`,
    `+++ b/${relPath}`,
  ]
  for (const [start, end] of ranges) {
    let oldCount = 0
    let newCount = 0
    for (let index = start; index <= end; index += 1) {
      const op = ops[index]
      if (!op) continue
      if (op.type !== 'add') oldCount += 1
      if (op.type !== 'remove') newCount += 1
    }
    const oldStart = oldCount === 0 ? (oldLineAt[start] ?? 1) - 1 : (oldLineAt[start] ?? 1)
    const newStart = newCount === 0 ? (newLineAt[start] ?? 1) - 1 : (newLineAt[start] ?? 1)
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let index = start; index <= end; index += 1) {
      const op = ops[index]
      if (!op) continue
      const prefix = op.type === 'equal' ? ' ' : op.type === 'add' ? '+' : '-'
      lines.push(`${prefix}${op.text}`)
      const lastOld = op.type !== 'add' && op.oldIndex === oldLines.length - 1
      const lastNew = op.type !== 'remove' && op.newIndex === newLines.length - 1
      const missingOld = lastOld && oldCount > 0 && oldLines.length > 0 && oldEndsNewline === false
      const missingNew = lastNew && newCount > 0 && newLines.length > 0 && newEndsNewline === false
      if (missingOld || missingNew) lines.push(`\\ No newline at end of file`)
    }
  }
  return `${lines.join('\n')}\n`
}
