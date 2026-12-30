/**
 * `repo.dependencies`：单包依赖分析。
 *
 * 两个面：
 * 1. 声明面：读取 package.json 的 dependencies / devDependencies / peerDependencies /
 *    optionalDependencies；
 * 2. 使用面：扫描 JS/TS 源码里的静态导入、动态 import 与 require，把裸模块说明符归并成
 *    npm 包名（`@scope/pkg/sub` → `@scope/pkg`），排除 Node 内置模块、`node:` 协议、
 *    相对 / 绝对路径以及非包名形式的路径别名（如 `@/x`、`~/x`）。
 *
 * 两份结果对比给出 `unused`（声明但源码从未导入）与 `missing`（导入了但哪一节都没声明）。
 * 这是正则扫描而不是 AST：注释 / 字符串里的 `from "x"` 可能产生误报，结论用于排查线索。
 * devDependencies 里大量工具（eslint、typescript、vitest…）通过 CLI / 配置文件使用而不会
 * 出现在源码 import 里，`unused.devDependencies` 只能当线索看，输出里带 note 提醒。
 */

import { promises as fs } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { z } from 'zod'

import type { AgentTool } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import { isRecord, stringField } from '../../shared/guards'
import type { PathGuard } from '../../policy/pathguard'

const AbsolutePath = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value), {
    message: 'path must be an absolute path (relative paths are never accepted)',
  })

const RepoDependenciesInputSchema = z.object({
  path: AbsolutePath.describe(
    'Absolute path to the directory containing package.json (usually the workspace root)',
  ).optional(),
  maxFiles: z
    .number()
    .int()
    .min(1)
    .max(2_000)
    .default(2_000)
    .describe('Maximum number of JS/TS source files to scan for imports'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe('Maximum number of entries returned in `used` and `missing`'),
})
type RepoDependenciesInput = z.infer<typeof RepoDependenciesInputSchema>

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
const FILES_PER_ENTRY = 5

const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const
type DependencySection = (typeof DEPENDENCY_SECTIONS)[number]

/** 构造四个依赖段的空表；用对象字面量写全，新增段时漏写会在编译期报错。 */
function emptySections<T>(make: () => T): Record<DependencySection, T> {
  return {
    dependencies: make(),
    devDependencies: make(),
    peerDependencies: make(),
    optionalDependencies: make(),
  }
}

const IMPORT_PATTERNS: readonly RegExp[] = [
  /\bfrom\s*["']([^"'\n]+)["']/gu,
  /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/gu,
  /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/gu,
  /\bimport\s*["']([^"'\n]+)["']/gu,
]

const BUILTIN_MODULES: ReadonlySet<string> = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
])

/** 宽松的 npm 包名（含 scope）：`@/utils`、`~/foo` 这类路径别名不会命中。 */
const PACKAGE_NAME_RE = /^(?:@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/u

interface PackageManifest {
  name?: string
  version?: string
  packageManager?: string
  sections: Record<DependencySection, Map<string, string>>
}

function parseManifest(raw: unknown): PackageManifest {
  if (!isRecord(raw)) {
    throw new AppError('TOOL_FAILED', 'package.json must contain a JSON object')
  }
  const sections = emptySections(() => new Map<string, string>())
  for (const section of DEPENDENCY_SECTIONS) {
    const table = new Map<string, string>()
    const value = raw[section]
    if (isRecord(value)) {
      for (const [name, version] of Object.entries(value)) {
        if (typeof version === 'string') table.set(name, version)
      }
    }
    sections[section] = table
  }
  const name = stringField(raw, 'name')
  const version = stringField(raw, 'version')
  const packageManager = stringField(raw, 'packageManager')
  return {
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(packageManager !== undefined ? { packageManager } : {}),
    sections,
  }
}

/** 把模块说明符归并成 npm 包名；内置模块、路径、协议与非包名别名返回 undefined。 */
export function toPackageName(specifier: string): string | undefined {
  if (specifier.length === 0) return undefined
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.includes(':')
  ) {
    return undefined
  }
  if (BUILTIN_MODULES.has(specifier)) return undefined
  const segments = specifier.split('/')
  const candidate = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? '')
  if (!PACKAGE_NAME_RE.test(candidate)) return undefined
  if (BUILTIN_MODULES.has(candidate)) return undefined
  return candidate
}

/** 提取一段源码里的所有导入说明符（去重、保持出现顺序）。 */
export function extractImportSpecifiers(text: string): string[] {
  const found = new Set<string>()
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1]
      if (specifier) found.add(specifier)
    }
  }
  return [...found]
}

async function scanSourceFiles(
  root: string,
  excludeDirs: readonly string[],
  maxFiles: number,
): Promise<{ files: { rel: string; abs: string }[]; truncated: boolean }> {
  const excludes = new Set([...DEFAULT_EXCLUDES, ...excludeDirs])
  const files: { rel: string; abs: string }[] = []
  let truncated = false

  async function walk(relDir: string): Promise<void> {
    if (truncated) return
    let entries
    try {
      entries = await fs.readdir(path.join(root, relDir), { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (truncated) return
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || excludes.has(entry.name) || excludes.has(rel)) continue
        await walk(rel)
        continue
      }
      if (!entry.isFile()) continue
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
      const abs = path.join(root, rel)
      try {
        const stat = await fs.stat(abs)
        if (stat.size > MAX_FILE_BYTES) continue
      } catch {
        continue
      }
      files.push({ rel, abs })
    }
  }

  await walk('')
  return { files, truncated }
}

