/**
 * 仓库类内置工具（tools-and-extensions.md §1 / context-engineering.md §1.1）。
 *
 * ACI 纪律（SWE-agent 实证，直接决定模型表现）：
 * - **强制绝对路径**：Anthropic 实测改成强制绝对路径后，模型再没犯过相对路径错误；
 * - **文件查看器每轮只显示有限行**，带行号与省略标记，告知上下各省略了多少行；
 * - **全目录搜索只列文件名与命中计数**，给更多上下文反而让模型困惑；结果超阈值
 *   就要求收窄查询，而不是硬塞；
 * - **空输出也要有固定说法**，沉默是歧义的。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import type { AgentTool, ToolExecutionContext } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import { isRecord, numberField, stringField } from '../../shared/guards'
import { contentHash } from '../../shared/hash'
import { clipLines, estimateTokens } from '../../shared/tokens'
import { EMPTY_OUTPUT_NOTICE, withEmptyNotice } from '../executor'
import type { PathGuard } from '../../policy/pathguard'
import { probeRipgrep, searchWithRipgrep } from './ripgrep'

/** 跨平台绝对路径校验（Windows 是 `C:\...`，POSIX 是 `/...`）。 */
const AbsolutePath = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value), {
    message: 'path must be an absolute path (relative paths are never accepted)',
  })

export interface RepoToolContext {
  pathGuard: PathGuard
  /** 排除目录。 */
  excludeDirs: readonly string[]
}

/* ------------------------------------------------------------------ *
 * repo.list_files
 * ------------------------------------------------------------------ */

const ListFilesInputSchema = z.object({
  path: AbsolutePath,
  /** 递归深度上限，防止大仓库把上下文撑爆。 */
  maxDepth: z.number().int().min(1).max(10).default(3),
  /** glob 后缀过滤，如 ".ts"。 */
  extension: z.string().optional(),
  limit: z.number().int().positive().max(500).default(200),
})
export type ListFilesInput = z.infer<typeof ListFilesInputSchema>

export function createListFilesTool(deps: RepoToolContext): AgentTool<ListFilesInput> {
  return {
    name: 'repo.list_files',
    description:
      'List files under an absolute directory inside the authorized workspace. Returns relative paths and sizes only — no file contents. Use repo.read_file to read a specific file.',
    inputSchema: ListFilesInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 10_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    policyPaths: (input) => [input.path],
    async execute(input, _ctx: ToolExecutionContext) {
      const root = await deps.pathGuard.assertReadable(input.path)
      const scan = await walk(root, input.maxDepth, deps.excludeDirs)
      const entries = scan.entries
      const filtered = entries
        .filter((entry) =>
          input.extension ? entry.rel.toLowerCase().endsWith(input.extension.toLowerCase()) : true,
        )
        .slice(0, input.limit)

      if (filtered.length === 0) return { root, files: [], note: EMPTY_OUTPUT_NOTICE }
      return {
        root,
        returned: filtered.length,
        truncated: scan.truncated || entries.length > filtered.length,
        totalFound: entries.length,
        files: filtered.map((entry) => ({ path: entry.rel, bytes: entry.bytes })),
        ...(scan.truncated || entries.length > filtered.length
          ? {
              hint: scan.truncated
                ? `Scan stopped at the directory/file safety limit. Showing ${filtered.length} of at least ${entries.length}; narrow the directory or add an extension filter.`
                : `Showing ${filtered.length} of ${entries.length}. Narrow the directory or add an extension filter.`,
            }
          : {}),
      }
    },
  }
}

interface WalkEntry {
  rel: string
  bytes: number
}

interface WalkLimits {
  maxFiles?: number
  maxDirectories?: number
}

interface WalkResult {
  entries: WalkEntry[]
  truncated: boolean
}

