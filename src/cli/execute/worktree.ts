/**
 * `mod worktree *` 子命令的执行体。
 *
 * 命令注册在 `../commands/worktree.ts`。
 */

import path from 'node:path'

import { EXIT_ERROR, EXIT_OK } from '../../runtime/driver'
import type { CliIo } from '../io'
import { createPalette, detectColorSupport, type Palette } from '../ui/shared/color'

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function createWorktreePalette(io: CliIo): Palette {
  return createPalette(detectColorSupport(io))
}
import {
  findRepoRoot,
  listWorktrees,
  rejectWorktreeHunk,
  removeWorktree,
  worktreeDiff,
  worktreeDiffStructured,
  worktreeStatus,
} from '../../worktree/index'

export async function executeWorktreeList(input: {
  io: CliIo
  cwd: string
  asJson: boolean
}): Promise<number> {
  const palette = createWorktreePalette(input.io)
  let repoRoot: string
  try {
    repoRoot = await findRepoRoot(input.cwd)
  } catch (err) {
    input.io.err(`${palette.error(errorText(err))}\n`)
    return EXIT_ERROR
  }

  try {
    const items = await listWorktrees(repoRoot)
    // 附带清理状态，免得逐个目录跑 git status
    const enriched = await Promise.all(
      items.map(async (item) => ({ ...item, status: await worktreeStatus(item) })),
    )
    if (input.asJson) {
      input.io.out(`${JSON.stringify(enriched, null, 2)}\n`)
      return EXIT_OK
    }
    if (enriched.length === 0) {
      input.io.out(palette.dim('（没有由 mod-agent 创建的 worktree）\n'))
      return EXIT_OK
    }
    for (const item of enriched) {
      input.io.out(`${palette.path(item.path)}\n`)
      const state: string[] = []
      if (item.status.dirty) state.push(`${item.status.changedFiles} 个未提交改动`)
      if (item.status.unmergedCommits > 0) state.push(`${item.status.unmergedCommits} 个未合并提交`)
      const stateText = state.length > 0 ? palette.warn(state.join(' / ')) : palette.success('干净')
      input.io.out(
        `  ${palette.dim('分支')} ${palette.accent(item.branch)} ${palette.dim('· HEAD')} ${palette.dim(item.baseCommit.slice(0, 12))}` +
          ` ${palette.dim('·')} ${stateText}\n`,
      )
    }
    return EXIT_OK
  } catch (err) {
    input.io.err(`${palette.error(errorText(err))}\n`)
    return EXIT_ERROR
  }
}

export async function executeWorktreeDiff(input: {
  io: CliIo
  cwd: string
  target: string
  stat: boolean
  asJson?: boolean
}): Promise<number> {
  const palette = createWorktreePalette(input.io)
  let repoRoot: string
  try {
    repoRoot = await findRepoRoot(input.cwd)
    const target = input.target.trim()
    const candidates = (await listWorktrees(repoRoot)).filter(
      (info) =>
        info.branch === target ||
        info.branch.endsWith(`/${target}`) ||
        path.basename(info.path).endsWith(`-${target}`) ||
        path.resolve(info.path) === path.resolve(input.cwd, target),
    )
    if (candidates.length === 0) {
      input.io.err(
        `${palette.error(`没有找到匹配 "${target}" 的托管检出`)}${palette.dim('（用 worktree list 查看）')}。\n`,
      )
      return EXIT_ERROR
    }
    if (candidates.length > 1) {
      input.io.err(`"${target}" ${palette.error('匹配到多个检出')}，请改用完整分支名或目录：\n`)
      for (const info of candidates) {
        input.io.err(
          `  ${palette.accent(info.branch)} ${palette.dim('·')} ${palette.path(info.path)}\n`,
        )
      }
      return EXIT_ERROR
    }
    // noUncheckedIndexedAccess 下索引结果可能是 undefined，这里收窄类型
    const info = candidates[0]
    if (!info) return EXIT_ERROR
    if (input.asJson && input.stat) {
      input.io.err(`${palette.error('--json 与 --stat 不能同时使用。')}\n`)
      return EXIT_ERROR
    }
    if (input.asJson) {
      const document = await worktreeDiffStructured(info)
      input.io.out(JSON.stringify(document, null, 2) + '\n')
      return EXIT_OK
    }
    const diff = await worktreeDiff(info, { stat: input.stat })
    input.io.out(diff.length > 0 ? `${diff}\n` : `${palette.dim('(没有未提交改动)')}\n`)
    return EXIT_OK
  } catch (err) {
    input.io.err(`${palette.error(errorText(err))}\n`)
    return EXIT_ERROR
  }
}

