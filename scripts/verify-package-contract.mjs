#!/usr/bin/env node
/**
 * 校验 package.json 的对外契约。
 *
 * 这里的字段决定"别人怎么拿到这个包"：`bin` 错了命令就跑不起来，`exports.types`
 * 少了引用方就退化成 `any`，`files` 漏了 `dist` 发布出来就是空壳。这些错误
 * 都不会在本地 `npm test` 里暴露，只有装到别的机器上才炸 —— 所以在这里静态验。
 *
 * 检查项：
 * 1. 入口字段（bin / main / types / exports / files）指向约定的构建产物；
 * 2. `engines.node` 与 `.nvmrc` 的大版本一致（开发环境与声明不一致会掩盖兼容问题）；
 * 3. `lint` 汇总脚本包含全部子校验 —— 新增校验忘记挂进 lint 等于没有；
 * 4. 构建产物存在时，入口文件真的存在。
 *
 * 用法：node scripts/verify-package-contract.mjs
 * 退出码：任一检查不通过时为 1。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const problems = []

function check(condition, message) {
  if (!condition) problems.push(message)
}

// ---- 1. 入口字段 ----
check(pkg.type === 'module', 'package.json 的 type 必须是 "module"（源码与产物都是 ESM）')

check(pkg.bin && typeof pkg.bin === 'object', 'package.json 缺少 bin：CLI 包必须能被 npx 直接运行')
for (const [name, target] of Object.entries(pkg.bin ?? {})) {
  check(
    target === 'dist/cli/main.js',
    `bin.${name} 指向 ${String(target)}，期望 dist/cli/main.js（带 shebang 的 CLI 入口）`,
  )
}

check(pkg.main === 'dist/index.js', `main 为 ${String(pkg.main)}，期望 dist/index.js`)
check(pkg.types === 'dist/index.d.ts', `types 为 ${String(pkg.types)}，期望 dist/index.d.ts`)

const rootExport = pkg.exports?.['.']
check(
  rootExport?.types === './dist/index.d.ts',
  'exports["."].types 必须指向 ./dist/index.d.ts，否则引用方拿不到类型',
)
check(rootExport?.default === './dist/index.js', 'exports["."].default 必须指向 ./dist/index.js')

check(
  Array.isArray(pkg.files) && pkg.files.includes('dist'),
  'files 必须包含 dist：npm 发布时只带白名单内的文件',
)

// ---- 2. Node 版本一致性 ----
const nvmrcPath = join(root, '.nvmrc')
if (existsSync(nvmrcPath)) {
  const nvmMajor = readFileSync(nvmrcPath, 'utf8').trim().replace(/^v/, '').split('.')[0]
  const engineMatch = /^>=\s*(\d+)/.exec(pkg.engines?.node ?? '')
  check(Boolean(engineMatch), `engines.node 为 ${String(pkg.engines?.node)}，期望形如 >=22.12.0`)
  check(
    engineMatch?.[1] === nvmMajor,
    `.nvmrc 写的是 Node ${nvmMajor}，engines.node 写的是 ${String(pkg.engines?.node)}：` +
      '两者大版本必须一致，否则本地能跑而用户装不上（或反过来）',
  )
}

// ---- 3. lint 汇总必须包含全部子校验 ----
const REQUIRED_LINT_SCRIPTS = [
  'lint:eslint',
  'lint:md',
  'lint:links',
  'lint:agents',
  'lint:tsconfig',
  'lint:types',
  'lint:package',
  'format:check',
]
const scripts = pkg.scripts ?? {}
for (const name of REQUIRED_LINT_SCRIPTS) {
  check(typeof scripts[name] === 'string', `缺少 npm script: ${name}`)
  check(
    typeof scripts.lint === 'string' && scripts.lint.includes(name),
    `lint 汇总脚本没有包含 ${name}：新增校验不挂进 lint 就等于没有`,
  )
}

// ---- 4. 构建产物存在时，入口必须真的在 ----
if (existsSync(join(root, 'dist'))) {
  for (const entry of ['dist/cli/main.js', 'dist/index.js', 'dist/index.d.ts']) {
    check(existsSync(join(root, entry)), `dist 已存在，但缺少入口文件 ${entry}（请重新 build）`)
  }
}

if (problems.length > 0) {
  console.error(`\n发现 ${problems.length} 个 package.json 契约问题：\n`)
  for (const problem of problems) console.error(`  ✗ ${problem}`)
  process.exit(1)
}

console.log('✓ package.json 入口字段、Node 版本与 lint 汇总一致')
