#!/usr/bin/env node
/**
 * 校验 docs/development/repo-map.md 与 docs/development/codebase-map.md 的「当前态」没有偏离仓库实际。
 *
 * 检查项：
 * 1. 生成块与重新扫描仓库得到的结果逐字一致（表格列宽走同一套 Prettier 格式化）；
 *    不一致时指出块名、第一处差异行，并提示运行 `pnpm run repo:sync`。
 * 2. 当前态段落（两份文档在 `<!-- repo-stats:historical-start -->` 之前的部分，
 *    跳过围栏代码块）里反引号标出的仓库路径必须真实存在；历史快照段落不受校验。
 *
 * 用法：node scripts/repo/verify-repo-docs.ts
 * 退出码：发现漂移或失效路径时为 1。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildCodebaseMapBlocks, CODEBASE_MAP_PATH } from './generate-codebase-map.ts'
import { buildRepoMapBlocks, REPO_MAP_PATH } from './generate-repo-map.ts'
import {
  applyBlocks,
  extractBlocks,
  formatBlockContent,
  HISTORICAL_MARKER,
  resolveMarkdownOptions,
} from './markdown-blocks.ts'
import { fail, ok, paint } from '../lib/term.ts'
import { root, scanRepository, type RepositoryFacts } from './scan-repository.ts'

const problems: string[] = []

/**
 * 文档里确实写了、但当前检出中不存在的路径。
 * 每一条都要写明原因，不允许为了让校验变绿而随意添加。
 */
const PATH_ALLOWLIST = new Map([
  ['docs/audit', '历史档案目录：带日期、冻结不回改，部分检出/分支里可能没有；不参与站点构建'],
  ['evals/math', '检索评测数据集目录：文档描述为检索基线的存放位置，部分检出里未随仓库分发'],
  ['.mod/settings.json', '运行时产物：只有本地初始化后才会生成，.mod/ 其余内容被 gitignore'],
  ['docker-install', '本机安装 Docker 时留下的日志目录（未入库，可随时删除），文档只是说明用途'],
  ['.mod', '运行时产物目录（被 gitignore，首次运行 CLI 前不存在），文档用它说明运行时落在哪里'],
  ['.research', '本地研究数据目录（被 gitignore，不入库），文档仅说明它属于临时目录'],
])

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function firstDifferentLine(expected: string, actual: string): string {
  const a = expected.split('\n')
  const b = actual.split('\n')
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) {
      return `第 ${i + 1} 行：期望 ${JSON.stringify(a[i] ?? '<无>')}，实际 ${JSON.stringify(b[i] ?? '<无>')}`
    }
  }
  return ''
}

// ---- 1. 生成块必须与扫描结果一致 ----

async function checkBlocks(
  docPath: string,
  expectedBlocks: ReadonlyMap<string, string>,
): Promise<void> {
  const label = docPath.replace(root, '').replaceAll('\\', '/').replace(/^\//, '')
  const options = await resolveMarkdownOptions(docPath)
  const text = readFileSync(docPath, 'utf8')
  let existing
  try {
    existing = extractBlocks(text)
  } catch (error) {
    problems.push(`${label}：${errorText(error)}`)
    return
  }
  for (const [name, expectedRaw] of expectedBlocks) {
    const block = existing.get(name)
    if (!block) {
      problems.push(
        `${label}：缺少生成块 name="${name}"（运行 pnpm run repo:sync 可补齐后手工确认）`,
      )
      continue
    }
    const expected = await formatBlockContent(expectedRaw, options)
    if (block.content !== expected) {
      problems.push(
        `${label} 生成块 name="${name}" 与仓库实际不一致（运行 pnpm run repo:sync）：${firstDifferentLine(expected, block.content)}`,
      )
    }
  }
  for (const name of existing.keys()) {
    if (!expectedBlocks.has(name)) {
      problems.push(`${label}：存在未知生成块 name="${name}"，脚本不会维护它`)
    }
  }
  // 兜底：走一遍 applyBlocks，确保整篇重写也能收敛（捕获脏换行 / 多余空行等问题）
  try {
    const next = await applyBlocks(text, expectedBlocks, options)
    if (next !== text && problems.every((message) => !message.startsWith(`${label}`))) {
      problems.push(`${label}：生成块周边的换行/空行与生成结果不一致（运行 pnpm run repo:sync）`)
    }
  } catch (error) {
    problems.push(`${label}：${errorText(error)}`)
  }
}

// ---- 2. 当前态段落里的仓库路径必须存在 ----

const PATH_PREFIXES = [
  'src/',
  'tests/',
  'scripts/',
  'docs/',
  'evals/',
  'infra/',
  '.github/',
  '.husky/',
  '.devcontainer/',
  '.vscode/',
  '.agents/',
  '.claude/',
  '.mod/',
]
const ROOT_FILES = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'tsconfig.json',
  'eslint.config.mjs',
  'commitlint.config.mjs',
  'lint-staged.config.mjs',
  'vitest.config.ts',
  'Makefile',
  'AGENTS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'README.md',
  'CODEOWNERS',
])

