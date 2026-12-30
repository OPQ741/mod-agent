#!/usr/bin/env node
/**
 * 生成 docs/development/repo-map.md 里的 repo-stats 标记块。
 *
 * 只改标记块内的数据（文件数、脚本清单、workflow 清单、文档集计数），
 * 块外的人工说明不动。块缺失或出现未知块时直接报错，避免静默产出半成品。
 *
 * 用法：node scripts/repo/generate-repo-map.ts
 * 平时通过 `pnpm run repo:sync` 调用。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  applyBlocks,
  formatNumber,
  renderTable,
  resolveMarkdownOptions,
} from './markdown-blocks.ts'
import { ok } from '../lib/term.ts'
import { root, scanRepository, type RepositoryFacts } from './scan-repository.ts'

export const REPO_MAP_PATH = join(root, 'docs', 'development', 'repo-map.md')

/** 返回 Map<块名, 不含引用前缀的 markdown 内容>。 */
export function buildRepoMapBlocks(facts: RepositoryFacts): Map<string, string> {
  const blocks = new Map<string, string>()

  blocks.set(
    'counts',
    `仓库 ${facts.trackedFiles} 个受版本控制的文件，\`src/\` ${facts.src.tsFiles} 个 TS 文件。`,
  )

  blocks.set(
    'root-sizes',
    renderTable(
      ['路径', '实际数量'],
      [
        ['`src/`', `${facts.src.tsFiles} 个 TS 文件`],
        ['`tests/`', `${facts.tests.files} 个测试文件（另有 ${facts.tests.fixtures} 个 fixture）`],
        ['`evals/cases/`', `${facts.evals.cases} 个端到端场景`],
        [
          '`docs/`',
          `${facts.docs.pages} 篇正文 · ${facts.docs.audit} 份档案 · ${facts.docs.publicFiles} 个 \`public/\` 文件`,
        ],
        ['`scripts/`', `${facts.scripts.length} 个 \`.ts\` 脚本`],
        ['`.github/workflows/`', `${facts.workflows.length} 个 workflow`],
      ],
    ),
  )

  blocks.set(
    'scripts-inventory',
    renderTable(
      ['脚本', '非空行'],
      facts.scripts.map((script) => [`\`${script.path}\``, formatNumber(script.lines)]),
    ),
  )

  blocks.set(
    'workflows-inventory',
    `共 ${facts.workflows.length} 个 workflow：${facts.workflows.map((name) => `\`${name}\``).join('、')}。`,
  )

  blocks.set(
    'docs-inventory',
    `\`docs/**/*.md\` 正文 ${facts.docs.pages} 篇 · \`docs/audit/*.md\` 档案 ${facts.docs.audit} 份 · \`docs/public/\` 文件 ${facts.docs.publicFiles} 个。`,
  )

  return blocks
}

/** 生成并写回 docs/development/repo-map.md；返回是否有改动。 */
export async function syncRepoMap(facts: RepositoryFacts = scanRepository()): Promise<boolean> {
  const options = await resolveMarkdownOptions(REPO_MAP_PATH)
  const text = readFileSync(REPO_MAP_PATH, 'utf8')
  const next = await applyBlocks(text, buildRepoMapBlocks(facts), options)
  if (next === text) return false
  writeFileSync(REPO_MAP_PATH, next, 'utf8')
  return true
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const changed = await syncRepoMap()
  console.log(
    ok(changed ? 'docs/development/repo-map.md 已更新' : 'docs/development/repo-map.md 已是最新'),
  )
}
