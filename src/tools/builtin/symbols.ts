/**
 * AST 符号索引（TS/JS）。
 *
 * 文本搜索回答"这个字符串在哪"，这里回答"这个声明是什么、定义在哪"。
 * 第一版只做单文件声明的轻量索引，不建跨文件引用图：引用仍然交给
 * `repo.search_text`，避免把语义索引做成一个需要长期增量维护的数据库。
 *
 * TypeScript 编译器按需加载：没装 `typescript` 的运行环境会得到明确错误，
 * 而不是静默退回纯文本搜索。
 */

import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import { AppError } from '../../shared/errors'
import type { AgentTool } from '../../shared/contracts'
import type { PathGuard } from '../../policy/pathguard'

const INDEXED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'])
const MAX_FILES = 2_000
const MAX_SYMBOLS = 2_000
const CACHE_TTL_MS = 2_000

export type SymbolKind =
  'function' | 'class' | 'interface' | 'type' | 'enum' | 'variable' | 'method' | 'property'

export interface SymbolRecord {
  name: string
  qualifiedName: string
  kind: SymbolKind
  file: string
  line: number
  column: number
  exported: boolean
  signature: string
}

const SymbolQuerySchema = z.object({
  query: z.string().min(1).max(200).describe('符号名片段；大小写不敏感'),
  kind: z
    .enum(['function', 'class', 'interface', 'type', 'enum', 'variable', 'method', 'property'])
    .optional(),
  limit: z.number().int().positive().max(100).default(30),
})
export type SymbolQuery = z.infer<typeof SymbolQuerySchema>

const DefinitionQuerySchema = z.object({
  symbol: z.string().min(1).max(200).describe('精确符号名，也支持 Class.method'),
  limit: z.number().int().positive().max(20).default(5),
})
export type DefinitionQuery = z.infer<typeof DefinitionQuerySchema>

interface CachedFileSymbols {
  mtimeMs: number
  size: number
  symbols: SymbolRecord[]
  /** A truncated file must be reparsed if earlier files later free the global budget. */
  truncated: boolean
}

interface CachedIndex {
  expiresAt: number
  symbols: SymbolRecord[]
  truncated: boolean
  files: Map<string, CachedFileSymbols>
}

export interface SymbolIndexDeps {
  workspaceRoot: string
  pathGuard: PathGuard
  excludeDirs: readonly string[]
  /** 可注入缓存有效期，默认 2 秒；主要用于确定性测试。 */
  cacheTtlMs?: number
}

export function createSymbolIndexService(deps: SymbolIndexDeps): {
  symbols(query: SymbolQuery): Promise<{ symbols: SymbolRecord[]; truncated: boolean }>
  definition(query: DefinitionQuery): Promise<{ symbol: string; definitions: SymbolRecord[] }>
} {
  let cache: CachedIndex | undefined

  const getSymbols = async (): Promise<CachedIndex> => {
    if (cache && cache.expiresAt > Date.now()) return cache
    const index = await buildIndex(deps.workspaceRoot, deps.excludeDirs, cache?.files)
    cache = { ...index, expiresAt: Date.now() + (deps.cacheTtlMs ?? CACHE_TTL_MS) }
    return cache
  }

  return {
    async symbols(query) {
      const index = await getSymbols()
      const needle = query.query.toLowerCase()
      const matches = index.symbols
        .filter((symbol) => (query.kind ? symbol.kind === query.kind : true))
        .filter((symbol) => symbol.name.toLowerCase().includes(needle))
        .sort((a, b) => rank(a.name, needle) - rank(b.name, needle) || a.file.localeCompare(b.file))
      return { symbols: matches.slice(0, query.limit), truncated: matches.length > query.limit }
    },
    async definition(query) {
      const needle = query.symbol.toLowerCase()
      const index = await getSymbols()
      const definitions = index.symbols
        .filter(
          (symbol) =>
            symbol.qualifiedName.toLowerCase() === needle || symbol.name.toLowerCase() === needle,
        )
        .slice(0, query.limit)
      return { symbol: query.symbol, definitions }
    },
  }
}

function rank(name: string, needle: string): number {
  const lower = name.toLowerCase()
  if (lower === needle) return 0
  if (lower.startsWith(needle)) return 1
  return 2
}

