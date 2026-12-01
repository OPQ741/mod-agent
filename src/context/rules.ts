/**
 * 规则文件加载（context-engineering.md §2.1 / data-and-events.md §4.1）。
 *
 * 三条语义：
 * 1. **拼接而非覆盖**：从根到当前目录逐级拼接，越靠近被编辑文件的越**靠后**读。
 *    模型最后读到的印象最深，就近优先级由此而来。
 * 2. **AGENTS.md 是第一公民**（开放标准，6 万+ 项目采用，Linux 基金会托管），
 *    不自创私有文件；CLAUDE.md 作为兼容读取。
 * 3. `@import` 递归深度硬上限 4 —— 防止循环引用把上下文吃光。
 */

import { constants as fsConstants, promises as fs } from "node:fs"
import path from "node:path"
import { contentHash } from "../shared/hash.js"
import { stripInvisibleCharacters } from "../shared/sanitize.js"
import { estimateTokens } from "../shared/tokens.js"

export const RULE_FILE_NAMES: ReadonlyArray<string> = ["AGENTS.md", "CLAUDE.md"]
const MAX_IMPORT_DEPTH = 4

export interface LoadedRuleFile {
  path: string
  sha256: string
  /** 距离工作区根的层级，越大越靠近被编辑文件（拼接时排在后面）。 */
  depth: number
  content: string
}

export interface RulesBundle {
  files: LoadedRuleFile[]
  /** 按顺序拼接后的正文（根在前，就近在后）。 */
  combined: string
  /** Optional user-managed persistent notes from .mod/MEMORY.md. */
  memory?: LoadedRuleFile
}

/**
 * 规则文件发现和导入使用统一的工作区边界。
 *
 * 返回顺序：**根在前、就近在后**。这条顺序是就近覆盖语义的实现方式，
 * 不是"近处覆盖远处"的覆盖逻辑 —— 全部内容都会进入上下文。
 */
const MAX_IMPORT_FILE_BYTES = 512 * 1024
const MAX_IMPORT_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_IMPORT_FILES = 128
const MAX_IMPORT_TOKENS = 100_000

interface ImportBudget {
  filesRead: number
  bytesRead: number
  tokensRead: number
}

type RuleFileRead =
  | { status: "ok"; path: string; content: string; bytes: number }
  | { status: "outside" | "missing" | "not-file" | "too-large" }

function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  )
}

function isSymlinkLoop(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ELOOP"
  )
}

function createImportBudget(): ImportBudget {
  return { filesRead: 0, bytesRead: 0, tokensRead: 0 }
}

/**
 * Read a rule file only after checking both its lexical and canonical path.
 * realpath prevents a symlink inside the workspace from exposing an outside file.
 */
async function readRuleFile(
  workspaceRoot: string,
  target: string,
  maxBytes = MAX_IMPORT_FILE_BYTES,
): Promise<RuleFileRead> {
  const absolute = path.resolve(target)
  if (!isPathInside(workspaceRoot, absolute)) return { status: "outside" }

  let realPath: string
  try {
    realPath = await fs.realpath(absolute)
  } catch {
    return { status: "missing" }
  }
  if (!isPathInside(workspaceRoot, realPath)) return { status: "outside" }

  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    const flags = fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW)
    handle = await fs.open(realPath, flags)
    const openedStat = await handle.stat()
    if (!openedStat.isFile()) return { status: "not-file" }
    if (openedStat.size > maxBytes) return { status: "too-large" }

    // Compare the opened descriptor with the current canonical path. Reading is
    // performed through the descriptor, so a later path swap cannot redirect it.
    const currentPath = await fs.realpath(realPath)
    if (!isPathInside(workspaceRoot, currentPath)) return { status: "outside" }
    const currentStat = await fs.stat(currentPath)
    if (openedStat.dev !== currentStat.dev || openedStat.ino !== currentStat.ino) {
      return { status: "missing" }
    }

    const content = await handle.readFile("utf8")
    return {
      status: "ok",
      path: currentPath,
      content,
      bytes: Buffer.byteLength(content, "utf8"),
    }
  } catch (error) {
    if (isSymlinkLoop(error)) return { status: "outside" }
    return { status: "missing" }
  } finally {
    await handle?.close()
  }
}

/**
 * Collect rule files from workspace root to target directory.
 * Rule files reached through symlinks are accepted only when their real path
 * remains inside the workspace.
 */
export async function collectRuleFiles(
  workspaceRoot: string,
  targetDir: string = workspaceRoot,
): Promise<LoadedRuleFile[]> {
  const lexicalRoot = path.resolve(workspaceRoot)
  const lexicalTarget = path.resolve(targetDir)
  if (!isPathInside(lexicalRoot, lexicalTarget)) {
    throw new Error("Target " + lexicalTarget + " is outside workspace root " + lexicalRoot)
  }

  const root = await fs.realpath(lexicalRoot)
  const target = await fs.realpath(lexicalTarget)
  if (!isPathInside(root, target)) {
    throw new Error("Target " + target + " is outside workspace root " + root)
  }

  const relative = path.relative(root, target)
  const dirs: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  let current = root
  const segments = relative.length === 0 ? [] : relative.split(path.sep)
  segments.forEach((segment, index) => {
    current = path.join(current, segment)
    dirs.push({ dir: current, depth: index + 1 })
  })

  const found: LoadedRuleFile[] = []
  for (const { dir, depth } of dirs) {
    for (const name of RULE_FILE_NAMES) {
      const result = await readRuleFile(root, path.join(dir, name))
      if (result.status !== "ok") continue
      const cleaned = stripInvisibleCharacters(result.content)
      found.push({
        path: result.path,
        sha256: contentHash(cleaned.text),
        depth,
        content: cleaned.text,
      })
      break
    }
  }
  return found.sort((a, b) => a.depth - b.depth)
}

