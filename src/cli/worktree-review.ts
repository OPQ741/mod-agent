import type { CliIo } from "./io.js"
import {
  findRepoRoot,
  listWorktrees,
  rejectWorktreeHunk,
  worktreeDiffStructured,
  type WorktreeInfo,
} from "../worktree/index.js"

interface WorktreeReviewInput {
  io: CliIo
  cwd: string
  target: string
}

function safeTerminalText(value: string): string {
  /* eslint-disable no-control-regex */
  return value
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/gu, "")
    .replace(/\x1b[P^_X][\s\S]*?\x1b\\/gu, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "")
  /* eslint-enable no-control-regex */
}

function findTarget(infos: WorktreeInfo[], cwd: string, target: string): WorktreeInfo[] {
  return infos.filter(
    (info) =>
      info.branch === target ||
      info.branch.endsWith(`/${target}`) ||
      info.path.split(/[\\/]/u).at(-1)?.endsWith(`-${target}`) === true ||
      info.path === cwd,
  )
}

/**
 * Interactive, conservative review loop. Accepting a hunk leaves it untouched;
 * rejecting reverses only the exact patch snapshot shown to the user.
 */
export async function runWorktreeReview(input: WorktreeReviewInput): Promise<number> {
  if (!input.io.isTty) {
    input.io.err(
      "worktree review 需要交互式终端；请使用 worktree diff --json 查看机器可读 Diff。\n",
    )
    return 1
  }

  try {
    const repoRoot = await findRepoRoot(input.cwd)
    const target = input.target.trim()
    const matches = findTarget(await listWorktrees(repoRoot), input.cwd, target)
    if (matches.length !== 1) {
      input.io.err(
        matches.length === 0
          ? `没有找到匹配 "${safeTerminalText(target)}" 的托管检出。\n`
          : `"${safeTerminalText(target)}" 匹配到多个检出，请使用完整分支名或目录。\n`,
      )
      return 1
    }

    const info = matches[0] as WorktreeInfo
    const initial = await worktreeDiffStructured(info)
    const queue = initial.files.flatMap((file) =>
      file.hunks.map((hunk) => ({ path: file.path, patchHash: hunk.patchHash })),
    )
    if (queue.length === 0) {
      input.io.out("当前 worktree 没有可审查的文本 Hunk。\n")
      return 0
    }

    input.io.out(
      `审查 ${info.branch}：${initial.files.length} 个文件，${initial.hunkCount} 个 Hunk` +
        `（+${initial.additions}/-${initial.deletions}）。\n`,
    )
    let accepted = 0
    let rejected = 0
    let skipped = 0
    let stale = 0

    for (const item of queue) {
      const current = await worktreeDiffStructured(info)
      const file = current.files.find((candidate) => candidate.path === item.path)
      const hunk = file?.hunks.find((candidate) => candidate.patchHash === item.patchHash)
      if (!hunk) {
        stale += 1
        input.io.out(`↻ 已变化，跳过旧快照：${safeTerminalText(item.path)}\n`)
        continue
      }

      input.io.out(
        `\n[${item.path}] Hunk ${hunk.index + 1}/${file!.hunks.length}` +
          ` · +${hunk.additions}/-${hunk.deletions}\n`,
      )
      const visibleLines = hunk.lines.slice(0, 40)
      for (const line of visibleLines) {
        input.io.out(`  ${safeTerminalText(line).slice(0, 500)}\n`)
      }
      if (hunk.lines.length > visibleLines.length) {
        input.io.out(`  … 还有 ${hunk.lines.length - visibleLines.length} 行未显示\n`)
      }

      let decision: string | null
      while (true) {
        decision = await input.io.ask("[a] 接受保留  [r] 拒绝撤销  [s] 跳过  [q] 退出审查 > ")
        if (decision === null || decision.trim().toLowerCase() === "q") break
        const normalized = decision.trim().toLowerCase()
        if (["a", "accept", "r", "reject", "s", "skip"].includes(normalized)) break
        input.io.err("请输入 a、r、s 或 q。\n")
      }

      if (decision === null || decision.trim().toLowerCase() === "q") break
      const normalized = decision.trim().toLowerCase()
      if (normalized === "a" || normalized === "accept") {
        accepted += 1
        continue
      }
      if (normalized === "s" || normalized === "skip") {
        skipped += 1
        continue
      }

      await rejectWorktreeHunk(info, {
        filePath: item.path,
        hunkIndex: hunk.index,
        expectedPatch: hunk.patch,
      })
      rejected += 1
      input.io.out(`✓ 已拒绝该 Hunk；其它改动保持不变。\n`)
    }

    input.io.out(
      `\n审查结束：保留 ${accepted}，拒绝 ${rejected}，跳过 ${skipped}，快照变化 ${stale}。\n`,
    )
    return 0
  } catch (error) {
    input.io.err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