async function buildIndex(
  root: string,
  excludeDirs: readonly string[],
  previousFiles?: ReadonlyMap<string, CachedFileSymbols>,
): Promise<{ symbols: SymbolRecord[]; truncated: boolean; files: Map<string, CachedFileSymbols> }> {
  const discovered = await collectFiles(root, new Set(excludeDirs), MAX_FILES + 1)
  const truncatedFiles = discovered.length > MAX_FILES
  const files = new Map<string, CachedFileSymbols>()
  const symbols: SymbolRecord[] = []
  let ts: typeof import('typescript') | undefined
  let truncatedSymbols = false

  for (const file of discovered.slice(0, MAX_FILES)) {
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined
    try {
      // Keep metadata checks and reads on one descriptor to avoid stat/read TOCTOU races.
      // O_NOFOLLOW prevents a file from being swapped for a symlink between directory scan and open.
      const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
      handle = await fs.open(file, flags)
      const stat = await handle.stat()
      const previous = previousFiles?.get(file)
      let fileSymbols: SymbolRecord[]
      let fileTruncated = false
      if (
        previous &&
        !previous.truncated &&
        previous.mtimeMs === stat.mtimeMs &&
        previous.size === stat.size
      ) {
        fileSymbols = previous.symbols
      } else {
        const content = await handle.readFile('utf8')
        ts ??= await loadTypeScript()
        const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
        fileSymbols = []
        visitDeclarations(ts, source, file, root, fileSymbols, MAX_SYMBOLS)
        fileTruncated = fileSymbols.length >= MAX_SYMBOLS
      }

      const remaining = MAX_SYMBOLS - symbols.length
      if (remaining <= 0) {
        truncatedSymbols = true
        break
      }
      const visibleSymbols = fileSymbols.slice(0, remaining)
      const clipped = fileTruncated || fileSymbols.length > remaining
      files.set(file, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        symbols: visibleSymbols,
        truncated: clipped,
      })
      symbols.push(...visibleSymbols)
      if (clipped) {
        truncatedSymbols = true
        break
      }
    } catch {
      continue
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  return {
    symbols,
    truncated: truncatedFiles || truncatedSymbols,
    files,
  }
}

async function collectFiles(
  root: string,
  excludeDirs: ReadonlySet<string>,
  maxFiles: number,
): Promise<string[]> {
  const files: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      if (entry.name === '.git' || entry.name === 'node_modules' || excludeDirs.has(entry.name)) {
        continue
      }
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(absolute)
      else if (entry.isFile() && INDEXED_EXTENSIONS.has(path.extname(entry.name)))
        files.push(absolute)
    }
  }
  await walk(root)
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return files
}

function visitDeclarations(
  ts: typeof import('typescript'),
  source: import('typescript').SourceFile,
  file: string,
  root: string,
  out: SymbolRecord[],
  maxSymbols = MAX_SYMBOLS,
): void {
  const visit = (node: import('typescript').Node, container?: string): void => {
    if (out.length >= maxSymbols) return
    const entry = declarationEntry(ts, node, container)
    if (entry) {
      const nameNode = entry.nameNode
      const position = source.getLineAndCharacterOfPosition(nameNode.getStart(source))
      out.push({
        name: entry.name,
        qualifiedName: container ? `${container}.${entry.name}` : entry.name,
        kind: entry.kind,
        file: path.relative(root, file) || path.basename(file),
        line: position.line + 1,
        column: position.character + 1,
        exported: hasExportModifier(ts, node),
        signature: node.getText(source).split(/\r?\n/, 1)[0]?.trim().slice(0, 160) ?? entry.name,
      })
    }
    const nextContainer =
      entry && (entry.kind === 'class' || entry.kind === 'interface')
        ? container
          ? `${container}.${entry.name}`
          : entry.name
        : container
    if (out.length < maxSymbols) node.forEachChild((child) => visit(child, nextContainer))
  }
  visit(source)
}

function declarationEntry(
  ts: typeof import('typescript'),
  node: import('typescript').Node,
  container?: string,
): { name: string; kind: SymbolKind; nameNode: import('typescript').Node } | undefined {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node)
  ) {
    const nameNode = (node as { name?: import('typescript').Node }).name
    if (!nameNode || !ts.isIdentifier(nameNode)) return undefined
    const kind: SymbolKind = ts.isFunctionDeclaration(node)
      ? 'function'
      : ts.isClassDeclaration(node)
        ? 'class'
        : ts.isInterfaceDeclaration(node)
          ? 'interface'
          : ts.isTypeAliasDeclaration(node)
            ? 'type'
            : 'enum'
    return { name: nameNode.text, kind, nameNode }
  }
  if (
    container &&
    (ts.isMethodDeclaration(node) ||
      ts.isMethodSignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isPropertySignature(node))
  ) {
    const nameNode = (node as { name?: import('typescript').Node }).name
    if (!nameNode || !ts.isIdentifier(nameNode)) return undefined
    return {
      name: nameNode.text,
      kind: ts.isMethodDeclaration(node) || ts.isMethodSignature(node) ? 'method' : 'property',
      nameNode,
    }
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return { name: node.name.text, kind: 'variable', nameNode: node.name }
  }
  return undefined
}

function hasExportModifier(
  ts: typeof import('typescript'),
  node: import('typescript').Node,
): boolean {
  const modifiers = (
    node as { modifiers?: import('typescript').NodeArray<import('typescript').ModifierLike> }
  ).modifiers
  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
}

async function loadTypeScript(): Promise<typeof import('typescript')> {
  try {
    return await import('typescript')
  } catch (err) {
    throw new AppError(
      'SYMBOL_INDEX_UNAVAILABLE',
      'TypeScript is not installed; repo.symbols/repo.definition are unavailable. Use repo.search_text instead.',
      { cause: err },
    )
  }
}

export function createSymbolsTool(deps: SymbolIndexDeps): AgentTool<SymbolQuery> {
  const service = createSymbolIndexService(deps)
  return {
    name: 'repo.symbols',
    description:
      'Search TypeScript/JavaScript declarations (functions, classes, interfaces, types, enums, variables, members) by name. This is an AST symbol lookup, not a text search: use repo.search_text for call sites and string occurrences.',
    inputSchema: SymbolQuerySchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 20_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input) {
      return service.symbols(input)
    },
  }
}

export function createDefinitionTool(deps: SymbolIndexDeps): AgentTool<DefinitionQuery> {
  const service = createSymbolIndexService(deps)
  return {
    name: 'repo.definition',
    description:
      'Find the declaration of an exact TypeScript/JavaScript symbol (supports Class.method). Use repo.symbols for partial-name discovery.',
    inputSchema: DefinitionQuerySchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 20_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input) {
      return service.definition(input)
    },
  }
}

// keep the public contract import explicit for DTS consumers
export type SymbolTool = AgentTool<SymbolQuery>
