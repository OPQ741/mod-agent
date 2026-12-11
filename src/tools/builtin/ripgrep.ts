/**
 * `repo.search_text` 的可选加速路径（ADR 2026-12-10 · 决策 2）。
 *
 * 为什么加：内置实现只按**目录名**过滤，不读 `.gitignore`，且把每个候选文件整体
 * 读进内存再匹配。大仓库里这会把预算花在 `coverage/`、`dist/` 这类产物上，并把
 * 真结果挤出预算。ripgrep 默认尊重 `.gitignore`、跳过二进制、按行流式匹配，正好
 * 补这三个缺口。
 *
 * 为什么不硬依赖：用户 `npm i -g` 之后不该先被要求装 rg。所以是**探测式**——
 * `rg --version` 探一次，不可用就走回退路径（`repo.ts` 里的 `walk` + Worker）。
 *
 * 两个安全/工程细节：
 * 1. 一律经 `ctx.runCommand` 执行，不自己 `spawn`。它和 `repo.git_status` 走同一条
 *    链路（沙箱后端 + 超时 + 输出上限），不新开一个进程执行面。
 * 2. `--hidden` 必须配一条排除 `.git` 的 glob：内置 walk 是包含隐藏文件的，若不传
 *    `--hidden` 就会漏掉 `.github/`、`.mod/`，两个引擎的结果会不一致。
 */

import type { CommandResult, ToolExecutionContext } from '../../shared/contracts.js'

/** 与 `repo.ts` 的 `MAX_SEARCH_FILE_BYTES` 对齐：超过这个大小的文件不参与匹配。 */
const RG_MAX_FILE_BYTES = 2 * 1024 * 1024
/** 单个文件最多回传多少行正文（只影响 withLines 模式，计数仍来自 `-c`）。 */
const RG_LINES_PER_FILE = 20
const RG_PROBE_TIMEOUT_MS = 5_000
const RG_SEARCH_TIMEOUT_MS = 20_000
/** 正文行宽度上限，与内置实现的 `slice(0, 200)` 保持一致。 */
const MAX_LINE_CHARS = 200

/** 与 `ToolExecutionContext.runCommand` 完全同型，避免参数类型漂移。 */
export type RunCommand = ToolExecutionContext['runCommand']

export interface RipgrepSearchInput {
  runCommand: RunCommand
  /** 已通过 pathGuard 解析的搜索根目录；rg 以它为 cwd，输出相对路径。 */
  root: string
  pattern: string
  caseSensitive: boolean
  extension?: string
  excludeDirs: readonly string[]
  /** 命中文件数达到该值就要求收窄查询（与内置实现的 cap 语义一致）。 */
  maxResults: number
  withLines: boolean
}

export interface RipgrepHit {
  file: string
  count: number
  lines: string[]
}

export interface RipgrepSearchResult {
  hits: RipgrepHit[]
  capped: boolean
  /** rg 的输出被命令层硬上限截断——结果不完整，调用方应按"收窄查询"处理。 */
  truncated: boolean
}

interface RipgrepArgsInput {
  pattern: string
  caseSensitive: boolean
  extension?: string
  excludeDirs: readonly string[]
  withLines: boolean
  /** 第二轮（取正文）时限定到已命中的文件；省略表示搜索整个 cwd。 */
  files?: readonly string[]
}

/**
 * 构造 rg 参数（纯函数，便于单测逐项审计）。
 *
 * 顺序有意义：`-g` 白名单（扩展名）放在 `-g` 排除之后，rg 以最后匹配为准，
 * 这样 `extension: ".ts"` 不会把 exclusions 覆盖掉。
 */
export function buildRipgrepArgs(input: RipgrepArgsInput): string[] {
  const args = [input.withLines ? '-n' : '-c', '--no-heading', '--color', 'never', '--hidden']
  args.push(input.caseSensitive ? '-s' : '-i')
  args.push('--max-filesize', String(RG_MAX_FILE_BYTES))
  // `.git` 在 `--hidden` 下会被遍历，必须显式排除；其余按目录名在任意深度排除，
  // 对齐内置 walk 的 `excludeDirs.includes(dirent.name)`。去重，避免 `.git` 两边都出现。
  const excluded = new Set(['**/.git', ...input.excludeDirs.map((dir) => `**/${dir}`)])
  for (const dir of excluded) args.push('-g', `!${dir}/**`)
  if (input.extension) args.push('-g', `*${input.extension}`)
  if (input.withLines) args.push('--max-count', String(RG_LINES_PER_FILE))
  // `-e` 之后才允许 pattern 以 `-` 开头；`--` 之后才允许路径以 `-` 开头。
  args.push('-e', input.pattern, '--')
  args.push(...(input.files && input.files.length > 0 ? input.files : ['.']))
  return args
}

/** 归一化 rg 输出的相对路径：去掉 `./` / `.\` 前缀，分隔符统一成 `/`。 */
function normalizeRelativePath(raw: string): string {
  let value = raw.trim()
  if (value.startsWith('./')) value = value.slice(2)
  else if (value.startsWith('.\\')) value = value.slice(2)
  return value.split('\\').join('/')
}

/**
 * 解析 `-c` 输出：每行 `path:count`。
 *
 * 失败（不是 `-c` 形状）返回 `undefined`，由调用方回退到内置实现——宁可慢一点，
 * 也不能把解析不了的输出当成"零命中"。
 */
