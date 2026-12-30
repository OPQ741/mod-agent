#!/usr/bin/env node
/**
 * 扫描仓库事实，供 repo-map / codebase-map 的生成块与校验脚本共用。
 *
 * 设计约束：
 * - 文件集合取自 `git ls-files --cached --others --exclude-standard`：
 *   遵循 .gitignore，未提交的新文件也会计入（本地 lint 与 CI 看到的数字一致）。
 * - 输出不含时间戳、commit SHA 等每次运行都会变的值，保证可重复、可逐字节比对。
 * - 行数统一计「非空行」（split 后去掉 trim 为空的行），与 codebase-map 原有口径一致。
 *
 * 用法：node scripts/repo/scan-repository.ts（打印 JSON 摘要，便于排查）
 * 平时由 generate-*.ts 与 verify-repo-docs.ts 导入使用。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.yml',
  '.yaml',
  '.css',
  '.html',
  '.txt',
  '.sh',
])

/** `scripts/` 下的一个脚本及其非空行数。 */
export interface ScriptFact {
  path: string
  lines: number
}

/** `src/` 一个顶层模块的统计。 */
export interface ModuleFact {
  name: string
  label: string
  files: number
  lines: number
  largest: { path: string; lines: number }
}

/** 顶层目录组的统计。 */
export interface TopLevelFact {
  path: string
  files: number
  lines: number
}

/** 一层的依赖汇总。 */
export interface LayerDependency {
  layer: string
  deps: string[]
  targetModules: number
  dependedBy: number
}

/** `scanRepository()` 的完整返回值（repo-map / codebase-map 生成块的事实来源）。 */
export interface RepositoryFacts {
  trackedFiles: number
  src: { tsFiles: number; lines: number }
  tests: { files: number; fixtures: number; lines: number }
  docs: { pages: number; audit: number; publicFiles: number }
  evals: { cases: number }
  workflows: string[]
  scripts: ScriptFact[]
  modules: ModuleFact[]
  topLevel: TopLevelFact[]
  layers: { dependencies: LayerDependency[]; cycles: string[][] }
}

const isTextFile = (path: string): boolean => {
  const base = posix.basename(path)
  if (base === 'Dockerfile' || base === '.nvmrc' || base === 'Makefile') return true
  const dot = base.lastIndexOf('.')
  return dot !== -1 && TEXT_EXTENSIONS.has(base.slice(dot))
}

/** 仓库内受版本控制或未被忽略的文件（相对路径，POSIX 分隔符，已排序）。 */
function listRepoFiles(): string[] {
  const output = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  const seen = new Set<string>()
  // `-z` 输出以 NUL（\0）分隔，不用 \n 拆分，避免文件名里的换行被误拆。
  for (const rel of output.split(String.fromCharCode(0))) {
    if (!rel) continue
    try {
      // 已删除但尚未 git rm 的条目不在磁盘上，跳过
      if (statSync(join(root, rel)).isFile()) seen.add(rel)
    } catch {
      // 忽略
    }
  }
  return [...seen].sort()
}

const lineCache = new Map<string, number | undefined>()

/** 文件的非空行数；非文本文件返回 undefined。 */
function countNonBlankLines(rel: string): number | undefined {
  if (lineCache.has(rel)) return lineCache.get(rel)
  if (!isTextFile(rel)) {
    lineCache.set(rel, undefined)
    return undefined
  }
  const text = readFileSync(join(root, rel), 'utf8')
  const count = text.split(/\r?\n/).filter((line) => line.trim() !== '').length
  lineCache.set(rel, count)
  return count
}

const sumLines = (files: readonly string[]): number =>
  files.reduce<number>((total, rel) => total + (countNonBlankLines(rel) ?? 0), 0)

const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

// ---- 依赖边：解析 src/ 下的 import，按顶层目录（层）聚合 ----

const IMPORT_PATTERNS = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /^\s*import\s+['"]([^'"]+)['"]/gm,
]

function layerOf(relPath: string): string | undefined {
  const parts = relPath.split('/')
  if (parts[0] !== 'src' || parts.length < 2) return undefined
  return parts.length === 2 ? '(root)' : parts[1]
}

function ensureSet(map: Map<string, Set<string>>, key: string): Set<string> {
  let bucket = map.get(key)
  if (!bucket) {
    bucket = new Set()
    map.set(key, bucket)
  }
  return bucket
}

function scanLayerDependencies(srcTsFiles: readonly string[]): {
  dependencies: LayerDependency[]
  cycles: string[][]
} {
  /** 层 → 依赖的层 */
  const layerEdges = new Map<string, Set<string>>()
  /** 层 → 被引入的不同模块（文件） */
  const layerTargets = new Map<string, Set<string>>()

  for (const file of srcTsFiles) {
    const fromLayer = layerOf(file)
    if (!fromLayer) continue
    const text = readFileSync(join(root, file), 'utf8')
    ensureSet(layerEdges, fromLayer)
    ensureSet(layerTargets, fromLayer)
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0
      for (const match of text.matchAll(pattern)) {
        const spec = match[1]
        if (spec === undefined || !spec.startsWith('.')) continue
        const resolved = posix.normalize(posix.join(posix.dirname(file), spec))
        const toLayer = layerOf(resolved)
        if (!toLayer) continue
        if (toLayer === fromLayer) continue
        ensureSet(layerEdges, fromLayer).add(toLayer)
        ensureSet(layerTargets, fromLayer).add(resolved)
      }
    }
  }

  const layers = [...layerEdges.keys()].sort(byPath)
  const dependencies = layers.map((layer) => ({
    layer,
    deps: [...(layerEdges.get(layer) ?? new Set<string>())].sort(byPath),
    targetModules: layerTargets.get(layer)?.size ?? 0,
  }))
  const dependedByCount = new Map(layers.map((layer) => [layer, 0]))
  for (const { deps } of dependencies) {
    for (const dep of deps) {
      dependedByCount.set(dep, (dependedByCount.get(dep) ?? 0) + 1)
    }
  }
  const cycles = findLayerCycles(layerEdges)
  return {
    dependencies: dependencies.map((entry) => ({
      ...entry,
      dependedBy: dependedByCount.get(entry.layer) ?? 0,
    })),
    cycles,
  }
}

