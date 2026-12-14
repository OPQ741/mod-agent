/**
 * Repo Map：仓库级"有哪些文件、各自导出什么"的轻量地图（context-engineering.md §3）。
 *
 * 为什么不用向量检索：代码库的相关性首先来自**引用关系**——被 import 越多的文件，
 * 越可能是入口。这里用 import 图 + PageRank 排序，只输出签名，不输出实现体，
 * 默认控制在 ~800 token 内，让模型"知道有这么个入口"，正文再按需 read_file。
 *
 * 三条纪律：
 * 1. **相对导入 + TypeScript paths**。路径别名按 tsconfig 的正式解析规则处理，不猜；
 * 2. **增量**。按 (mtime, size) 复用上次解析结果，避免每次任务都全量重扫；
 * 3. **确定性**。同样的文件树产出同样的地图（排序按分数后按路径），
 *    否则动态上下文每轮抖动，前缀缓存全废。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type * as tsTypes from 'typescript'

import { estimateTokens } from '../shared/tokens'
import type { Logger } from '../observability/logger'

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'])

const DEFAULT_EXCLUDES = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.vitepress',
]

const MAX_FILE_BYTES = 512 * 1024
const MAX_SYMBOLS_PER_FILE = 8
const MAX_FILES = 2_000
const DEFAULT_MAX_TOKENS = 800
/** 仓库太小（文件数低于这个）时不塞地图：消息里再挂一份"清单"只是噪音。 */
const DEFAULT_MIN_FILES = 20
const DAMPING = 0.85
const ITERATIONS = 12

const SYMBOL_RE =
  /export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gu
const EXPORT_LIST_RE = /export\s+(?:type\s+)?\{([^}]+)\}/gu
const IMPORT_RE = /\bfrom\s+["']([^"']+)["']/gu
const REQUIRE_RE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu

export interface RepoMapOptions {
  maxTokens?: number
  maxFiles?: number
  minFiles?: number
  /** 额外的忽略目录（settings.excludeDirs）。 */
  excludeDirs?: readonly string[]
  signal?: AbortSignal
}

export interface RepoMapFile {
  /** 相对仓库根，统一用 `/`。 */
  path: string
  symbols: string[]
  imports: string[]
  /** 调用边：本文件直接调用了另一份索引内文件里的符号（标识符 / 命名空间成员）。 */
  calls: string[]
}

/** 导入绑定：本地名 → 模块说明符。 */
interface Binding {
  local: string
  specifier: string
  kind: 'named' | 'namespace' | 'default'
}

/** 调用点：`foo(...)` 或 `ns.foo(...)`。 */
interface CallSite {
  local: string
  member?: string
}

export interface RepoMapStats {
  scanned: number
  parsed: number
  reused: number
}

export interface RepoMapResult {
  /** 已渲染好的 `<repo-map>` 块；仓库太小或没有可索引文件时为空串。 */
  text: string
  files: RepoMapFile[]
  ranked: Array<{ path: string; score: number }>
  tokenEstimate: number
  truncated: boolean
  stats: RepoMapStats
}

interface CachedFile {
  mtimeMs: number
  size: number
  symbols: string[]
  /** 原始（未解析）导入字符串；解析推迟到每次 refresh（文件可能新增/删除）。 */
  rawImports: string[]
  /** 导入绑定；TypeScript 缺失或解析失败时为空数组（只有导入边，没有调用边）。 */
  bindings: Binding[]
  /** 调用点；同上，可能为空。 */
  callSites: CallSite[]
  /** `import type` 的模块说明符；纯类型使用者不产生依赖边。 */
  typeOnlySpecs: string[]
}

interface CacheEntry {
  files: Map<string, CachedFile>
}

/**
 * 一个仓库根对应一个索引实例。增量状态挂在实例上，
 * 同一进程内多次 runTask / 子代理共享同一份缓存。
 */
