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
 * 用法：node scripts/repo/scan-repository.mjs（打印 JSON 摘要，便于排查）
 * 平时由 generate-*.mjs 与 verify-repo-docs.mjs 导入使用。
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

const isTextFile = (path) => {
  const base = posix.basename(path)
  if (base === 'Dockerfile' || base === '.nvmrc' || base === 'Makefile') return true
  const dot = base.lastIndexOf('.')
  return dot !== -1 && TEXT_EXTENSIONS.has(base.slice(dot))
}

/** 仓库内受版本控制或未被忽略的文件（相对路径，POSIX 分隔符，已排序）。 */
function listRepoFiles() {
  const output = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  const seen = new Set()
  for (const rel of output.split('\0')) {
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

const lineCache = new Map()

/** 文件的非空行数；非文本文件返回 undefined。 */
function countNonBlankLines(rel) {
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

const sumLines = (files) => files.reduce((total, rel) => total + (countNonBlankLines(rel) ?? 0), 0)

const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// ---- 依赖边：解析 src/ 下的 import，按顶层目录（层）聚合 ----

const IMPORT_PATTERNS = [
  /\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /^\s*import\s+['"]([^'"]+)['"]/gm,
]

function layerOf(relPath) {
  const parts = relPath.split('/')
  if (parts[0] !== 'src' || parts.length < 2) return undefined
  return parts.length === 2 ? '(root)' : parts[1]
}

function scanLayerDependencies(srcTsFiles) {
  /** @type {Map<string, Set<string>>} 层 → 依赖的层 */
  const layerEdges = new Map()
  /** @type {Map<string, Set<string>>} 层 → 被引入的不同模块（文件） */
  const layerTargets = new Map()

  for (const file of srcTsFiles) {
    const fromLayer = layerOf(file)
    if (!fromLayer) continue
    const text = readFileSync(join(root, file), 'utf8')
    if (!layerEdges.has(fromLayer)) layerEdges.set(fromLayer, new Set())
    if (!layerTargets.has(fromLayer)) layerTargets.set(fromLayer, new Set())
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0
      for (const match of text.matchAll(pattern)) {
        const spec = match[1]
        if (!spec.startsWith('.')) continue
        const resolved = posix.normalize(posix.join(posix.dirname(file), spec))
        const toLayer = layerOf(resolved)
        if (!toLayer) continue
        if (toLayer === fromLayer) continue
        layerEdges.get(fromLayer).add(toLayer)
        layerTargets.get(fromLayer).add(resolved)
      }
    }
  }

  const layers = [...layerEdges.keys()].sort(byPath)
  const dependencies = layers.map((layer) => ({
    layer,
    deps: [...layerEdges.get(layer)].sort(byPath),
    targetModules: layerTargets.get(layer).size,
  }))
  const dependedByCount = new Map(layers.map((layer) => [layer, 0]))
  for (const { deps } of dependencies) {
    for (const dep of deps) {
      if (dependedByCount.has(dep)) dependedByCount.set(dep, dependedByCount.get(dep) + 1)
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

function findLayerCycles(edges) {
  const cycles = []
  const seen = new Set()
  const stack = []
  const visiting = new Set()

  const visit = (node) => {
    visiting.add(node)
    stack.push(node)
    for (const next of [...(edges.get(node) ?? [])].sort(byPath)) {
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

export function scanRepository() {
  const files = listRepoFiles()
  const pick = (predicate) => files.filter(predicate)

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
  const scriptFiles = pick((f) => /^scripts\/.+\.mjs$/.test(f))

  // evals/cases/*.json 的场景数（一条用例一个文件）
  const evalCases = files.filter((f) => /^evals\/cases\/[^/]+\.json$/.test(f)).length

  // src/ 顶层目录（以及直接放在 src/ 下的根文件）逐个统计
  const moduleMap = new Map()
  for (const file of srcTsFiles) {
    const key = layerOf(file) ?? '(root)'
    if (!moduleMap.has(key)) moduleMap.set(key, [])
    moduleMap.get(key).push(file)
  }
  const modules = [...moduleMap.entries()]
    .sort(([a], [b]) => (a === '(root)' ? 1 : b === '(root)' ? -1 : byPath(a, b)))
    .map(([name, moduleFiles]) => {
      const ranked = moduleFiles
        .map((rel) => ({ path: rel.replace(/^src\//, ''), lines: countNonBlankLines(rel) ?? 0 }))
        .sort((a, b) => b.lines - a.lines || byPath(a.path, b.path))
      return {
        name,
        label: name === '(root)' ? 'src/*.ts' : `src/${name}/`,
        files: moduleFiles.length,
        lines: sumLines(moduleFiles),
        largest: ranked[0],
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
  const topLevel = TOP_LEVEL_GROUPS.map((prefix) => {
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
      .map((rel) => ({ path: rel, lines: countNonBlankLines(rel) ?? 0 }))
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
