#!/usr/bin/env node
/**
 * 校验 package.json 的对外契约。
 *
 * 这里的字段决定"别人怎么拿到这个包"：`bin` 错了命令就跑不起来，`exports.types`
 * 少了引用方就退化成 `any`，`files` 漏了 `dist` 发布出来就是空壳。这些错误
 * 都不会在本地 `pnpm test` 里暴露，只有装到别的机器上才炸 —— 所以在这里静态验。
 *
 * 检查项：
 * 1. 入口字段（bin / main / types / exports / files）指向约定的构建产物；
 * 2. `engines.node` 与 `.nvmrc` 的大版本一致（开发环境与声明不一致会掩盖兼容问题）；
 * 3. `lint` 汇总脚本包含全部本地子校验 —— 新增校验忘记挂进 lint 等于没有；
 *    生成块校验 `lint:repo` 例外：它只在 CI / 手动维护统计时跑，不要求挂进本地 lint；
 * 4. 构建产物存在时，入口文件真的存在；
 * 5. 包管理器契约：唯一 pnpm（packageManager / engines.pnpm / 锁文件 / preinstall 守卫），
 *    并且 scripts 里不允许再出现 npm 调用（迁移最容易漏的就是这一层）。
 *
 * 用法：node scripts/verify/verify-package-contract.ts
 * 退出码：任一检查不通过时为 1。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, ok, paint } from '../lib/term.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** package.json 里本脚本会读到的字段（其余字段不关心）。 */
