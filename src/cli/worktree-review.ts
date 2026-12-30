import type { CliIo } from './io'
import { createPalette, detectColorSupport } from './ui/shared/color'
import {
  findRepoRoot,
  listWorktrees,
  rejectWorktreeHunk,
  worktreeDiffStructured,
  type WorktreeInfo,
} from '../worktree/index'

interface WorktreeReviewInput {
  io: CliIo
  cwd: string
  target: string
}

export function safeTerminalText(value: string): string {
  let output = ''
  let index = 0

  while (index < value.length) {
    const code = value.charCodeAt(index)
    if (code === 0x1b) {
      const kind = value.charCodeAt(index + 1)
      index += 2

      if (kind === 0x5d) {
        // OSC: terminate at BEL or the two-character ST sequence.
        while (index < value.length) {
          const current = value.charCodeAt(index)
          if (current === 0x07) {
            index += 1
            break
          }
          if (current === 0x1b && value.charCodeAt(index + 1) === 0x5c) {
            index += 2
            break
          }
          index += 1
        }
      } else if (kind === 0x5b) {
        // CSI: consume parameter/intermediate bytes through the final byte.
        while (index < value.length) {
          const current = value.charCodeAt(index)
          index += 1
          if (current >= 0x40 && current <= 0x7e) break
        }
      } else if (kind === 0x50 || kind === 0x5e || kind === 0x5f || kind === 0x58) {
        // DCS, PM, APC and SOS: terminate at ST.
        while (index < value.length) {
          if (value.charCodeAt(index) === 0x1b && value.charCodeAt(index + 1) === 0x5c) {
            index += 2
            break
          }
          index += 1
        }
      }
      continue
    }

    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      index += 1
      continue
    }

    output += value[index]
    index += 1
  }

  return output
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

/** 逐个 Hunk 交互审查：接受不改动文件，拒绝只撤销展示给用户的那份补丁快照。 */
export async function runWorktreeReview(input: WorktreeReviewInput): Promise<number> {
  if (!input.io.isTty) {
    input.io.err('worktree review 需要交互式终端；非交互环境请用 worktree diff --json。\n')
    return 1
  }
  const palette = createPalette(detectColorSupport(input.io))

  try {
    const repoRoot = await findRepoRoot(input.cwd)
    const target = input.target.trim()
    const matches = findTarget(await listWorktrees(repoRoot), input.cwd, target)
    if (matches.length !== 1) {
      input.io.err(
        palette.error('✗') +
          ' ' +
          (matches.length === 0
            ? `没有找到匹配 "${safeTerminalText(target)}" 的托管检出。\n`
            : `"${safeTerminalText(target)}" 匹配到多个检出，请使用完整分支名或目录。\n`),
      )
      return 1
    }

    const info = matches[0]
    if (!info) return 1
    const initial = await worktreeDiffStructured(info)
    const queue = initial.files.flatMap((file) =>
      file.hunks.map((hunk) => ({ path: file.path, patchHash: hunk.patchHash })),
    )
    if (queue.length === 0) {
      input.io.out(palette.dim('当前 worktree 没有可审查的文本 Hunk。\n'))
      return 0
    }

    const branchLabel = palette.accent(safeTerminalText(info.branch))
    input.io.out(
      `${palette.accent('审查')} ${branchLabel}：${palette.accent(String(initial.files.length))} 个文件，` +
        `${palette.accent(String(initial.hunkCount))} 个 Hunk` +
        `（${palette.diffAdd(`+${initial.additions}`)}/${palette.diffRemove(`-${initial.deletions}`)}）。\n`,
    )
    let accepted = 0
    let rejected = 0
    let skipped = 0
    let stale = 0

    for (const item of queue) {
      const current = await worktreeDiffStructured(info)
      const file = current.files.find((candidate) => candidate.path === item.path)
      const hunk = file?.hunks.find((candidate) => candidate.patchHash === item.patchHash)
      if (!file || !hunk) {
        stale += 1
        input.io.out(
          `${palette.warn('↻ 已变化，跳过旧快照：')}${palette.path(safeTerminalText(item.path))}\n`,
        )
        continue
      }

      input.io.out(
        `\n${palette.path(`[${safeTerminalText(item.path)}]`)} ${palette.dim('Hunk')} ` +
          `${palette.accent(String(hunk.index + 1))}/${palette.accent(String(file.hunks.length))}` +
          ` · ${palette.diffAdd(`+${hunk.additions}`)}/${palette.diffRemove(`-${hunk.deletions}`)}\n`,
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
        decision = await input.io.ask(
          `${palette.success('[a]')} 接受保留  ${palette.error('[r]')} 拒绝撤销  ${palette.warn('[s]')} 跳过  ${palette.dim('[q]')} 退出审查 > `,
        )
        if (decision === null || decision.trim().toLowerCase() === 'q') break
        const normalized = decision.trim().toLowerCase()
        if (['a', 'accept', 'r', 'reject', 's', 'skip'].includes(normalized)) break
        input.io.err(`${palette.error('✗')} 请输入 a、r、s 或 q。\n`)
      }

      if (decision === null || decision.trim().toLowerCase() === 'q') break
      const normalized = decision.trim().toLowerCase()
      if (normalized === 'a' || normalized === 'accept') {
        accepted += 1
        continue
      }
      if (normalized === 's' || normalized === 'skip') {
        skipped += 1
        continue
      }

      await rejectWorktreeHunk(info, {
        filePath: item.path,
        hunkIndex: hunk.index,
        expectedPatch: hunk.patch,
      })
      rejected += 1
      input.io.out(`${palette.success('✓')} 已拒绝该 Hunk；其它改动保持不变。\n`)
    }

    input.io.out(
      `\n${palette.accent('审查结束')}：${palette.success(`保留 ${accepted}`)}，${palette.warn(`拒绝 ${rejected}`)}，${palette.dim(`跳过 ${skipped}`)}，${palette.dim(`快照变化 ${stale}`)}。\n`,
    )
    return 0
  } catch (error) {
    input.io.err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