async function walk(
  root: string,
  maxDepth: number,
  excludeDirs: readonly string[],
  limits: WalkLimits = {},
): Promise<WalkResult> {
  // Directory enumeration is bounded even for list_files callers that do not pass custom limits.
  const maxFiles = limits.maxFiles ?? 10_000
  const maxDirectories = limits.maxDirectories ?? 2_000
  const out: WalkEntry[] = []
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  let directoriesVisited = 0
  let truncated = false

  walkLoop: while (stack.length > 0) {
    const current = stack.pop()
    if (!current) break
    if (current.depth > maxDepth) continue
    if (directoriesVisited >= maxDirectories) {
      truncated = true
      break
    }
    directoriesVisited += 1

    let dirents
    try {
      dirents = await fs.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of dirents) {
      const full = path.join(current.dir, dirent.name)
      const rel = path.relative(root, full).split(path.sep).join('/')
      if (dirent.isDirectory()) {
        if (excludeDirs.includes(dirent.name)) continue
        stack.push({ dir: full, depth: current.depth + 1 })
        continue
      }
      if (!dirent.isFile()) continue
      if (out.length >= maxFiles) {
        truncated = true
        break walkLoop
      }
      try {
        const stat = await fs.stat(full)
        out.push({ rel, bytes: stat.size })
      } catch {
        out.push({ rel, bytes: 0 })
      }
    }
  }
  return {
    entries: out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)),
    truncated,
  }
}

/* ------------------------------------------------------------------ *
 * repo.read_file
 * ------------------------------------------------------------------ */

const ReadFileInputSchema = z.object({
  path: AbsolutePath,
  /** 起始行（1-based）。 */
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(2_000).default(200),
  /** 显式覆盖 256KB 硬顶（Claude Code 的 allow_large 语义）。 */
  allowLarge: z.boolean().default(false),
})
export type ReadFileInput = z.infer<typeof ReadFileInputSchema>

export function createReadFileTool(
  deps: RepoToolContext,
  limits: { maxBytes: number; maxOutputTokens: number },
): AgentTool<ReadFileInput> {
  return {
    name: 'repo.read_file',
    description:
      'Read a text file inside the authorized workspace. Requires an absolute path. Returns numbered lines with a pagination window; use offset/limit to page through large files.',
    inputSchema: ReadFileInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 10_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    policyPaths: (input) => [input.path],
    async execute(input, ctx: ToolExecutionContext) {
      const resolved = await deps.pathGuard.assertReadable(input.path)

      let stat
      try {
        stat = await fs.stat(resolved)
      } catch {
        throw new AppError('TOOL_FAILED', `File not found or not readable: ${resolved}`)
      }
      if (stat.isDirectory()) {
        throw new AppError(
          'TOOL_FAILED',
          `${resolved} is a directory. Use repo.list_files instead.`,
        )
      }

      const maxBytes = limits.maxBytes
      if (stat.size > maxBytes && !input.allowLarge) {
        throw new AppError(
          'FILE_TOO_LARGE',
          `File is ${stat.size} bytes, over the ${maxBytes} byte limit. ` +
            'Pass allowLarge:true to read it anyway, or use offset+limit to read a slice.',
        )
      }

      const raw = await fs.readFile(resolved)
      if (looksBinaryBuffer(raw)) {
        throw new AppError(
          'TOOL_FAILED',
          `${resolved} looks like a binary file (${stat.size} bytes). Binary files are never sent to the model.`,
        )
      }

      const content = raw.toString('utf8')
      /**
       * 只记到 `ctx`：它是**当前任务**的编辑会话。
       *
       * 这里曾经还写一份 runtime 级的已读表，于是已读记录跨任务共享 ——
       * 任务 B 没读过的文件，只要任务 A 读过就能直接改。
       */
      ctx.trackRead(resolved, stat.mtimeMs, content)

      const lines = content.split('\n')
      const window = clipLines(lines, input.offset, input.limit)
      const rendered = window.lines
        .map((line, index) => `${String(window.startLine + index).padStart(6)} | ${line}`)
        .join('\n')

      let text = rendered
      let truncated = window.omittedAfter > 0 || window.omittedBefore > 0
      if (estimateTokens(text) > limits.maxOutputTokens) {
        // 窗口本身也超预算：按 token 再裁一次
        const keep = Math.max(10, Math.floor(input.limit / 2))
        const smaller = clipLines(lines, input.offset, keep)
        text = smaller.lines
          .map((line, index) => `${String(smaller.startLine + index).padStart(6)} | ${line}`)
          .join('\n')
        truncated = true
      }

      return {
        path: resolved,
        bytes: stat.size,
        sha256: contentHash(content),
        totalLines: lines.length,
        startLine: window.startLine,
        endLine: window.endLine,
        omittedBefore: window.omittedBefore,
        omittedAfter: window.omittedAfter,
        truncated,
        content: withEmptyNotice(text),
        ...(window.omittedAfter > 0
          ? {
              hint: `${window.omittedAfter} more lines below. Use offset=${window.endLine} to continue.`,
            }
          : {}),
      }
    },
  }
}