export class RepoMapIndex {
  private readonly cache: CacheEntry = { files: new Map() }
  private lastResult: RepoMapResult | undefined

  constructor(private readonly root: string) {}

  /** 重新扫描（只重读 mtime/size 变化的文件），返回渲染后的地图。 */
  async refresh(options: RepoMapOptions = {}): Promise<RepoMapResult> {
    const absRoot = path.resolve(this.root)
    const maxFiles = options.maxFiles ?? MAX_FILES
    const excludes = [...DEFAULT_EXCLUDES, ...(options.excludeDirs ?? [])]
    const stats: RepoMapStats = { scanned: 0, parsed: 0, reused: 0 }

    const discovered = await walk(absRoot, excludes, maxFiles, options.signal, stats)
    const resolveTsModule = await createTsModuleResolver(absRoot)
    const seen = new Set(discovered.map((file) => file.rel))

    // 删掉已不存在的文件
    for (const rel of [...this.cache.files.keys()]) {
      if (!seen.has(rel)) this.cache.files.delete(rel)
    }

    for (const file of discovered) {
      const cached = this.cache.files.get(file.rel)
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
        stats.reused += 1
        continue
      }
      const parsed = await parseFile(file.abs, options.signal)
      stats.parsed += 1
      this.cache.files.set(file.rel, {
        mtimeMs: file.mtimeMs,
        size: file.size,
        symbols: parsed.symbols,
        rawImports: parsed.rawImports,
        bindings: parsed.bindings,
        callSites: parsed.callSites,
        typeOnlySpecs: parsed.typeOnlySpecs,
      })
    }

    const files: RepoMapFile[] = []
    for (const [rel, entry] of this.cache.files) {
      const resolve = (specifier: string) =>
        resolveSpecifier(rel, specifier, this.cache.files, resolveTsModule)
      const typeOnly = new Set(entry.typeOnlySpecs)
      const imports = entry.rawImports
        .filter((specifier) => !typeOnly.has(specifier))
        .map(resolve)
        .filter((v): v is string => v !== undefined)
      const calls = resolveCalls(entry, resolve)
      files.push({
        path: rel,
        symbols: entry.symbols,
        imports: [...new Set(imports)],
        calls: [...new Set(calls)],
      })
    }
    files.sort((a, b) => comparePath(a.path, b.path))

    const minFiles = options.minFiles ?? DEFAULT_MIN_FILES
    if (files.length < minFiles) {
      const empty: RepoMapResult = {
        text: '',
        files,
        ranked: [],
        tokenEstimate: 0,
        truncated: false,
        stats,
      }
      this.lastResult = empty
      return empty
    }

    const ranks = pageRank(files)
    const ranked = [...ranks.entries()]
      .map(([rel, score]) => ({ path: rel, score }))
      .sort((a, b) => (b.score === a.score ? comparePath(a.path, b.path) : b.score - a.score))

    const rendered = renderRepoMap(files, ranked, options.maxTokens ?? DEFAULT_MAX_TOKENS)
    const result: RepoMapResult = { ...rendered, files, ranked, stats }
    this.lastResult = result
    return result
  }

  /** 上一次 refresh 的结果（只读，供测试与诊断）。 */
  get last(): RepoMapResult | undefined {
    return this.lastResult
  }
}

const indexes = new Map<string, RepoMapIndex>()

/** 按仓库根复用索引实例。 */
export function repoMapIndexFor(root: string): RepoMapIndex {
  const abs = path.resolve(root)
  let index = indexes.get(abs)
  if (!index) {
    index = new RepoMapIndex(abs)
    indexes.set(abs, index)
  }
  return index
}

/**
 * 任务启动时取一份地图。任何失败都只降级为"没有地图"，不阻断任务：
 * 地图是增强项，不是运行前提。
 */