export async function bundleRules(workspaceRoot: string, targetDir?: string): Promise<RulesBundle> {
  const root = await fs.realpath(workspaceRoot)
  const target = targetDir ? await fs.realpath(targetDir) : root
  const files = await collectRuleFiles(root, target)
  const budget = createImportBudget()
  const expanded: LoadedRuleFile[] = []
  for (const file of files) {
    const expandedContent = await expandImportsWithBudget(
      file.content,
      file.path,
      0,
      new Set([file.path]),
      root,
      budget,
    )
    expanded.push({ ...file, content: expandedContent })
  }
  const combined = expanded
    .map(
      (file) => `<project-rules source="${file.path}">\n${file.content.trim()}\n</project-rules>`,
    )
    .join("\n\n")

  // Memory is user-managed knowledge, not a rule file. Keep it separate so the
  // prompt can label its lower trust level and tell the model to verify stale facts.
  const memoryResult = await readRuleFile(root, path.join(root, ".mod", "MEMORY.md"), 16 * 1024)
  const cleanedMemory =
    memoryResult.status === "ok" ? stripInvisibleCharacters(memoryResult.content) : undefined
  const memory =
    memoryResult.status === "ok" && cleanedMemory
      ? {
          path: memoryResult.path,
          sha256: contentHash(cleanedMemory.text),
          depth: -1,
          content: cleanedMemory.text,
        }
      : undefined

  return { files: expanded, combined, ...(memory ? { memory } : {}) }
}

/**
 * Expand @import paths relative to the importing file. Every import is confined
 * to workspaceRoot. Without an explicit root, only the containing directory is
 * allowed; bundleRules supplies the full workspace root.
 */
export async function expandImports(
  content: string,
  containingFile: string,
  depth = 0,
  visited: ReadonlySet<string> = new Set(),
  workspaceRoot: string = path.dirname(containingFile),
): Promise<string> {
  return expandImportsWithBudget(
    content,
    containingFile,
    depth,
    visited,
    workspaceRoot,
    createImportBudget(),
  )
}

async function expandImportsWithBudget(
  content: string,
  containingFile: string,
  depth: number,
  visited: ReadonlySet<string>,
  workspaceRoot: string,
  budget: ImportBudget,
): Promise<string> {
  if (depth >= MAX_IMPORT_DEPTH) {
    return content + "\n\n<!-- import depth limit (" + MAX_IMPORT_DEPTH + ") reached -->"
  }

  const root = await fs.realpath(workspaceRoot)
  const containingPath = path.resolve(containingFile)
  if (!isPathInside(root, containingPath)) {
    throw new Error("Rules file " + containingPath + " is outside workspace root " + root)
  }

  const lines = content.split("\n")
  const out: string[] = []
  const containingDir = path.dirname(containingPath)
  const seen = new Set(visited)

  for (const line of lines) {
    const match = /^@import\s+(\S+)\s*$/.exec(line.trim())
    if (!match?.[1]) {
      out.push(line)
      continue
    }

    const rawTarget = match[1].replace(/\\(?=\s)/g, " ")
    const target = path.resolve(containingDir, rawTarget)
    if (!isPathInside(root, target)) {
      out.push("<!-- import outside workspace: " + rawTarget + " -->")
      continue
    }

    if (budget.filesRead >= MAX_IMPORT_FILES) {
      out.push("<!-- import file limit (" + MAX_IMPORT_FILES + ") reached -->")
      continue
    }
    const remainingBytes = MAX_IMPORT_TOTAL_BYTES - budget.bytesRead
    if (remainingBytes <= 0 || budget.tokensRead >= MAX_IMPORT_TOKENS) {
      out.push("<!-- import content budget reached -->")
      continue
    }

    const imported = await readRuleFile(
      root,
      target,
      Math.min(MAX_IMPORT_FILE_BYTES, remainingBytes),
    )
    if (imported.status === "outside") {
      out.push("<!-- import outside workspace: " + rawTarget + " -->")
      continue
    }
    if (imported.status === "too-large") {
      out.push("<!-- import file or content budget reached: " + rawTarget + " -->")
      continue
    }
    if (imported.status !== "ok") {
      out.push("<!-- import not found or rejected: " + rawTarget + " -->")
      continue
    }
    if (seen.has(imported.path)) {
      out.push("<!-- circular import skipped: " + rawTarget + " -->")
      continue
    }

    const cleaned = stripInvisibleCharacters(imported.content).text
    const tokens = estimateTokens(cleaned)
    if (
      budget.bytesRead + imported.bytes > MAX_IMPORT_TOTAL_BYTES ||
      budget.tokensRead + tokens > MAX_IMPORT_TOKENS
    ) {
      out.push("<!-- import content budget reached -->")
      continue
    }

    budget.filesRead += 1
    budget.bytesRead += imported.bytes
    budget.tokensRead += tokens
    seen.add(imported.path)
    const expandedImport = await expandImportsWithBudget(
      cleaned,
      imported.path,
      depth + 1,
      seen,
      root,
      budget,
    )
    out.push(expandedImport)
  }
  return out.join("\n")
}

export { MAX_IMPORT_DEPTH }