function looksBinaryBuffer(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096))
  for (const byte of sample) {
    if (byte === 0) return true
  }
  return false
}

/* ------------------------------------------------------------------ *
 * repo.search_text
 * ------------------------------------------------------------------ */

const MAX_SEARCH_PATTERN_LENGTH = 256
const MAX_SEARCH_FILES = 500
const MAX_SEARCH_DIRECTORIES = 2_000
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024
const MAX_SEARCH_TOTAL_BYTES = 8 * 1024 * 1024
const SEARCH_WORKER_TIMEOUT_MS = 1_500

const SearchTextInputSchema = z.object({
  pattern: z.string().min(1).max(MAX_SEARCH_PATTERN_LENGTH),
  path: AbsolutePath.optional(),
  /** 文件名后缀过滤。 */
  extension: z.string().optional(),
  /** 是否返回匹配行内容。默认只给文件与命中计数（ACI 纪律）。 */
  withLines: z.boolean().default(false),
  maxResults: z.number().int().positive().max(500).default(50),
  caseSensitive: z.boolean().default(true),
})
export type SearchTextInput = z.infer<typeof SearchTextInputSchema>

interface SearchFile {
  file: string
  content: string
}

interface SearchHit {
  file: string
  count: number
  lines: string[]
}

interface SearchWorkerResponse {
  hits: SearchHit[]
  capped: boolean
  error?: string
}

/**
 * Worker 是本仓库自己的代码，但消息一旦跨线程就是 `unknown`。
 * 逐字段校验一遍，比写一句 "形状由 worker 保证" 的断言更经得起以后改动。
 */
function toSearchResponse(message: unknown): SearchWorkerResponse | undefined {
  if (!isRecord(message)) return undefined
  const error = stringField(message, 'error')
  if (error !== undefined) return { hits: [], capped: false, error }
  const capped = message['capped']
  const rawHits = message['hits']
  if (typeof capped !== 'boolean' || !Array.isArray(rawHits)) return undefined
  const hits: SearchHit[] = []
  for (const raw of rawHits) {
    if (!isRecord(raw)) return undefined
    const file = stringField(raw, 'file')
    const count = numberField(raw, 'count')
    const lines = raw['lines']
    if (file === undefined || count === undefined || !Array.isArray(lines)) return undefined
    if (!lines.every((line): line is string => typeof line === 'string')) return undefined
    hits.push({ file, count, lines })
  }
  return { hits, capped }
}

/**
 * RegExp 执行放到独立 Worker：Promise timeout 无法中断主线程里的同步正则匹配。
 * Pattern 通过 workerData 传递，不拼进 Worker 源码，避免代码注入。
 */