export async function executeWorktreeRejectHunk(input: {
  io: CliIo
  cwd: string
  target: string
  filePath: string
  hunkIndex: string
  patchHash: string
}): Promise<number> {
  const palette = createWorktreePalette(input.io)
  try {
    const repoRoot = await findRepoRoot(input.cwd)
    const target = input.target.trim()
    const candidates = (await listWorktrees(repoRoot)).filter(
      (info) =>
        info.branch === target ||
        info.branch.endsWith(`/${target}`) ||
        path.basename(info.path).endsWith(`-${target}`) ||
        path.resolve(info.path) === path.resolve(input.cwd, target),
    )
    if (candidates.length !== 1) {
      input.io.err(
        `${palette.error(
          candidates.length === 0
            ? `没有找到匹配 "${target}" 的托管检出。`
            : `"${target}" 匹配到多个检出，请使用完整分支名或目录。`,
        )}\n`,
      )
      return EXIT_ERROR
    }
    const hunkIndex = Number(input.hunkIndex)
    if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
      input.io.err(`${palette.error('Hunk index 必须是从 0 开始的非负整数。')}\n`)
      return EXIT_ERROR
    }
    const info = candidates[0]
    if (!info) return EXIT_ERROR
    const document = await worktreeDiffStructured(info)
    const file = document.files.find((candidate) => candidate.path === input.filePath)
    const hunk = file?.hunks[hunkIndex]
    if (!hunk) {
      input.io.err(
        `${palette.error(`找不到文件或 Hunk：${input.filePath} #${hunkIndex}`)}。${palette.dim('请刷新 diff。')}\n`,
      )
      return EXIT_ERROR
    }
    if (hunk.patchHash !== input.patchHash) {
      input.io.err(
        `${palette.error('Hunk 已变化或 patch hash 不匹配')}；${palette.dim('请重新查看 worktree diff --json。')}\n`,
      )
      return EXIT_ERROR
    }
    await rejectWorktreeHunk(info, {
      filePath: input.filePath,
      hunkIndex,
      expectedPatch: hunk.patch,
    })
    input.io.out(
      `${palette.success('已拒绝')} ${palette.path(input.filePath)} ${palette.dim(`的 Hunk #${hunkIndex}`)}${palette.dim('（仅撤销该补丁，不改动暂存区）')}。\n`,
    )
    return EXIT_OK
  } catch (err) {
    input.io.err(`${palette.error(errorText(err))}\n`)
    return EXIT_ERROR
  }
}

export async function executeWorktreeClean(input: {
  io: CliIo
  cwd: string
  force: boolean
}): Promise<number> {
  const palette = createWorktreePalette(input.io)
  let repoRoot: string
  try {
    repoRoot = await findRepoRoot(input.cwd)
  } catch (err) {
    input.io.err(`${palette.error(errorText(err))}\n`)
    return EXIT_ERROR
  }

  try {
    const items = await listWorktrees(repoRoot)
    if (items.length === 0) {
      input.io.out(palette.dim('（没有需要清理的 worktree）\n'))
      return EXIT_OK
    }

    let skipped = 0
    for (const info of items) {
      const status = await worktreeStatus(info)
      if ((status.dirty || status.unmergedCommits > 0) && !input.force) {
        skipped += 1
        const reasons: string[] = []
        if (status.dirty) reasons.push(`${status.changedFiles} 个未提交改动`)
        if (status.unmergedCommits > 0) reasons.push(`${status.unmergedCommits} 个未合并提交`)
        input.io.err(
          `${palette.warn('[跳过]')} ${palette.path(info.path)}${palette.dim('：')}${palette.warn(reasons.join('，'))}。丢弃请加 ${palette.accent('--force')}${palette.dim('（已提交的内容会保留）')}。\n`,
        )
        continue
      }
      // 有未合并提交时保留分支，只删 checkout
      const removeBranch = status.unmergedCommits === 0
      await removeWorktree(info, { removeBranch })
      input.io.out(
        `${palette.success('已删除')} ${palette.path(info.path)}${palette.dim(
          removeBranch ? `（分支 ${info.branch}）` : `（分支 ${info.branch} 保留，含未合并提交）`,
        )}\n`,
      )
    }

    if (skipped > 0) {
      input.io.err(`${palette.error(`${skipped} 个 worktree 仍有改动，未删除。`)}\n`)
      return EXIT_ERROR
    }
    return EXIT_OK
  } catch (err) {
    input.io.err(`${palette.error(errorText(err))}\n`)
    return EXIT_ERROR
  }
}
