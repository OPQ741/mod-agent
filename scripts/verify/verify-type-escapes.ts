#!/usr/bin/env node
/**
 * 扫描"绕过类型系统"的写法。
 *
 * 类型检查能挡住错误的前提是代码没有主动关掉它。下面三类写法会把
 * 一整片代码变成无类型区域，而且不会留下任何运行期痕迹：
 *
 * - `@ts-nocheck` / `@ts-ignore`：整文件或整行跳过检查，最常见的"让 CI 变绿"手段；
 * - `@ts-expect-error` 不带说明：报错被吞掉，而没人知道它为什么该报错；
 * - `as any` / `: any` / `<any>`：把值降级成任意类型，之后所有字段访问都失去保护。
 *
 * 约定：
 * - `src/` 里三类全部禁止；
 * - `tests/` / `evals/` 里禁止 `@ts-ignore`、`@ts-nocheck` 与裸 `@ts-expect-error`，
 *   但允许 `as any`（测试有时必须构造非法输入）。
 *
 * 用法：node scripts/verify/verify-type-escapes.ts
 * 退出码：发现违规时为 1。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, ok, paint } from '../lib/term.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 目录规则：`strictAny` 决定是否禁止 any 逃逸。 */
const TARGETS = [
  { dir: 'src', strictAny: true },
  { dir: 'tests', strictAny: false },
  { dir: 'evals', strictAny: false },
]

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) out.push(...collectTsFiles(full))
    else if (/\.(ts|mts|cts)$/.test(name)) out.push(full)
  }
  return out
}

/** `@ts-expect-error` 后面必须有说明文字（`-` / `—` / `:` 之后非空）。 */
const TS_EXPECT_WITH_REASON = /@ts-expect-error\s+(?:--?|—|:)\s*\S/

const ANY_PATTERNS = [
  { re: /\bas\s+any\b/, label: 'as any' },
  { re: /:\s*any\b/, label: ': any' },
  { re: /<any>/, label: '<any>' },
  { re: /\bany\[\]/, label: 'any[]' },
]

const violations: string[] = []

for (const target of TARGETS) {
  const dirPath = join(root, target.dir)
  let files: string[]
  try {
    files = collectTsFiles(dirPath)
  } catch {
    continue
  }

  for (const file of files) {
    const rel = relative(root, file).replace(/\\/g, '/')
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line: string, index: number) => {
      const at = `${rel}:${index + 1}`

      if (/@ts-nocheck\b/.test(line)) {
        violations.push(`${at} 禁止 @ts-nocheck：整文件不参与类型检查`)
      }

      if (/@ts-ignore\b/.test(line)) {
        violations.push(`${at} 禁止 @ts-ignore：改用 @ts-expect-error 并写明原因`)
      }

      if (/@ts-expect-error\b/.test(line) && !TS_EXPECT_WITH_REASON.test(line)) {
        violations.push(`${at} @ts-expect-error 必须带原因（@ts-expect-error -- 原因）`)
      }

      if (target.strictAny) {
        for (const { re, label } of ANY_PATTERNS) {
          if (re.test(line)) violations.push(`${at} 禁止 ${label}：请用 unknown + 类型守卫收窄`)
        }
      }
    })
  }
}

if (violations.length > 0) {
  console.error(`\n${paint.red(`发现 ${violations.length} 处类型逃逸：`)}\n`)
  for (const violation of violations) console.error(`  ${fail(violation)}`)
  console.error(paint.dim('\n  这些写法会让类型检查失效，按提示改掉即可。'))
  process.exit(1)
}

console.log(ok('类型逃逸检查通过 · 没有 @ts-ignore / any 之类的漏网写法'))
