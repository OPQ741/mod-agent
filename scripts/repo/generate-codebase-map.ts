#!/usr/bin/env node
/**
 * 生成 docs/development/codebase-map.md 里的 repo-stats 标记块。
 *
 * 覆盖：§3 src/ 各模块计数、§5 层间依赖表与环检测。
 * 块外的人工说明（职责描述、结论）不动。
 *
 * 仓库级与 src/ / tests/ 的文件数、行数统一由 repo-map.md 的根目录速查给出，
 * 这里不再重复；只保留代码库地图独有的按目录规模与依赖边。
 *
 * 用法：node scripts/repo/generate-codebase-map.ts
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

export const CODEBASE_MAP_PATH = join(root, 'docs', 'development', 'codebase-map.md')

/** 返回 Map<块名, 不含引用前缀的 markdown 内容>。 */
export function buildCodebaseMapBlocks(facts: RepositoryFacts): Map<string, string> {
  const blocks = new Map<string, string>()

  blocks.set(
    'src-modules',
    renderTable(
      ['目录', 'TS 文件', '非空行', '最大的文件（行）'],
      facts.modules.map((module) => [
        `\`${module.label}\``,
        formatNumber(module.files),
        formatNumber(module.lines),
        `\`${module.largest.path}\`（${formatNumber(module.largest.lines)}）`,
      ]),
    ),
  )

  const { dependencies, cycles } = facts.layers
  const depTable = renderTable(
    ['层', '依赖的层', '目标模块数', '被依赖层数'],
    dependencies.map((entry) => [
      `\`${entry.layer}\``,
      entry.deps.length > 0 ? entry.deps.map((dep) => `\`${dep}\``).join(', ') : '仅自身',
      formatNumber(entry.targetModules),
      formatNumber(entry.dependedBy),
    ]),
  )
  const cycleLine =
    cycles.length > 0
      ? `环检测：**发现 ${cycles.length} 处层间循环依赖**：${cycles
          .map((cycle) => cycle.map((layer) => `\`${layer}\``).join(' → '))
          .join('；')}。`
      : '环检测：未发现层间循环依赖。'
  blocks.set('layer-deps', `${depTable}\n\n${cycleLine}`)

  return blocks
}

/** 生成并写回 docs/development/codebase-map.md；返回是否有改动。 */
export async function syncCodebaseMap(facts: RepositoryFacts = scanRepository()): Promise<boolean> {
  const options = await resolveMarkdownOptions(CODEBASE_MAP_PATH)
  const text = readFileSync(CODEBASE_MAP_PATH, 'utf8')
  const next = await applyBlocks(text, buildCodebaseMapBlocks(facts), options)
  if (next === text) return false
  writeFileSync(CODEBASE_MAP_PATH, next, 'utf8')
  return true
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const changed = await syncCodebaseMap()
  console.log(
    ok(
      changed
        ? 'docs/development/codebase-map.md 已更新'
        : 'docs/development/codebase-map.md 已是最新',
    ),
  )
}
