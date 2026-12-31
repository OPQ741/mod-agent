/**
 * 仓库类内置工具（tools-and-extensions.md §1 / context-engineering.md §1.1）。
 *
 * ACI 纪律（SWE-agent 实证，直接决定模型表现）：
 * - 强制绝对路径：Anthropic 实测改成强制绝对路径后，模型再没犯过相对路径错误；
 * - 文件查看器每轮只显示有限行，带行号与省略标记，告知上下各省略了多少行；
 * - 全目录搜索只列文件名与命中计数，给更多上下文反而让模型困惑；结果超阈值
 *   就要求收窄查询，而不是硬塞；
 * - 空输出也要有固定说法，沉默是歧义的。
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

interface RepoToolContext {
  pathGuard: PathGuard
  /** 排除目录。 */
  excludeDirs: readonly string[]
  /**
   * 检索排名的目录优先级（`settings.search.priorityDirs`）。
   * 不传 = 空 = 纯命中数排序；语义见 `rankSearchHits`。
   */
  priorityDirs?: readonly string[]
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
type ListFilesInput = z.infer<typeof ListFilesInputSchema>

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
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }]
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
type ReadFileInput = z.infer<typeof ReadFileInputSchema>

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
      // 只记到 `ctx`（当前任务的编辑会话），已读记录不跨任务共享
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
/**
 * Worker 心跳间隔上限：等于"单次同步匹配（一个文件）最多占用的时间"。
 * Worker 每开始处理一个文件就回一次心跳，主线程据此重置看门狗；
 * 只有超过它都没有心跳，才认定是病态正则把线程卡住了。
 */
const SEARCH_WORKER_TIMEOUT_MS = 1_500
/**
 * Worker 启动预算（线程创建 + workerData 拷贝），不计入匹配预算。
 * 慢机器或满载 CI 上线程启动可能超过匹配预算，那属于调度延迟，不是病态正则。
 */
const SEARCH_WORKER_STARTUP_TIMEOUT_MS = 5_000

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
type SearchTextInput = z.infer<typeof SearchTextInputSchema>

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

type SearchWorkerMessage =
  { type: 'ready' | 'progress' } | ({ type: 'done' } & SearchWorkerResponse)

/** 心跳（ready / progress）只看类型；done 再走一遍 `toSearchResponse` 的结构校验。 */
function toSearchWorkerMessage(message: unknown): SearchWorkerMessage | undefined {
  if (!isRecord(message)) return undefined
  const type = message['type']
  if (type === 'ready' || type === 'progress') return { type }
  if (type !== 'done') return undefined
  const response = toSearchResponse(message)
  return response ? { type, ...response } : undefined
}

/**
 * RegExp 执行放到独立 Worker：Promise timeout 无法中断主线程里的同步正则匹配。
 * Pattern 通过 workerData 传递，不拼进 Worker 源码，避免代码注入。
 */