const SEARCH_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
try {
  const regex = new RegExp(workerData.pattern, workerData.flags);
  const hits = [];
  let capped = false;
  for (const file of workerData.files) {
    const lines = file.content.split("\n");
    const matchedLines = [];
    let count = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      regex.lastIndex = 0;
      if (!regex.test(line)) continue;
      count += 1;
      if (workerData.withLines && matchedLines.length < 20) {
        matchedLines.push(String(index + 1) + ": " + line.trim().slice(0, 200));
      }
    }
    if (count > 0) {
      hits.push({ file: file.file, count, lines: matchedLines });
      if (hits.length >= workerData.maxResults) {
        capped = true;
        break;
      }
    }
  }
  parentPort.postMessage({ hits, capped });
} catch (error) {
  parentPort.postMessage({ hits: [], capped: false, error: error instanceof Error ? error.message : String(error) });
}
parentPort.close();
`

function searchInWorker(
  files: SearchFile[],
  options: { pattern: string; flags: string; withLines: boolean; maxResults: number },
): Promise<SearchWorkerResponse> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SEARCH_WORKER_SOURCE, {
      eval: true,
      workerData: { ...options, files },
    })
    let settled = false
    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new AppError(
            'TOOL_FAILED',
            `Regular expression search exceeded the ${SEARCH_WORKER_TIMEOUT_MS}ms CPU time limit and was stopped. Use a simpler pattern or a narrower search scope.`,
          ),
        ),
      )
    }, SEARCH_WORKER_TIMEOUT_MS)

    function finish(action: () => void): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      action()
      void worker.terminate()
    }

    worker.once('message', (message: unknown) => {
      const response = toSearchResponse(message)
      if (!response) {
        finish(() =>
          reject(new AppError('TOOL_FAILED', 'Search worker returned an invalid result')),
        )
        return
      }
      if (response.error) {
        finish(() =>
          reject(new AppError('INVALID_INPUT', `Invalid search pattern: ${response.error}`)),
        )
        return
      }
      finish(() => resolve(response))
    })
    worker.once('error', (error) => {
      finish(() => reject(new AppError('TOOL_FAILED', `Search worker failed: ${error.message}`)))
    })
    worker.once('exit', (code) => {
      if (!settled) {
        finish(() =>
          reject(
            new AppError('TOOL_FAILED', `Search worker exited before returning a result (${code})`),
          ),
        )
      }
    })
  })
}

export function createSearchTextTool(deps: RepoToolContext): AgentTool<SearchTextInput> {
  // rg 探测结果按工具实例缓存：一次任务只探一次，探测失败也不再重试。
  let ripgrepUsable: boolean | undefined

  async function canUseRipgrep(root: string, ctx: ToolExecutionContext): Promise<boolean> {
    if (process.env.MOD_AGENT_DISABLE_RIPGREP === '1') return false
    if (ripgrepUsable === undefined) ripgrepUsable = await probeRipgrep(ctx.runCommand, root)
    return ripgrepUsable
  }

  return {
    name: 'repo.search_text',
    description:
      'Search for a regular expression inside the authorized workspace. Uses ripgrep when available (respects .gitignore, skips binaries); otherwise falls back to a bounded in-process scan whose matching runs in a time-limited Worker so a pathological pattern cannot block the agent event loop. Either way the search is bounded by pattern length, file count and per-file bytes. By default returns only file paths with hit counts; pass withLines:true to see matching lines.',
    inputSchema: SearchTextInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 30_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    policyPaths: (input) => (input.path ? [input.path] : [deps.pathGuard.root]),
    async execute(input, ctx: ToolExecutionContext) {
      const root = input.path
        ? await deps.pathGuard.assertReadable(input.path)
        : deps.pathGuard.root
      if (input.pattern.length > MAX_SEARCH_PATTERN_LENGTH) {
        throw new AppError(
          'INVALID_INPUT',
          `Search pattern exceeds the ${MAX_SEARCH_PATTERN_LENGTH}-character limit.`,
        )
      }

      const flags = input.caseSensitive ? 'g' : 'gi'
      try {
        // Compile only to validate syntax. Actual matching is isolated in the Worker below.
        new RegExp(input.pattern, flags)
      } catch (err) {
        throw new AppError('INVALID_INPUT', `Invalid search pattern: ${String(err)}`)
      }

      const cap = Math.min(input.maxResults, 50)

      // 优先走 rg（ADR 2026-12-10 决策 2）。返回 undefined 表示这条路不可用，
      // 继续走下面的内置扫描——两条路的结果形状必须一致。
      if (await canUseRipgrep(root, ctx)) {
        const accelerated = await searchWithRipgrep({
          runCommand: ctx.runCommand,
          root,
          pattern: input.pattern,
          caseSensitive: input.caseSensitive,
          ...(input.extension ? { extension: input.extension } : {}),
          excludeDirs: deps.excludeDirs,
          maxResults: cap,
          withLines: input.withLines,
        })
        if (accelerated) {
          const engine = 'ripgrep'
          if (accelerated.capped) {
            return {
              root,
              pattern: input.pattern,
              engine,
              capped: true,
              truncated: accelerated.truncated,
              hits: [],
              note:
                `Found at least ${cap} matching files. Results withheld — narrow the pattern, ` +
                'add an extension filter, or scope the search to a subdirectory.',
            }
          }
          if (accelerated.hits.length === 0) {
            return {
              root,
              pattern: input.pattern,
              engine,
              hits: [],
              truncated: false,
              note: 'No matches found.',
            }
          }
          return {
            root,
            pattern: input.pattern,
            engine,
            matchedFiles: accelerated.hits.length,
            totalMatches: accelerated.hits.reduce((sum, hit) => sum + hit.count, 0),
            hits: accelerated.hits,
            truncated: false,
            ...(ctx.budgetTokens < 1_000
              ? { note: 'Context budget is tight; only counts returned.' }
              : {}),
          }
        }
      }

      const scan = await walk(root, 8, deps.excludeDirs, {
        maxFiles: MAX_SEARCH_FILES,
        maxDirectories: MAX_SEARCH_DIRECTORIES,
      })
      const files: SearchFile[] = []
      let scannedBytes = 0
      let truncated = scan.truncated

      for (const entry of scan.entries) {
        if (input.extension && !entry.rel.toLowerCase().endsWith(input.extension.toLowerCase()))
          continue
        if (entry.bytes > MAX_SEARCH_FILE_BYTES) {
          truncated = true
          continue
        }
        if (scannedBytes + entry.bytes > MAX_SEARCH_TOTAL_BYTES) {
          truncated = true
          break
        }

        const full = path.join(root, entry.rel)
        let content: string
        try {
          content = await fs.readFile(full, 'utf8')
        } catch {
          continue
        }
        const actualBytes = Buffer.byteLength(content, 'utf8')
        if (actualBytes > MAX_SEARCH_FILE_BYTES) {
          truncated = true
          continue
        }
        if (scannedBytes + actualBytes > MAX_SEARCH_TOTAL_BYTES) {
          truncated = true
          break
        }
        scannedBytes += actualBytes
        files.push({ file: entry.rel, content })
      }

      const result =
        files.length === 0
          ? { hits: [], capped: false }
          : await searchInWorker(files, {
              pattern: input.pattern,
              flags,
              withLines: input.withLines,
              maxResults: cap,
            })
      const engine = 'builtin'

      if (result.capped) {
        return {
          root,
          pattern: input.pattern,
          engine,
          capped: true,
          truncated,
          scannedFiles: files.length,
          scannedBytes,
          hits: [],
          note:
            `Found at least ${cap} matching files. Results withheld — narrow the pattern, ` +
            'add an extension filter, or scope the search to a subdirectory.',
        }
      }
      if (result.hits.length === 0) {
        return {
          root,
          pattern: input.pattern,
          engine,
          hits: [],
          truncated,
          scannedFiles: files.length,
          scannedBytes,
          note: truncated
            ? 'No matches found within the search budget. Narrow the path or file type to complete the scan.'
            : 'No matches found.',
        }
      }
      return {
        root,
        pattern: input.pattern,
        engine,
        matchedFiles: result.hits.length,
        totalMatches: result.hits.reduce((sum, hit) => sum + hit.count, 0),
        hits: result.hits,
        truncated,
        scannedFiles: files.length,
        scannedBytes,
        ...(truncated
          ? {
              note: 'Search reached a safety budget. Narrow the path or file type for a complete scan.',
            }
          : ctx.budgetTokens < 1_000
            ? { note: 'Context budget is tight; only counts returned.' }
            : {}),
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * repo.git_status / repo.read_diff
 * ------------------------------------------------------------------ */

const GitStatusInputSchema = z.object({
  path: AbsolutePath,
})
export type GitStatusInput = z.infer<typeof GitStatusInputSchema>

export function createGitStatusTool(deps: RepoToolContext): AgentTool<GitStatusInput> {
  return {
    name: 'repo.git_status',
    description:
      'Show the working tree state of a git repository inside the authorized workspace (branch, staged/unstaged changes, untracked files). Read-only.',
    inputSchema: GitStatusInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 15_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    policyPaths: (input) => [input.path],
    async execute(input, ctx: ToolExecutionContext) {
      const resolved = await deps.pathGuard.assertReadable(input.path)
      const result = await ctx.runCommand({
        executable: 'git',
        args: ['status', '--porcelain=v1', '--branch'],
        cwd: resolved,
        timeoutMs: 10_000,
        reason: 'Inspect working tree state before editing',
      })
      if (result.exitCode !== 0) {
        throw new AppError(
          'COMMAND_EXIT_NONZERO',
          `git status failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
        )
      }
      const lines = result.stdout.split('\n').filter((l) => l.trim().length > 0)
      const branchLine = lines.find((l) => l.startsWith('## '))
      const changes = lines.filter((l) => !l.startsWith('## '))
      return {
        cwd: resolved,
        branch: branchLine?.replace(/^## /, '') ?? 'unknown',
        dirty: changes.length > 0,
        changeCount: changes.length,
        changes: changes.slice(0, 100),
        note: changes.length === 0 ? 'Working tree clean.' : undefined,
      }
    },
  }
}

