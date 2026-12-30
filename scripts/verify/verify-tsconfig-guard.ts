#!/usr/bin/env node
/**
 * 守卫 `tsconfig.json` 的严格档位。
 *
 * 为什么要单独守一道：
 * 类型检查的强度全靠 tsconfig 里那十几个开关。把 `strict` 或
 * `noUncheckedIndexedAccess` 改成 `false`，`pnpm run typecheck` 依然"通过"，
 * 而且 CI 全绿 —— 只是从那一刻起，一整类错误不再被报告。这类退化没有任何
 * 运行期信号，只能靠一条把"档位"当契约验的检查来拦。
 *
 * 检查三件事：
 * 1. 必需开启（或必需关闭）的编译器选项仍然是期望值；
 * 2. `include` 仍然覆盖 src / tests / evals / scripts 四个目录；
 * 3. 这四个目录下的每个 .ts/.mts/.cts 文件都真的进了编译列表 ——
 *    防止有人用 `exclude` 或改 include 把某个文件"排除在检查之外"。
 *
 * 用法：node scripts/verify/verify-tsconfig-guard.ts
 * 退出码：任一检查不通过时为 1。
 */

import { readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { ok, paint } from '../lib/term.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const configPath = join(root, 'tsconfig.json')

/**
 * 期望的编译器选项。
 *
 * `true` / `false` 是"必须等于这个值"；`undefined` 表示 tsconfig 里没写时
 * 也接受（TypeScript 的默认值就是该语义）。
 */
const REQUIRED_OPTIONS: ReadonlyArray<readonly [keyof ts.CompilerOptions, unknown]> = [
  ['strict', true],
  ['noUncheckedIndexedAccess', true],
  ['noImplicitOverride', true],
  ['noImplicitReturns', true],
  ['noFallthroughCasesInSwitch', true],
  ['noUnusedLocals', true],
  ['noUnusedParameters', true],
  ['allowUnreachableCode', false],
  ['allowUnusedLabels', false],
  ['noUncheckedSideEffectImports', true],
  // 区分"可选属性缺省"与"显式 undefined"：不然 `{ ...defaults, ...partial }` 会把
  // 默认值抹成 undefined 而类型上完全看不出来（本轮修掉的预算合并就是这一类）。
  ['exactOptionalPropertyTypes', true],
  ['moduleDetection', ts.ModuleDetectionKind.Force],
  ['verbatimModuleSyntax', true],
  ['isolatedModules', true],
  ['forceConsistentCasingInFileNames', true],
  // 全屏 TUI 用 React Ink（JSX）渲染；JSX 变换必须保持自动运行时，别退回 classic（需要 React 全局）。
  ['jsx', ts.JsxEmit.ReactJSX],
  // scripts/ 与 evals/ 由 Node 原生 type stripping 直接运行，相对导入必须写显式 `.ts`
  // 扩展名；没有这个选项 tsc 会对每条 `.ts` 导入报 TS5097，于是有人干脆把它关掉或改回 `.mjs`。
  ['allowImportingTsExtensions', true],
]

/** 必须被类型检查覆盖的目录（相对仓库根）。 */
const REQUIRED_DIRS = ['src', 'tests', 'evals', 'scripts']

function fail(message: string): void {
  console.error(`\n${paint.red('✗')} ${message}`)
  process.exitCode = 1
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) out.push(...collectTsFiles(full))
    else if (/\.(ts|mts|cts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

// ---- 1. 读取并解析 tsconfig（走 TypeScript 自己的解析器，兼容注释与 extends）----
const readResult = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file))
if (readResult.error) {
  console.error(paint.red(ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n')))
  process.exit(1)
}

const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, root, undefined, configPath)
for (const diagnostic of parsed.errors) {
  console.error(paint.red(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')))
}
if (parsed.errors.length > 0) process.exit(1)

// ---- 2. 严格档位 ----
for (const [option, expected] of REQUIRED_OPTIONS) {
  const actual = parsed.options[option]
  if (actual !== expected) {
    fail(
      `tsconfig 的 ${option} 期望为 ${JSON.stringify(expected)}，实际为 ${JSON.stringify(actual)}；` +
        '放宽严格档位会让类型检查漏掉整类错误，不允许在未修改本脚本的情况下改小。',
    )
  }
}

// ---- 3. 源目录全部进入编译列表 ----
const included = new Set(parsed.fileNames.map((file) => resolve(file)))
for (const dir of REQUIRED_DIRS) {
  const dirPath = join(root, dir)
  let files: string[]
  try {
    files = collectTsFiles(dirPath)
  } catch {
    // 目录不存在（如 scripts 下没有 .ts）不是错误：拿不到就是没有文件要检查
    continue
  }
  const skipped = files
    .map((file) => resolve(file))
    .filter((file) => !included.has(file))
    .map((file) => relative(root, file).replace(/\\/g, '/'))

  for (const file of skipped) {
    fail(
      `${file} 不在 tsconfig 的编译列表里：类型检查与类型感知 lint 都不会看它。` +
        '请把它加入 include，或明确说明它为什么不该被检查。',
    )
  }
}

if (process.exitCode === 1) {
  console.error(`\n${paint.red('✗')} tsconfig 检查未通过`)
  process.exit(1)
}

console.log(
  ok(
    `tsconfig 检查通过 · ${REQUIRED_OPTIONS.length} 项严格档位齐全，覆盖 ${parsed.fileNames.length} 个文件`,
  ),
)