const SEARCH_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
try {
  const regex = new RegExp(workerData.pattern, workerData.flags);
  parentPort.postMessage({ type: "ready" });
  const hits = [];
  let capped = false;
  for (const file of workerData.files) {
    // 每个文件开工前回一次心跳：主线程据此把看门狗重置为"单个文件的匹配预算"。
    parentPort.postMessage({ type: "progress" });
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
  parentPort.postMessage({ type: "done", hits, capped });
} catch (error) {
  parentPort.postMessage({ type: "done", hits: [], capped: false, error: error instanceof Error ? error.message : String(error) });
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
    let ready = false
    let timer: ReturnType<typeof setTimeout> | undefined

    /**
     * 看门狗分两段：先给 Worker 启动一段独立预算，收到 ready 之后才切到
     * 匹配预算，并且每收到一次 progress 心跳就重置——计时对象是"单次同步匹配"，
     * 不把线程启动与调度延迟算到正则头上。
     */
    function arm(ms: number): void {
      clearTimeout(timer)
      timer = setTimeout(() => {
        finish(() =>
          reject(
            new AppError(
              'TOOL_FAILED',
              ready
                ? `Regular expression search exceeded the ${SEARCH_WORKER_TIMEOUT_MS}ms CPU time limit and was stopped. Use a simpler pattern or a narrower search scope.`
                : `Search worker did not start within ${SEARCH_WORKER_STARTUP_TIMEOUT_MS}ms and was stopped.`,
            ),
          ),
        )
      }, ms)
    }

    function finish(action: () => void): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      action()
      void worker.terminate()
    }

    arm(SEARCH_WORKER_STARTUP_TIMEOUT_MS)

    worker.on('message', (message: unknown) => {
      const parsed = toSearchWorkerMessage(message)
      if (!parsed) {
        finish(() =>
          reject(new AppError('TOOL_FAILED', 'Search worker returned an invalid result')),
        )
        return
      }
      if (parsed.type !== 'done') {
        ready = true
        arm(SEARCH_WORKER_TIMEOUT_MS)
        return
      }
      if (parsed.error) {
        finish(() =>
          reject(new AppError('INVALID_INPUT', `Invalid search pattern: ${parsed.error}`)),
        )
        return
      }
      finish(() => resolve({ hits: parsed.hits, capped: parsed.capped }))
    })
    worker.once('error', (error: unknown) => {
      finish(() =>
        reject(
          new AppError(
            'TOOL_FAILED',
            `Search worker failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ),
      )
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

/**
 * 命中按"目录优先级 → 命中行数降序 → 路径升序"排序。
 *
 * 模型只看得到前几条，而字典序与相关性无关：基线（`npm run bench:search`）
 * 里字母序 @3 只有 25%，改成按命中数排序后是 80%；再把 `src/` 这类目录提到前面
 * 是 90%。目录顺序来自 `settings.search.priorityDirs`，不硬编码——不同仓库的
 * "该先读哪里"不一样。rg 路径原本按路径名排序、内置扫描按遍历顺序，两条路都
 * 统一到这里排序，形状必须一致。
 */
function rankSearchHits<T extends { file: string; count: number }>(
  hits: readonly T[],
  priorityDirs: readonly string[] = [],
): T[] {
  const normalize = (value: string): string =>
    value.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/$/u, '')
  const dirs = priorityDirs.map(normalize).filter((dir) => dir.length > 0)
  const tierOf = (file: string): number => {
    const normalized = normalize(file)
    const index = dirs.findIndex((dir) => normalized === dir || normalized.startsWith(`${dir}/`))
    return index < 0 ? dirs.length : index
  }
  return [...hits].sort((left, right) => {
    const tier = tierOf(left.file) - tierOf(right.file)
    if (tier !== 0) return tier
    return right.count - left.count || left.file.localeCompare(right.file)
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
            hits: rankSearchHits(accelerated.hits, deps.priorityDirs),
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
        hits: rankSearchHits(result.hits, deps.priorityDirs),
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
type GitStatusInput = z.infer<typeof GitStatusInputSchema>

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
type ReadDiffInput = z.infer<typeof ReadDiffInputSchema>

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
      /**
       * 一次调用同时要 stat 与 patch。
       *
       * 容器档里每条命令都是一次 `docker run` 冷启动，拆成两条等于把
       * "看一眼 diff"的成本翻倍。`git diff --stat -p` 的输出顺序是
       * stat 块、空行、patch 块，按 `diff --git` 行切开即可（见 splitStatAndPatch）。
       */
      const args = ['diff', '--no-color', '--stat=200', '--unified=3']
      if (input.staged) args.push('--cached')
      if (input.files && input.files.length > 0) {
        args.push('--', ...input.files.map((f) => path.relative(resolved, f)))
      }

      const result = await ctx.runCommand({
        executable: 'git',
        args,
        cwd: resolved,
        timeoutMs: 10_000,
        reason: 'Review the diff before delivery',
      })
      if (result.exitCode !== 0) {
        throw new AppError(
          'COMMAND_EXIT_NONZERO',
          `git diff failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
        )
      }

      const { stat, diff } = splitStatAndPatch(result.stdout)
      return {
        cwd: resolved,
        stat: withEmptyNotice(stat),
        diff,
        truncated: result.truncated,
        empty: diff.trim().length === 0,
      }
    },
  }
}

/**
 * 把 `git diff --stat -p` 的合并输出切成 stat 与 patch 两段。
 *
 * 切分点是行首的 `diff --git `：git 先打 stat 块、再空一行、然后是 patch。
 * 没有 patch 段（空 diff 或只有 stat）时 diff 为空，调用方据此判 `empty`。
 * 先归一化 CRLF，避免 Windows 宿主上 `\r` 让切分点匹配不到。
 */
function splitStatAndPatch(stdout: string): { stat: string; diff: string } {
  const normalized = stdout.replace(/\r\n/g, '\n')
  const at = normalized.indexOf('\ndiff --git ')
  if (at < 0) return { stat: normalized.trim(), diff: '' }
  return { stat: normalized.slice(0, at).trim(), diff: normalized.slice(at + 1) }
}

/* ------------------------------------------------------------------ *
 * repo.git_stage
 * ------------------------------------------------------------------ */

const GitStageInputSchema = z.object({
  path: AbsolutePath,
  /**
   * 要暂存的具体文件（绝对路径）。
   *
   * 刻意不接受仓库根、通配符或 pathspec 魔法：暂存范围必须可枚举、一一对应，
   * 审批才等于"批准 A、执行 A"。整仓暂存等于把 git_commit 的边界一起放开。
   */
  files: z.array(AbsolutePath).min(1).max(200),
})
type GitStageInput = z.infer<typeof GitStageInputSchema>

/**
 * 把绝对文件路径转成 `git add -- <pathspec>` 的相对形式。
 *
 * 拒绝三类输入：仓库根本身（`. `）、逃出仓库（`..`）、以及 pathspec 魔法/通配
 * （`:(exclude)`、`*`、`?`、`[...]`）。后一类在 `--` 之后依然是路径规格，
 * 不是普通文件名字符 —— `git add -- '*'` 会把整仓加进去。
 * 空格不拒绝：文件名里带空格是合法的。
 */
function toStagePathspec(repoPath: string, file: string): string {
  const rel = path.relative(repoPath, file)
  if (rel === '' || rel === '.') {
    throw new AppError('PATH_POLICY_VIOLATION', `Refusing to stage the whole repository: ${file}`)
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new AppError(
      'PATH_POLICY_VIOLATION',
      `Refusing to stage a path outside the repository: ${file}`,
    )
  }
  const posix = rel.split(path.sep).join('/')
  if (posix.startsWith(':') || /[*?[]/u.test(posix)) {
    throw new AppError(
      'PATH_POLICY_VIOLATION',
      `Refusing to stage a glob or pathspec expression: ${posix}. List explicit files instead.`,
    )
  }
  return posix
}

export function createGitStageTool(deps: RepoToolContext): AgentTool<GitStageInput> {
  return {
    name: 'repo.git_stage',
    description:
      'Stage specific, explicitly listed files into the git index of a repository inside the authorized workspace. ' +
      'Never stages the whole repository, never expands globs, never commits or pushes. ' +
      'Use it when the change set must be exactly the files the user approved.',
    inputSchema: GitStageInputSchema,
    risk: 'command',
    idempotency: 'safe',
    timeoutMs: 30_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyPaths: (input) => [input.path, ...input.files],
    /**
     * 审批绑定的是具体文件列表：`git add -- <a> <b>`，而不是任意 git add。
     */
    policyCommand: (input) => ({
      executable: 'git',
      args: ['add', '--', ...input.files.map((file) => toStagePathspec(input.path, file))],
      cwd: input.path,
      timeoutMs: 30_000,
      networkProfile: 'none',
      reason: `Stage files: ${input.files.length} file(s)`,
    }),
    async execute(input, ctx: ToolExecutionContext) {
      const resolved = await deps.pathGuard.assertReadable(input.path)
      const specs: string[] = []
      for (const file of input.files) {
        // 逐个过 PathGuard：工作区外、gitignore 屏蔽、高危路径在这里就拒绝
        await deps.pathGuard.assertReadable(file)
        specs.push(toStagePathspec(input.path, file))
      }

      const result = await ctx.runCommand({
        executable: 'git',
        args: ['add', '--', ...specs],
        cwd: resolved,
        timeoutMs: 25_000,
        networkProfile: 'none',
        reason: `Stage files: ${input.files.length} file(s)`,
      })
      if (result.exitCode !== 0) {
        throw new AppError(
          'COMMAND_EXIT_NONZERO',
          `git add failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
        )
      }
      return {
        cwd: resolved,
        staged: specs,
        output: result.stdout.trim(),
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
   * 提交信息。不允许空信息：`git commit` 空信息会拉起编辑器，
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
type GitCommitInput = z.infer<typeof GitCommitInputSchema>

/**
 * 只做 commit：不暂存、不 push、不 amend。
 *
 * 这里的边界是刻意收窄的：
 * - 不自动 `git add`：暂存区是用户（或模型显式调用命令）已经确认的范围，
 *   工具悄悄扩大它，会让"我只想提交这两个文件"变成整仓提交；
 * - 不 push：推送是外部副作用，需要独立的粒度与审批；
 * - 不 amend：改写已有提交会丢历史，且没有撤销路径。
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
        const output = `${result.stderr}\n${result.stdout}`
        /**
         * 容器档最容易踩的坑：容器里没有 `~/.gitconfig`，也没有全局身份，
         * git 报 "Author identity unknown"。原样抛出去用户不知道能做什么，
         * 这里换成"改哪里"。
         */
        if (
          /author identity unknown|unable to auto-detect email address|empty ident name|please tell me who you are/iu.test(
            output,
          )
        ) {
          throw new AppError(
            'COMMAND_EXIT_NONZERO',
            'git commit failed: no author identity inside the sandbox. ' +
              'Set it in this repository (`git config user.name "…"`, `git config user.email "…"`), ' +
              'or add GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL to settings.envAllowlist so they reach the container.',
          )
        }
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
