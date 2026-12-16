#!/usr/bin/env node
/**
 * 包管理器守卫：这个仓库只用 pnpm。
 *
 * 为什么需要这个脚本：
 * 仓库只有一份 `pnpm-lock.yaml`。用 npm / yarn / bun 装依赖会各自解析一遍版本树、
 * 再生成第二份锁文件（`package-lock.json` / `yarn.lock`），两份锁文件描述的不是同一棵
 * 依赖树，"本地能跑、CI 装出来不一样" 这类问题就再也说不清了。`packageManager` 字段
 * 只有开了 Corepack 才拦得住，`engines` 只是警告，所以这里挂到 `preinstall` 上：
 * 任何包管理器装依赖时都会先跑它，不是 pnpm 就直接失败。
 *
 * 用法：
 *   - 由 `package.json` 的 `preinstall` 自动调用，不需要手动跑；
 *   - 直接 `node scripts/verify/verify-package-manager.mjs` 只做静态检查（锁文件与 packageManager 字段）。
 *
 * 逃生阀：`MOD_AGENT_ALLOW_FOREIGN_PM=1`。只在迁移排查、紧急发布这类场景用，
 * 用完之后要补一次 `pnpm install` 把锁文件拉回正轨。
 *
 * 退出码：包管理器不是 pnpm、或仓库里存在其它锁文件时为 1。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const userAgent = process.env['npm_config_user_agent'] ?? ''
// user agent 形如 `pnpm/12.25.1 npm/? node/v22.23.2 win32 x64`
const agentName = /^([^\s/]+)\//.exec(userAgent)?.[1] ?? ''
const bypassed = process.env['MOD_AGENT_ALLOW_FOREIGN_PM'] === '1'

const problems = []

// ---- 1. 包管理器身份 ----
// 直接 `node scripts/verify/verify-package-manager.mjs` 时 userAgent 为空：这不是包管理器调用，
// 只做下面的静态检查，不判身份。
if (agentName && agentName !== 'pnpm') {
  problems.push(
    `检测到 ${agentName}，这个仓库只用 pnpm 安装依赖。\n` +
      '  改用：corepack enable && pnpm install\n' +
      '  （Corepack 会按 package.json 的 packageManager 字段固定 pnpm 版本）',
  )
}

// ---- 2. 不该存在的锁文件 ----
const FOREIGN_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lockb']
for (const name of FOREIGN_LOCKFILES) {
  if (existsSync(join(root, name))) {
    problems.push(`仓库里出现了 ${name}：唯一锁文件是 pnpm-lock.yaml，请删除它并重跑 pnpm install`)
  }
}

// ---- 3. packageManager 字段必须声明 pnpm ----
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (typeof pkg.packageManager !== 'string' || !pkg.packageManager.startsWith('pnpm@')) {
  problems.push(
    `package.json 的 packageManager 为 ${String(pkg.packageManager)}，期望形如 pnpm@<版本>：` +
      'Corepack 靠它决定用哪个 pnpm',
  )
}
if (!existsSync(join(root, 'pnpm-lock.yaml'))) {
  problems.push('缺少 pnpm-lock.yaml：CI 用 --frozen-lockfile 安装，没有锁文件会直接失败')
}

if (problems.length > 0) {
  if (bypassed) {
    console.warn('\n⚠ MOD_AGENT_ALLOW_FOREIGN_PM=1，已跳过包管理器校验：')
    for (const problem of problems) console.warn(`  · ${problem.replace(/\n/g, '\n    ')}`)
  } else {
    console.error(`\n✗ 包管理器校验失败（${problems.length} 项）：\n`)
    for (const problem of problems) console.error(`  ✗ ${problem.replace(/\n/g, '\n    ')}`)
    console.error(
      '\n  这个仓库只用 pnpm：唯一锁文件是 pnpm-lock.yaml，CI 用 pnpm install --frozen-lockfile。\n' +
        '  临时绕过（仅限迁移排查 / 紧急发布）：MOD_AGENT_ALLOW_FOREIGN_PM=1\n',
    )
    process.exit(1)
  }
} else {
  console.log(`✓ 包管理器守卫通过（${agentName || '直接调用'}；pnpm-lock.yaml 存在，无其它锁文件）`)
}
