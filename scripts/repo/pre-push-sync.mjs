#!/usr/bin/env node
/**
 * pre-push 钩子：推送前把仓库统计同步进文档，并 amend 进当前提交。
 *
 * 为什么不能只「同步但不提交」：pre-push 里改工作区不会进入本次 push 的对象，
 * 远端看到的仍是旧统计，CI 的 lint:repo 会红。所以这里的流程是：
 * 1. 先跑一次 repo:sync（与 `pnpm run repo:sync` 等价，进程内直接调用生成器）；
 * 2. 没有变化 → 放行；
 * 3. 有变化且本次只推当前分支 HEAD、工作区里这两份文档没有别的未提交改动 →
 *    `git commit --amend --no-edit --only -- docs/development/repo-map.md docs/development/codebase-map.md`
 *    把统计并入最后一次提交，然后中止本次 push 并提示重新 push（原提交 SHA 已经变了）；
 * 4. 其余情况（推送别的分支、同时推多个 ref、正在 merge、文档本来就有未提交改动）不改历史，
 *    只保留同步后的工作区并中止 push，提示人工提交后再推。
 *
 * 由 .husky/pre-push 调用，不入 package.json 命令面。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ok, paint } from '../lib/term.mjs'
import { syncCodebaseMap } from './generate-codebase-map.mjs'
import { syncRepoMap } from './generate-repo-map.mjs'
import { root, scanRepository } from './scan-repository.mjs'

const DOCS = ['docs/development/repo-map.md', 'docs/development/codebase-map.md']

function git(args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  } catch (error) {
    if (allowFailure) return undefined
    throw error
  }
}

function abort(message) {
  console.error(`\n${paint.red('✗')} 推送已中止：${message}\n`)
  process.exit(1)
}

// 钩子入参：$1 远端名，$2 远端地址；stdin 每行 `<local ref> <local sha> <remote ref> <remote sha>`
const updates = readFileSync(0, 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => {
    const [localRef, localSha] = line.split(' ')
    return { localRef, localSha }
  })

// 只推 tag（或删除 ref）时不会改变分支内容，直接放行
const branchUpdates = updates.filter(
  (update) => update.localRef.startsWith('refs/heads/') && !/^0+$/.test(update.localSha),
)
if (branchUpdates.length === 0) process.exit(0)

// 同步前先确认这两份文档没有用户未提交的改动，避免把别人的修改一并 amend
const dirtyBefore = git(['status', '--porcelain', '--', ...DOCS], { allowFailure: true }) ?? ''

const facts = scanRepository()
const changedMap = await syncRepoMap(facts)
const changedCodebase = await syncCodebaseMap(facts)
const changed = changedMap || changedCodebase

if (!changed) process.exit(0)

if (dirtyBefore !== '') {
  abort(
    `仓库统计已更新（${DOCS.join('、')}），但这两份文档在同步前就有未提交改动，未自动 amend。请检查 diff、提交后再 push。`,
  )
}

const headSha = git(['rev-parse', 'HEAD'], { allowFailure: true })
const inProgress = [
  '.git/MERGE_HEAD',
  '.git/rebase-merge',
  '.git/rebase-apply',
  '.git/CHERRY_PICK_HEAD',
].filter((marker) => existsSync(join(root, marker)))
const currentRef = git(['symbolic-ref', '--quiet', 'HEAD'], { allowFailure: true })
const singleHeadPush =
  branchUpdates.length === 1 &&
  branchUpdates[0].localSha === headSha &&
  currentRef !== undefined &&
  branchUpdates[0].localRef === currentRef

if (!singleHeadPush || inProgress.length > 0) {
  abort(
    `仓库统计已更新（${DOCS.join('、')}），但本次不是「只推当前分支最新提交」` +
      `${inProgress.length > 0 ? '（或有 merge/rebase 进行中）' : ''}，未自动 amend。` +
      '请检查并提交这两份文档后再 push。',
  )
}

try {
  git(['commit', '--amend', '--no-edit', '--only', '--', ...DOCS])
} catch {
  abort(`自动 amend 失败（可能有钩子未通过）。统计已写入工作区，请检查并手动提交后再 push。`)
}

const newHead = git(['rev-parse', '--short', 'HEAD'], { allowFailure: true }) ?? '新提交'
console.error(
  `\n${ok(`仓库统计已 amend 进当前提交（${paint.dim(`${headSha?.slice(0, 7)} → ${newHead}`)}）`)}\n` +
    `${paint.dim('  提交内容变了，重新执行 git push 即可。')}\n`,
)
process.exit(1)