export async function loadRepoMap(
  root: string,
  options: RepoMapOptions & { logger?: Logger } = {},
): Promise<RepoMapResult | undefined> {
  try {
    return await repoMapIndexFor(root).refresh(options)
  } catch (err) {
    options.logger?.warn('repo_map.failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/* ------------------------------------------------------------------ *
 * 扫描与解析
 * ------------------------------------------------------------------ */

interface DiscoveredFile {
  rel: string
  abs: string
  mtimeMs: number
  size: number
}

async function walk(
  root: string,
  excludes: readonly string[],
  maxFiles: number,
  signal: AbortSignal | undefined,
  stats: RepoMapStats,
  rel = '',
): Promise<DiscoveredFile[]> {
  const out: DiscoveredFile[] = []
  let entries
  try {
    entries = await fs.readdir(path.join(root, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    signal?.throwIfAborted()
    const childRel = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || excludes.includes(entry.name)) continue
      if (excludes.some((excluded) => childRel === excluded)) continue
      if (stats.scanned >= maxFiles) return out
      out.push(...(await walk(root, excludes, maxFiles, signal, stats, childRel)))
      continue
    }
    if (!entry.isFile()) continue
    if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue
    if (stats.scanned >= maxFiles) return out
    try {
      const stat = await fs.stat(path.join(root, childRel))
      if (stat.size > MAX_FILE_BYTES) continue
      stats.scanned += 1
      out.push({
        rel: childRel,
        abs: path.join(root, childRel),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      })
    } catch {
      continue
    }
  }
  return out
}

async function parseFile(
  abs: string,
  signal: AbortSignal | undefined,
): Promise<{
  symbols: string[]
  rawImports: string[]
  bindings: Binding[]
  callSites: CallSite[]
  typeOnlySpecs: string[]
}> {
  let text: string
  try {
    text = await fs.readFile(abs, 'utf8')
  } catch {
    return { symbols: [], rawImports: [], bindings: [], callSites: [], typeOnlySpecs: [] }
  }
  signal?.throwIfAborted()

  const symbols = new Set<string>()
  for (const match of text.matchAll(SYMBOL_RE)) {
    const name = match[1]
    if (name) symbols.add(name)
    if (symbols.size >= MAX_SYMBOLS_PER_FILE) break
  }
  for (const match of text.matchAll(EXPORT_LIST_RE)) {
    for (const raw of (match[1] ?? '').split(',')) {
      const name = raw
        .trim()
        .split(/\s+as\s+/u)
        .pop()
        ?.trim()
      if (name && /^[A-Za-z_$][\w$]*$/u.test(name)) symbols.add(name)
      if (symbols.size >= MAX_SYMBOLS_PER_FILE) break
    }
  }

  const rawImports: string[] = []
  for (const re of [IMPORT_RE, REQUIRE_RE]) {
    for (const match of text.matchAll(re)) {
      const spec = match[1]
      if (spec) rawImports.push(spec)
    }
  }

  // 调用边依赖 AST 解析；TypeScript 不可用时静默降级为"只有导入边"，不抛错。
  let bindings: Binding[] = []
  let callSites: CallSite[] = []
  let typeOnlySpecs: string[] = []
  try {
    const ts = await import('typescript')
    const source = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true)
    analyzeFile(ts, source, bindings, callSites, typeOnlySpecs)
  } catch {
    bindings = []
    callSites = []
    typeOnlySpecs = []
  }
  return { symbols: [...symbols], rawImports, bindings, callSites, typeOnlySpecs }
}

/** 遍历 AST：收集导入绑定（跳过 `import type` / 类型仅命名项）与直接调用点。 */
function analyzeFile(
  ts: typeof tsTypes,
  source: tsTypes.SourceFile,
  bindings: Binding[],
  callSites: CallSite[],
  typeOnlySpecs: string[],
): void {
  const visit = (node: tsTypes.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const specifier = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : ''
      if (clause?.isTypeOnly) {
        typeOnlySpecs.push(specifier)
        return
      }
      if (clause) {
        const named = clause.namedBindings
        if (named && ts.isNamedImports(named)) {
          for (const spec of named.elements) {
            if (spec.isTypeOnly) continue
            bindings.push({ local: spec.name.text, specifier, kind: 'named' })
          }
        } else if (named && ts.isNamespaceImport(named)) {
          bindings.push({ local: named.name.text, specifier, kind: 'namespace' })
        }
        if (clause.name) bindings.push({ local: clause.name.text, specifier, kind: 'default' })
      }
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression
      if (ts.isIdentifier(expr)) {
        callSites.push({ local: expr.text })
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
        callSites.push({ local: expr.expression.text, member: expr.name.text })
      }
    }
    node.forEachChild(visit)
  }
  visit(source)
}

/** 把导入绑定解析成被调文件；命名空间成员调用与直接调用都算一条调用边。 */
function resolveCalls(
  entry: CachedFile,
  resolve: (specifier: string) => string | undefined,
): string[] {
  const calls = new Set<string>()
  for (const binding of entry.bindings) {
    const resolved = resolve(binding.specifier)
    if (!resolved) continue
    for (const site of entry.callSites) {
      if (site.local !== binding.local) continue
      // 具名/默认绑定上的 `obj.method(...)` 同样算调用：v1 不做实例类型解析，
      // 但对象名能对上导入绑定就先把边建上，漏掉比错建更难排查。
      calls.add(resolved)
    }
  }
  return [...calls]
}

/** 把相对导入解析成索引内存在的文件；解析不到就当没有这条边。 */
type TsModuleResolver = (fromRel: string, specifier: string) => string | undefined

/**
 * Read the nearest tsconfig once per refresh and delegate alias semantics to
 * TypeScript itself (extends, baseUrl, paths, moduleResolution and extensions).
 * Resolved paths are still constrained to indexed files inside this workspace.
 */
async function createTsModuleResolver(root: string): Promise<TsModuleResolver | undefined> {
  const ts = await import('typescript')
  const configByDirectory = new Map<string, string | null>()
  const parsedByConfig = new Map<string, tsTypes.ParsedCommandLine | null>()

  return (fromRel, specifier) => {
    const fromFile = path.join(root, fromRel)
    const directory = path.dirname(fromFile)
    let configPath = configByDirectory.get(directory)
    if (configPath === undefined) {
      // 传箭头包一层：`ts.sys.fileExists` 是挂在 sys 对象上的方法，
      // 直接当回调传会丢失 this 绑定（TypeScript 自己也没把它声明成独立函数）。
      configPath =
        ts.findConfigFile(directory, (file) => ts.sys.fileExists(file), 'tsconfig.json') ?? null
      if (configPath) {
        const relative = path.relative(root, configPath)
        if (
          relative === '..' ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          configPath = null
        }
      }
      configByDirectory.set(directory, configPath)
    }
    if (!configPath) return undefined

    let parsed = parsedByConfig.get(configPath)
    if (parsed === undefined) {
      const isInsideWorkspace = (candidate: string): boolean => {
        const relative = path.relative(root, path.resolve(candidate))
        return (
          relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        )
      }
      const configHost: tsTypes.ParseConfigFileHost = {
        ...ts.sys,
        fileExists: (fileName) => isInsideWorkspace(fileName) && ts.sys.fileExists(fileName),
        readFile: (fileName) =>
          isInsideWorkspace(fileName) ? ts.sys.readFile(fileName) : undefined,
        readDirectory: (rootDir, extensions, excludes, includes, depth) =>
          isInsideWorkspace(rootDir)
            ? ts.sys
                .readDirectory(rootDir, extensions, excludes, includes, depth)
                .filter(isInsideWorkspace)
            : [],
        onUnRecoverableConfigFileDiagnostic: () => undefined,
      }
      parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, configHost) ?? null
      if (parsed?.errors.length) parsed = null
      parsedByConfig.set(configPath, parsed)
    }
    if (!parsed) return undefined

    const resolved = ts.resolveModuleName(specifier, fromFile, parsed.options, ts.sys)
      .resolvedModule?.resolvedFileName
    if (!resolved) return undefined
    const relative = path.relative(root, resolved)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined
    }
    return relative.split(path.sep).join('/')
  }
}