function looksLikePath(token: string): boolean {
  if (/[*{}<>|\s()[\]]/.test(token)) return false
  if (PATH_PREFIXES.some((prefix) => token.startsWith(prefix))) return true
  if (token.startsWith('.')) return true
  return ROOT_FILES.has(token)
}

function checkPaths(docPath: string): void {
  const label = docPath.replace(root, '').replaceAll('\\', '/').replace(/^\//, '')
  const raw = readFileSync(docPath, 'utf8')
  const historicalAt = raw.indexOf(HISTORICAL_MARKER)
  const live = historicalAt === -1 ? raw : raw.slice(0, historicalAt)
  const lines = live.split('\n')
  let inFence = false
  const missing = new Map<string, number>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      // 去掉行内锚点与包裹用的末尾标点
      const token = (match[1] ?? '')
        .trim()
        .replace(/[，。；、]+$/, '')
        .replace(/#.*$/, '')
      const normalized = token.replace(/^\.\//, '').replace(/\/+$/, '')
      if (!normalized || PATH_ALLOWLIST.has(normalized)) continue
      // 纯扩展名（`.mjs`、`.ts` 等）是正文在说文件类型，不是路径
      if (/^\.[a-z0-9]+$/i.test(token)) continue
      if (!looksLikePath(token)) continue
      if (!existsSync(join(root, normalized))) {
        if (!missing.has(normalized)) missing.set(normalized, i + 1)
      }
    }
  }
  for (const [token, line] of missing) {
    problems.push(
      `${label}:${line}：引用的仓库路径 \`${token}\` 不存在（当前态段落里的路径必须真实存在）`,
    )
  }
}

// ---- 执行 ----

const facts = scanRepository()

const DOC_TARGETS: ReadonlyArray<[string, (facts: RepositoryFacts) => Map<string, string>]> = [
  [REPO_MAP_PATH, buildRepoMapBlocks],
  [CODEBASE_MAP_PATH, buildCodebaseMapBlocks],
]

for (const [docPath, buildBlocks] of DOC_TARGETS) {
  await checkBlocks(docPath, buildBlocks(facts))
  checkPaths(docPath)
}

if (problems.length > 0) {
  console.error(`\n${paint.red(`仓库文档与代码不一致，共 ${problems.length} 处：`)}\n`)
  for (const problem of problems) console.error(`  ${fail(problem)}`)
  process.exit(1)
}

console.log(
  ok(
    `仓库文档检查通过 · repo-map ${extractBlocks(readFileSync(REPO_MAP_PATH, 'utf8')).size} 块 / codebase-map ${extractBlocks(readFileSync(CODEBASE_MAP_PATH, 'utf8')).size} 块均为最新`,
  ),
)
