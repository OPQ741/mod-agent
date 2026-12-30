#!/usr/bin/env node
/**
 * 产物体积门禁。
 *
 * 为什么需要这个脚本：
 * 这个包的发布物是三个压缩单文件（`dist/cli/main.js`、`dist/index.js`、`dist/cli/tui.js`）。
 * 体积回退不会让任何测试变红，也不会让 lint 报警 —— 只会让用户的 `npx` 变慢、让
 * 安装体积变大。所以把它变成一道显式门禁：超预算就失败。
 *
 * 口径：
 * - 比较的是 **gzip 后的字节数**，那是用户实际传输/下载的量，不是磁盘大小；
 * - 预算取实测基线上浮约 8–12%，给正常的功能增长留余量但要拦住"顺手引入一个大依赖"；
 * - 超预算时**先查原因**（`scripts/build.ts` 的 external 名单、新增依赖、误把 dev-only
 *   模块打进产物），确认是合理增长后再抬这里的数字，并在 PR 描述里写清为什么。
 *
 * 前置条件：先 `pnpm run build`（CI 在 build job 里紧随全量构建执行）。
 * 用法：node scripts/check-bundle-size.ts
 * 退出码：任一产物缺失或超预算时为 1。
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { fail, heading, ok, paint } from './lib/term.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 预算：gzip 后字节数。2026-12-30 实测基线：305 KB / 307 KB / 159 KB / 50 KB。
 *
 * 本轮起把 ink + react（及其传递依赖）打进产物，避免运行时解析 es-toolkit/compat
 * 桶文件导致 Windows 冷启动 15–30s；main / tui 体积因此上涨约 150 KB gzip（已确认）。
 */
const BUDGETS = {
  'dist/cli/main.js': 340_000,
  'dist/index.js': 345_000,
  'dist/cli/tui.js': 175_000,
  'dist/index.d.ts': 64_000,
}

const fmt = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`

const problems: string[] = []
const rows: Array<{ file: string; gzipped: number; budget: number; delta: number; over: boolean }> =
  []

for (const [file, budget] of Object.entries(BUDGETS)) {
  let raw
  try {
    raw = readFileSync(join(root, file))
  } catch {
    problems.push(`缺少构建产物 ${file}：先跑 pnpm run build（CI 在 build job 里执行）`)
    continue
  }
  const gzipped = gzipSync(raw, { level: 9 }).length
  const delta = gzipped - budget
  rows.push({ file, gzipped, budget, delta, over: delta > 0 })
  if (delta > 0) {
    problems.push(`${file} gzip ${fmt(gzipped)} 超过预算 ${fmt(budget)}（+${fmt(delta)}）`)
  }
}

const width = Math.max(...rows.map((row) => row.file.length), 20)
console.log(heading('mod-agent', 'bundle size'))
console.log('')
for (const row of rows) {
  const mark = row.over ? paint.red('✗') : paint.green('✓')
  const size = paint.bold(fmt(row.gzipped).padStart(9))
  const budget = paint.dim(`/ ${fmt(row.budget)}`)
  const delta = row.over ? paint.red(` 超出 ${fmt(row.delta)}`) : ''
  console.log(`  ${mark} ${paint.path(row.file.padEnd(width))}  ${size} ${budget}${delta}`)
}

if (problems.length > 0) {
  console.error(`\n${paint.red(`体积超预算，共 ${problems.length} 项：`)}\n`)
  for (const problem of problems) console.error(`  ${fail(problem)}`)
  console.error(
    paint.dim(
      '\n  先排查新增依赖或误打进产物的开发期模块；确认增长合理再调 scripts/check-bundle-size.ts 的预算。\n',
    ),
  )
  process.exit(1)
}

console.log(`\n${ok(paint.dim('四个产物体积都在预算内'))}`)