/** Resolve one specifier to an indexed file; relative candidates first, then tsconfig aliases. */
function resolveSpecifier(
  fromRel: string,
  specifier: string,
  files: ReadonlyMap<string, CachedFile>,
  resolveTsModule?: TsModuleResolver,
): string | undefined {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const dir = path.posix.dirname(fromRel)
    const joined = normalizePosix(path.posix.join(dir, specifier))
    for (const candidate of candidatesOf(joined)) {
      if (files.has(candidate)) return candidate
    }
    return undefined
  }
  const resolved = resolveTsModule?.(fromRel, specifier)
  return resolved && files.has(resolved) ? resolved : undefined
}

function candidatesOf(base: string): string[] {
  const ext = path.posix.extname(base)
  if (ext) return [base]
  return [
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ]
}

function normalizePosix(value: string): string {
  const normalized = path.posix.normalize(value)
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

/** 排序的次级键：分数相同按路径字典序，保证地图逐字节可复现。 */
function comparePath(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/* ------------------------------------------------------------------ *
 * 排序与渲染
 * ------------------------------------------------------------------ */

/** 按 import 图算 PageRank：被越多文件依赖，分数越高。 */
function pageRank(files: readonly RepoMapFile[]): Map<string, number> {
  const nodes = files.map((file) => file.path)
  const edges = new Map<string, Set<string>>()
  for (const file of files) {
    const targets = new Set<string>()
    for (const dependency of file.imports) {
      if (dependency !== file.path) targets.add(dependency)
    }
    edges.set(file.path, targets)
  }

  const count = nodes.length
  const ranks = new Map(nodes.map((node) => [node, 1 / count]))
  for (let i = 0; i < ITERATIONS; i += 1) {
    const next = new Map<string, number>()
    let dangling = 0
    for (const node of nodes) {
      if ((edges.get(node)?.size ?? 0) === 0) dangling += ranks.get(node) ?? 0
    }
    for (const node of nodes) next.set(node, (1 - DAMPING) / count + (DAMPING * dangling) / count)
    for (const node of nodes) {
      const targets = edges.get(node)
      const out = targets?.size ?? 0
      if (!targets || out === 0) continue
      const share = (ranks.get(node) ?? 0) / out
      for (const target of targets) {
        next.set(target, (next.get(target) ?? 0) + DAMPING * share)
      }
    }
    for (const node of nodes) ranks.set(node, next.get(node) ?? 0)
  }
  return ranks
}

export function renderRepoMap(
  files: readonly RepoMapFile[],
  ranked: readonly { path: string; score: number }[],
  maxTokens: number,
): { text: string; tokenEstimate: number; truncated: boolean } {
  const byPath = new Map(files.map((file) => [file.path, file]))
  const header = [
    '<repo-map>',
    'Ranked by reference count (most-imported first). Signatures only; read a file before editing it.',
  ]
  const footer = '</repo-map>'
  const lines = [...header]
  let tokens = estimateTokens(header.join('\n') + footer)
  let included = 0
  let truncated = false

  for (const entry of ranked) {
    const file = byPath.get(entry.path)
    if (!file) continue
    const line = file.symbols.length > 0 ? `${file.path}: ${file.symbols.join(', ')}` : file.path
    const cost = estimateTokens(line) + 1
    if (tokens + cost > maxTokens) {
      truncated = true
      break
    }
    lines.push(line)
    tokens += cost
    included += 1
  }

  if (included === 0) return { text: '', tokenEstimate: 0, truncated }
  if (truncated) lines.push(`(+${ranked.length - included} more files not shown)`)
  lines.push(footer)
  const text = lines.join('\n')
  return { text, tokenEstimate: estimateTokens(text), truncated }
}