interface PackageJson {
  type?: unknown
  bin?: unknown
  main?: unknown
  types?: unknown
  exports?: unknown
  files?: unknown
  engines?: { node?: unknown; pnpm?: unknown }
  scripts?: unknown
  packageManager?: unknown
  pnpm?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageJson

const problems: string[] = []

function check(condition: unknown, message: string): void {
  if (!condition) problems.push(message)
}

// ---- 1. 入口字段 ----
check(pkg.type === 'module', 'package.json 的 type 必须是 "module"（源码与产物都是 ESM）')

check(pkg.bin && typeof pkg.bin === 'object', 'package.json 缺少 bin：CLI 包必须能被 npx 直接运行')
const bin = isRecord(pkg.bin) ? pkg.bin : {}
for (const [name, target] of Object.entries(bin)) {
  check(
    target === 'dist/cli/main.js',
    `bin.${name} 指向 ${String(target)}，期望 dist/cli/main.js（带 shebang 的 CLI 入口）`,
  )
}

check(pkg.main === 'dist/index.js', `main 为 ${String(pkg.main)}，期望 dist/index.js`)
check(pkg.types === 'dist/index.d.ts', `types 为 ${String(pkg.types)}，期望 dist/index.d.ts`)

const rootExport = isRecord(pkg.exports) ? pkg.exports['.'] : undefined
check(
  isRecord(rootExport) && rootExport.types === './dist/index.d.ts',
  'exports["."].types 必须指向 ./dist/index.d.ts，否则引用方拿不到类型',
)
check(
  isRecord(rootExport) && rootExport.default === './dist/index.js',
  'exports["."].default 必须指向 ./dist/index.js',
)

check(
  Array.isArray(pkg.files) && (pkg.files as unknown[]).includes('dist'),
  'files 必须包含 dist：npm 发布时只带白名单内的文件',
)

// ---- 2. Node 版本一致性 ----
const nvmrcPath = join(root, '.nvmrc')
const enginesNode = typeof pkg.engines?.node === 'string' ? pkg.engines.node : ''
if (existsSync(nvmrcPath)) {
  const nvmMajor = readFileSync(nvmrcPath, 'utf8').trim().replace(/^v/, '').split('.')[0]
  const engineMatch = /^>=\s*(\d+)/.exec(enginesNode)
  check(Boolean(engineMatch), `engines.node 为 ${String(pkg.engines?.node)}，期望形如 >=22.18.0`)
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
  'lint:ai',
  'lint:tsconfig',
  'lint:types',
  'lint:package',
  'format:check',
]
const scripts: Record<string, unknown> = isRecord(pkg.scripts) ? pkg.scripts : {}
for (const name of REQUIRED_LINT_SCRIPTS) {
  check(typeof scripts[name] === 'string', `缺少 npm script: ${name}`)
  check(
    typeof scripts.lint === 'string' && scripts.lint.includes(name),
    `lint 汇总脚本没有包含 ${name}：新增校验不挂进 lint 就等于没有`,
  )
}
check(typeof scripts['lint:repo'] === 'string', '缺少 npm script: lint:repo（CI 与手动校验依赖）')
check(
  typeof scripts.lint === 'string' && !scripts.lint.includes('lint:repo'),
  'lint 汇总不应包含 lint:repo：生成块统计由 CI / 手动维护，本地迭代不追 repo-stats 差异',
)

// ---- 4. 构建产物存在时，入口必须真的在 ----
if (existsSync(join(root, 'dist'))) {
  for (const entry of ['dist/cli/main.js', 'dist/index.js', 'dist/index.d.ts']) {
    check(existsSync(join(root, entry)), `dist 已存在，但缺少入口文件 ${entry}（请重新 build）`)
  }
}

// ---- 5. 包管理器契约：唯一 pnpm ----
// 这些字段决定"别人拿什么装依赖"。写错不会让本地测试变红，但会让 CI 用
// --frozen-lockfile 装出一棵没被 review 过的树，或者让协作者多出一份锁文件。
const pmMatch =
  typeof pkg.packageManager === 'string' ? /^pnpm@(\d+)\.\d+\.\d+/.exec(pkg.packageManager) : null
check(
  pmMatch !== null,
  `packageManager 为 ${String(pkg.packageManager)}，期望 pnpm@<semver>：Corepack 与 CI 都靠它`,
)
check(
  typeof pkg.engines?.pnpm === 'string',
  'engines.pnpm 必须声明（npm / yarn 装依赖时会读到这条提示，属 warns 级，硬拦截靠 preinstall 守卫）',
)
const enginesPnpmMin =
  typeof pkg.engines?.pnpm === 'string' ? /^>=\s*(\d+)/.exec(pkg.engines.pnpm) : null
check(
  pmMatch !== null && enginesPnpmMin?.[1] === pmMatch[1],
  `engines.pnpm 为 ${String(pkg.engines?.pnpm)}，主版本应与 packageManager（${String(pkg.packageManager)}）一致`,
)
check(
  scripts.preinstall === 'node scripts/verify/verify-package-manager.ts',
  'preinstall 必须是包管理器守卫（scripts/verify/verify-package-manager.ts）：没有它，npm/yarn 不会报错',
)
check(existsSync(join(root, 'pnpm-lock.yaml')), '缺少 pnpm-lock.yaml：CI 用 --frozen-lockfile 安装')
for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lockb']) {
  check(!existsSync(join(root, name)), `仓库里不应存在 ${name}：唯一锁文件是 pnpm-lock.yaml`)
}
check(
  existsSync(join(root, 'pnpm-workspace.yaml')),
  '缺少 pnpm-workspace.yaml：pnpm 11 起 overrides 等设置只从这个文件读',
)
check(
  pkg.pnpm === undefined,
  'package.json 里不要再写 pnpm 字段：pnpm 11 起不再读取它（设置放 pnpm-workspace.yaml）',
)
// 迁移最容易漏的一层：scripts 里还写着 `npm run` / `npm ci`，本地跑 pnpm 时这些命令照样能跑通，
// 但会把 npm 重新拉回流程里（并生成 package-lock.json）。
for (const [name, command] of Object.entries(scripts)) {
  if (typeof command !== 'string') continue
  check(
    !/\bnpm\s+(run|ci|install|i|exec|test|audit|ls)\b/.test(command),
    `scripts.${name} 仍在调用 npm（${command}）：统一改成 pnpm`,
  )
}

if (problems.length > 0) {
  console.error(`\n${paint.red(`package.json 契约检查未通过，${problems.length} 处需要处理：`)}\n`)
  for (const problem of problems) console.error(`  ${fail(problem)}`)
  process.exit(1)
}

console.log(ok('package.json 契约检查通过'))