export interface DependencyEntry {
  name: string
  /** 声明所在节；未声明的导入为 null。 */
  section: DependencySection | null
  importers: number
  files: string[]
  version?: string
}

export function buildDependencyReport(
  manifest: PackageManifest,
  importsByFile: ReadonlyMap<string, readonly string[]>,
): {
  declared: Record<DependencySection, string[]>
  used: DependencyEntry[]
  unused: Record<DependencySection, string[]>
  missing: DependencyEntry[]
} {
  // 同一个包可能出现在多节（如 dependencies + peerDependencies）：按固定优先级记主节
  const declaredSection = new Map<string, DependencySection>()
  for (const section of DEPENDENCY_SECTIONS) {
    for (const name of manifest.sections[section].keys()) {
      if (!declaredSection.has(name)) declaredSection.set(name, section)
    }
  }

  const importers = new Map<string, string[]>()
  for (const [file, specifiers] of importsByFile) {
    const packagesInFile = new Set<string>()
    for (const specifier of specifiers) {
      const name = toPackageName(specifier)
      if (name === undefined || name === manifest.name) continue
      packagesInFile.add(name)
    }
    for (const name of packagesInFile) {
      const list = importers.get(name) ?? []
      list.push(file)
      importers.set(name, list)
    }
  }

  const compareEntry = (a: DependencyEntry, b: DependencyEntry): number =>
    b.importers - a.importers || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

  const used: DependencyEntry[] = []
  const missing: DependencyEntry[] = []
  for (const [name, files] of importers) {
    const section = declaredSection.get(name)
    if (section === undefined) {
      missing.push({
        name,
        section: null,
        importers: files.length,
        files: files.slice(0, FILES_PER_ENTRY),
      })
      continue
    }
    const version = manifest.sections[section].get(name)
    used.push({
      name,
      section,
      importers: files.length,
      files: files.slice(0, FILES_PER_ENTRY),
      ...(version !== undefined ? { version } : {}),
    })
  }
  used.sort(compareEntry)
  missing.sort(compareEntry)

  const declared = emptySections<string[]>(() => [])
  const unused = emptySections<string[]>(() => [])
  for (const section of DEPENDENCY_SECTIONS) {
    const names = [...manifest.sections[section].keys()].sort()
    declared[section] = names
    unused[section] = names.filter((name) => !importers.has(name))
  }

  return { declared, used, unused, missing }
}

export function createRepoDependenciesTool(deps: {
  pathGuard: PathGuard
  excludeDirs: readonly string[]
}): AgentTool<RepoDependenciesInput> {
  return {
    name: 'repo.dependencies',
    description:
      'Analyze package dependencies of a workspace directory. Reads package.json declarations and ' +
      'scans JS/TS imports (static import, dynamic import, require) to report: `used` declared ' +
      'packages with the files importing them, `unused` declared packages that source code never ' +
      'imports, and `missing` bare packages that are imported but not declared in any section. ' +
      'Node builtins, relative paths and non-package aliases (e.g. @/x) are excluded. Static regex ' +
      'scan, not AST: comments/strings may cause false positives. devDependencies are often CLI-only ' +
      'tools that never appear in imports — treat unused.devDependencies as a hint, not proof. Read-only.',
    inputSchema: RepoDependenciesInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 20_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    policyPaths: (input) => [input.path ?? deps.pathGuard.root],
    async execute(input) {
      const requested = input.path ?? deps.pathGuard.root
      const root = await deps.pathGuard.assertReadable(requested)
      const stat = await fs.stat(root).catch(() => undefined)
      if (!stat || !stat.isDirectory()) {
        throw new AppError(
          'INVALID_INPUT',
          `${root} is not a directory. Pass the directory containing package.json.`,
        )
      }
      const manifestPath = path.join(root, 'package.json')
      let manifestText: string
      try {
        manifestText = await fs.readFile(manifestPath, 'utf8')
      } catch {
        throw new AppError('TOOL_FAILED', `No readable package.json found in ${root}`)
      }
      let rawManifest: unknown
      try {
        rawManifest = JSON.parse(manifestText)
      } catch (err) {
        throw new AppError(
          'TOOL_FAILED',
          `package.json in ${root} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      const manifest = parseManifest(rawManifest)

      const scan = await scanSourceFiles(root, deps.excludeDirs, input.maxFiles)
      const importsByFile = new Map<string, readonly string[]>()
      for (const file of scan.files) {
        let text: string
        try {
          text = await fs.readFile(file.abs, 'utf8')
        } catch {
          continue
        }
        importsByFile.set(file.rel, extractImportSpecifiers(text))
      }

      const report = buildDependencyReport(manifest, importsByFile)
      const truncated =
        scan.truncated || report.used.length > input.limit || report.missing.length > input.limit
      return {
        root,
        package: {
          ...(manifest.name !== undefined ? { name: manifest.name } : {}),
          ...(manifest.version !== undefined ? { version: manifest.version } : {}),
          ...(manifest.packageManager !== undefined
            ? { packageManager: manifest.packageManager }
            : {}),
        },
        counts: {
          sourceFilesScanned: importsByFile.size,
          filesTruncated: scan.truncated,
          declared: new Set(Object.values(report.declared).flat()).size,
          used: report.used.length,
          missing: report.missing.length,
        },
        declared: report.declared,
        used: report.used.slice(0, input.limit),
        unused: report.unused,
        missing: report.missing.slice(0, input.limit),
        truncated,
        note:
          'Static scan over import specifiers only. devDependencies such as linters, test runners ' +
          'and type packages are often used through CLI/config files and never imported in source — ' +
          'review unused.devDependencies before removing them.',
      }
    },
  }
}