export function parseRipgrepCounts(stdout: string): Map<string, number> | undefined {
  const counts = new Map<string, number>()
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.trim().length === 0) continue
    const split = line.lastIndexOf(':')
    if (split <= 0) return undefined
    const countText = line.slice(split + 1).trim()
    if (!/^\d+$/.test(countText)) return undefined
    const count = Number.parseInt(countText, 10)
    if (count <= 0) continue
    counts.set(normalizeRelativePath(line.slice(0, split)), count)
  }
  return counts
}

/**
 * 解析 `-n` 输出：每行 `path:line:text`。
 *
 * 行号后的正文按原样保留缩进语义（与内置实现一样 `trim()` 后再截断）。
 */
export function parseRipgrepLines(stdout: string): Map<string, string[]> | undefined {
  const lines = new Map<string, string[]>()
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.trim().length === 0) continue
    const first = line.indexOf(':')
    if (first <= 0) return undefined
    const second = line.indexOf(':', first + 1)
    if (second <= first) return undefined
    const lineNumber = line.slice(first + 1, second)
    if (!/^\d+$/.test(lineNumber)) return undefined
    const file = normalizeRelativePath(line.slice(0, first))
    const text = line
      .slice(second + 1)
      .trim()
      .slice(0, MAX_LINE_CHARS)
    const bucket = lines.get(file)
    const entry = `${Number.parseInt(lineNumber, 10)}: ${text}`
    if (bucket) bucket.push(entry)
    else lines.set(file, [entry])
  }
  return lines
}

/** 探测 rg 是否可用：输出必须是 `ripgrep <version>`，否则一律视为不可用。 */
export async function probeRipgrep(runCommand: RunCommand, root: string): Promise<boolean> {
  try {
    const result = await runCommand({
      executable: 'rg',
      args: ['--version'],
      cwd: root,
      timeoutMs: RG_PROBE_TIMEOUT_MS,
      reason: 'Probe optional ripgrep acceleration for repo.search_text',
    })
    if (result.exitCode !== 0) return false
    return /^ripgrep\s+\d+\.\d+/i.test(result.stdout.trim())
  } catch {
    return false
  }
}

async function runRipgrep(
  runCommand: RunCommand,
  root: string,
  args: string[],
  reason: string,
): Promise<CommandResult | undefined> {
  try {
    const result = await runCommand({
      executable: 'rg',
      args,
      cwd: root,
      timeoutMs: RG_SEARCH_TIMEOUT_MS,
      reason,
    })
    // 0 = 有命中，1 = 无命中，其他都是错误（含参数不被支持的老版本）。
    if (result.exitCode !== 0 && result.exitCode !== 1) return undefined
    if (result.timedOut || result.cancelled) return undefined
    return result
  } catch {
    return undefined
  }
}

/**
 * 用 rg 执行一次搜索。返回 `undefined` 表示"这条路走不通"（探测失败、参数不支持、
 * 输出不可解析），调用方必须回退到内置实现。
 *
 * 计数与正文分两轮：`-c` 便宜且精确，`-n` 只对已命中的文件跑，避免把整个仓库的
 * 命中行都搬进内存。
 */
export async function searchWithRipgrep(
  input: RipgrepSearchInput,
): Promise<RipgrepSearchResult | undefined> {
  const countArgs = buildRipgrepArgs({
    pattern: input.pattern,
    caseSensitive: input.caseSensitive,
    ...(input.extension ? { extension: input.extension } : {}),
    excludeDirs: input.excludeDirs,
    withLines: false,
  })
  const countResult = await runRipgrep(
    input.runCommand,
    input.root,
    countArgs,
    'Search workspace text (counts) with ripgrep',
  )
  if (!countResult) return undefined
  if (countResult.truncated || countResult.outputLimitExceeded) {
    // 输出被截断时计数不可信，按"命中过多"处理，让模型收窄查询。
    return { hits: [], capped: true, truncated: true }
  }

  const counts = parseRipgrepCounts(countResult.stdout)
  if (!counts) return undefined
  if (counts.size === 0) return { hits: [], capped: false, truncated: false }
  if (counts.size >= input.maxResults) {
    return { hits: [], capped: true, truncated: false }
  }

  // 顺序稳定（rg 的遍历顺序不保证），便于测试与让模型看到可复现的结果。
  const files = [...counts.keys()].sort()
  const lineMap = input.withLines ? await collectLines(input, files) : new Map<string, string[]>()

  return {
    hits: files.map((file) => ({
      file,
      count: counts.get(file) ?? 0,
      lines: lineMap.get(file) ?? [],
    })),
    capped: false,
    truncated: false,
  }
}

async function collectLines(
  input: RipgrepSearchInput,
  files: readonly string[],
): Promise<Map<string, string[]>> {
  const empty = new Map<string, string[]>()
  const lineArgs = buildRipgrepArgs({
    pattern: input.pattern,
    caseSensitive: input.caseSensitive,
    ...(input.extension ? { extension: input.extension } : {}),
    excludeDirs: input.excludeDirs,
    withLines: true,
    files,
  })
  const result = await runRipgrep(
    input.runCommand,
    input.root,
    lineArgs,
    'Search workspace text (lines) with ripgrep',
  )
  if (!result) return empty
  return parseRipgrepLines(result.stdout) ?? empty
}