function findLayerCycles(edges: ReadonlyMap<string, Set<string>>): string[][] {
  const cycles: string[][] = []
  const seen = new Set<string>()
  const stack: string[] = []
  const visiting = new Set<string>()

  const visit = (node: string): void => {
    visiting.add(node)
    stack.push(node)
    for (const next of [...(edges.get(node) ?? new Set<string>())].sort(byPath)) {
      if (visiting.has(next)) {
        const cycle = [...stack.slice(stack.indexOf(next)), next]
        const key = cycle.join('→')
        if (!seen.has(key)) {
          seen.add(key)
          cycles.push(cycle)
        }
      } else if (edges.has(next)) {
        visit(next)
      }
    }
    stack.pop()
    visiting.delete(node)
  }

  for (const node of [...edges.keys()].sort(byPath)) {
    if (!visiting.has(node)) visit(node)
  }
  return cycles
}

// ---- 汇总 ----

export function scanRepository(): RepositoryFacts {
  const files = listRepoFiles()
  const pick = (predicate: (file: string) => boolean): string[] => files.filter(predicate)

  const srcTsFiles = pick((f) => f.startsWith('src/') && f.endsWith('.ts'))
  const testFiles = pick((f) => /^tests\/.*\.test\.ts$/.test(f))
  const fixtureFiles = pick((f) => f.startsWith('tests/fixtures/'))
  // 正文按目录拆进 guide/ concepts/ development/ reference/，根下另有 index 等页面；audit/ 单算
  const docsPages = pick(
    (f) =>
      f.startsWith('docs/') &&
      f.endsWith('.md') &&
      !f.startsWith('docs/audit/') &&
      !f.startsWith('docs/public/') &&
      !f.startsWith('docs/.vitepress/'),
  )
  const auditDocs = pick((f) => /^docs\/audit\/.*\.md$/.test(f))
  const publicFiles = pick((f) => f.startsWith('docs/public/'))
  const workflowFiles = pick((f) => /^\.github\/workflows\/.+\.ya?ml$/.test(f))
  const scriptFiles = pick((f) => /^scripts\/.+\.ts$/.test(f))

  // evals/cases/*.json 的场景数（一条用例一个文件）
  const evalCases = files.filter((f) => /^evals\/cases\/[^/]+\.json$/.test(f)).length

  // src/ 顶层目录（以及直接放在 src/ 下的根文件）逐个统计
  const moduleMap = new Map<string, string[]>()
  for (const file of srcTsFiles) {
    const key = layerOf(file) ?? '(root)'
    const bucket = moduleMap.get(key)
    if (bucket) bucket.push(file)
    else moduleMap.set(key, [file])
  }
  const modules = [...moduleMap.entries()]
    .sort(([a], [b]) => (a === '(root)' ? 1 : b === '(root)' ? -1 : byPath(a, b)))
    .map(([name, moduleFiles]): ModuleFact => {
      const ranked = moduleFiles
        .map((rel) => ({ path: rel.replace(/^src\//, ''), lines: countNonBlankLines(rel) ?? 0 }))
        .sort((a, b) => b.lines - a.lines || byPath(a.path, b.path))
      return {
        name,
        label: name === '(root)' ? 'src/*.ts' : `src/${name}/`,
        files: moduleFiles.length,
        lines: sumLines(moduleFiles),
        largest: ranked[0] ?? { path: name, lines: 0 },
      }
    })

  // 顶层目录组（codebase-map §2）
  const TOP_LEVEL_GROUPS = [
    'src/',
    'tests/',
    'docs/',
    'evals/',
    'scripts/',
    '.github/',
    '.husky/',
    '.devcontainer/',
    '.vscode/',
    'infra/',
  ]
  const topLevel = TOP_LEVEL_GROUPS.map((prefix): TopLevelFact => {
    const groupFiles = files.filter((f) => f.startsWith(prefix))
    return {
      path: prefix,
      files: groupFiles.length,
      lines: sumLines(groupFiles),
    }
  })

  return {
    trackedFiles: files.length,
    src: { tsFiles: srcTsFiles.length, lines: sumLines(srcTsFiles) },
    tests: {
      files: testFiles.length,
      fixtures: fixtureFiles.length,
      lines: sumLines(testFiles),
    },
    docs: {
      pages: docsPages.length,
      audit: auditDocs.length,
      publicFiles: publicFiles.length,
    },
    evals: { cases: evalCases },
    workflows: workflowFiles.map((f) => f.replace(/^\.github\/workflows\//, '')).sort(byPath),
    scripts: scriptFiles
      .map((rel): ScriptFact => ({ path: rel, lines: countNonBlankLines(rel) ?? 0 }))
      .sort((a, b) => byPath(a.path, b.path)),
    modules,
    topLevel,
    layers: scanLayerDependencies(srcTsFiles),
  }
}

// 直接执行时打印 JSON 摘要，方便写文档或排查数字
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(scanRepository(), null, 2))
}
