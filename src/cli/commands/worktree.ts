/**
 * `mod worktree *` 的注册。执行体在 `../execute/worktree.ts`。
 *
 * `diff` / `list` 的 `--json` 与 `reject-hunk` 的 `--patch-hash` 都是契约的一部分：
 * 前者给审查工具消费，后者防止误撤销新改动。改参数名会让下游静默失效。
 */

import type { Command } from 'commander'

import { resolveCwd } from '../args'
import {
  executeWorktreeClean,
  executeWorktreeDiff,
  executeWorktreeList,
  executeWorktreeRejectHunk,
} from '../execute/worktree'
import type { CommandDeps } from './deps'
import { runWorktreeReview } from '../worktree-review'

export function registerWorktreeCommands(program: Command, deps: CommandDeps): void {
  const worktree = program
    .command('worktree')
    .description('管理 --worktree 创建的独立检出（只清理 .mod-worktrees 下的托管目录）')

  worktree
    .command('diff <task>')
    .description('查看某个托管检出里的未提交改动（任务 id / 分支名 / 目录名任选其一）')
    .option('--stat', '只看改动统计，不输出完整 diff')
    .option('--json', '输出文件 / Hunk 结构化 JSON，供审查工具使用')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (task: string, options: { stat?: boolean; json?: boolean; cwd?: string }) => {
      deps.setExitCode(
        await executeWorktreeDiff({
          io: deps.io,
          cwd: resolveCwd(options, program, deps.cwd),
          target: task,
          stat: Boolean(options.stat),
          asJson: Boolean(options.json),
        }),
      )
    })

  worktree
    .command('reject-hunk <task> <file> <hunk>')
    .description('拒绝一个已审查的 Hunk；必须提供 diff --json 返回的 patch hash')
    .requiredOption('--patch-hash <sha256>', '所审查 Hunk 的完整 SHA-256，防止误撤销新改动')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(
      async (
        task: string,
        file: string,
        hunk: string,
        options: { patchHash: string; cwd?: string },
      ) => {
        deps.setExitCode(
          await executeWorktreeRejectHunk({
            io: deps.io,
            cwd: resolveCwd(options, program, deps.cwd),
            target: task,
            filePath: file,
            hunkIndex: hunk,
            patchHash: options.patchHash,
          }),
        )
      },
    )

  worktree
    .command('review <task>')
    .description('交互式逐个审查托管检出中的 Diff Hunk')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (task: string, options: { cwd?: string }) => {
      deps.setExitCode(
        await runWorktreeReview({
          io: deps.io,
          cwd: resolveCwd(options, program, deps.cwd),
          target: task,
        }),
      )
    })

  worktree
    .command('list')
    .description('列出当前仓库托管的所有 worktree')
    .option('--json', '输出 JSON')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { json?: boolean; cwd?: string }) => {
      deps.setExitCode(
        await executeWorktreeList({
          io: deps.io,
          cwd: resolveCwd(options, program, deps.cwd),
          asJson: Boolean(options.json),
        }),
      )
    })

  worktree
    .command('clean')
    .description('删除托管 worktree；有未提交改动 / 未合并提交时默认跳过')
    .option('--force', '连同未提交改动、未合并分支一起删除（会丢工作）')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { force?: boolean; cwd?: string }) => {
      deps.setExitCode(
        await executeWorktreeClean({
          io: deps.io,
          cwd: resolveCwd(options, program, deps.cwd),
          force: Boolean(options.force),
        }),
      )
    })
}