const ReadDiffInputSchema = z.object({
  path: AbsolutePath,
  /** 只显示这些路径的 diff。 */
  files: z.array(AbsolutePath).optional(),
  /** 是否包含未提交的暂存改动。 */
  staged: z.boolean().default(false),
})
export type ReadDiffInput = z.infer<typeof ReadDiffInputSchema>

export function createReadDiffTool(deps: RepoToolContext): AgentTool<ReadDiffInput> {
  return {
    name: 'repo.read_diff',
    description:
      'Read the current unified diff of a git repository inside the authorized workspace. Use it to review what has changed before delivering. Read-only.',
    inputSchema: ReadDiffInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 15_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    policyPaths: (input) => [input.path, ...(input.files ?? [])],
    async execute(input, ctx: ToolExecutionContext) {
      const resolved = await deps.pathGuard.assertReadable(input.path)
      const args = ['diff', '--no-color', '--stat=200']
      if (input.staged) args.push('--cached')
      if (input.files && input.files.length > 0)
        args.push('--', ...input.files.map((f) => path.relative(resolved, f)))

      const statResult = await ctx.runCommand({
        executable: 'git',
        args,
        cwd: resolved,
        timeoutMs: 10_000,
        reason: 'Review the diff before delivery',
      })
      if (statResult.exitCode !== 0) {
        throw new AppError(
          'COMMAND_EXIT_NONZERO',
          `git diff failed (exit ${statResult.exitCode}): ${statResult.stderr || statResult.stdout}`,
        )
      }

      const fullArgs = ['diff', '--no-color', '--unified=3']
      if (input.staged) fullArgs.push('--cached')
      if (input.files && input.files.length > 0) {
        fullArgs.push('--', ...input.files.map((f) => path.relative(resolved, f)))
      }
      const fullResult = await ctx.runCommand({
        executable: 'git',
        args: fullArgs,
        cwd: resolved,
        timeoutMs: 10_000,
        reason: 'Review the diff before delivery',
      })

      return {
        cwd: resolved,
        stat: withEmptyNotice(statResult.stdout),
        diff: fullResult.stdout,
        truncated: fullResult.truncated,
        empty: fullResult.stdout.trim().length === 0,
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * repo.git_commit
 * ------------------------------------------------------------------ */

const GitCommitInputSchema = z.object({
  path: AbsolutePath,
  /**
   * 提交信息。**不允许空信息**：`git commit` 空信息会拉起编辑器，
   * headless 下就是挂住；而自动生成的信息通常没有价值。
   */
  message: z
    .string()
    .min(1)
    .max(5_000)
    .refine((value) => value.trim().length > 0, { message: 'commit message must not be blank' }),
  /** 允许空提交（默认不允许：没有暂存改动就拒绝，避免误以为已经提交）。 */
  allowEmpty: z.boolean().default(false),
})
export type GitCommitInput = z.infer<typeof GitCommitInputSchema>

/**
 * 只做 commit：不暂存、不 push、不 amend。
 *
 * 这里的边界是刻意收窄的：
 * - **不自动 `git add`**：暂存区是用户（或模型显式调用命令）已经确认的范围，
 *   工具悄悄扩大它，会让"我只想提交这两个文件"变成整仓提交；
 * - **不 push**：推送是外部副作用，需要独立的粒度与审批；
 * - **不 amend**：改写已有提交会丢历史，且没有撤销路径。
 *
 * 因此输入里根本没有 `files` / `push` / `amend` 这类字段 —— 模型请求不到，
 * 也就不存在"判决参数 A、执行参数 B"的空间。
 */
export function createGitCommitTool(deps: RepoToolContext): AgentTool<GitCommitInput> {
  return {
    name: 'repo.git_commit',
    description:
      'Create a git commit from the CURRENT staging area only. Never stages files, never pushes, never amends. Fails when nothing is staged unless allowEmpty:true. Requires an absolute repository path.',
    inputSchema: GitCommitInputSchema,
    risk: 'command',
    idempotency: 'non_idempotent',
    timeoutMs: 60_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyPaths: (input) => [input.path],
    /**
     * 命令形态暴露给策略层：审批绑定的是 `git commit -m <message>`，
     * 而不是"任意 git 命令"。
     */
    policyCommand: (input) => ({
      executable: 'git',
      args: ['commit', '-m', input.message, ...(input.allowEmpty ? ['--allow-empty'] : [])],
      cwd: input.path,
      timeoutMs: 60_000,
      networkProfile: 'none',
      reason: `Commit staged changes: ${input.message.split('\n')[0] ?? ''}`,
    }),
    async execute(input, ctx: ToolExecutionContext) {
      const resolved = await deps.pathGuard.assertReadable(input.path)
      if (!input.allowEmpty) {
        const staged = await ctx.runCommand({
          executable: 'git',
          args: ['diff', '--cached', '--quiet'],
          cwd: resolved,
          timeoutMs: 10_000,
          networkProfile: 'none',
          reason: 'Check whether anything is staged before committing',
        })
        // git diff --quiet: 0 = 无差异，1 = 有差异，>1 = 真错误
        if (staged.exitCode === 0) {
          throw new AppError(
            'TOOL_FAILED',
            'Nothing is staged, so there is nothing to commit. ' +
              'Stage the intended files first; repo.git_commit never runs `git add` for you.',
          )
        }
        if (staged.exitCode !== 1) {
          throw new AppError(
            'COMMAND_EXIT_NONZERO',
            `git diff --cached failed (exit ${staged.exitCode}): ${staged.stderr || staged.stdout}`,
          )
        }
      }

      const args = ['commit', '-m', input.message]
      if (input.allowEmpty) args.push('--allow-empty')
      const result = await ctx.runCommand({
        executable: 'git',
        args,
        cwd: resolved,
        timeoutMs: 50_000,
        networkProfile: 'none',
        reason: `Commit staged changes: ${input.message.split('\n')[0] ?? ''}`,
      })
      if (result.exitCode !== 0) {
        throw new AppError(
          'COMMAND_EXIT_NONZERO',
          `git commit failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
        )
      }

      const head = await ctx.runCommand({
        executable: 'git',
        args: ['rev-parse', 'HEAD'],
        cwd: resolved,
        timeoutMs: 10_000,
        networkProfile: 'none',
        reason: 'Read the new commit id',
      })
      const commit = head.stdout.trim()
      return {
        cwd: resolved,
        commit,
        message: input.message,
        output: result.stdout.trim(),
      }
    },
  }
}
