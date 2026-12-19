/**
 * `mod runs` 与 `mod trace`（含 `mod trace diff`）的注册。执行体在 `../execute/trace.ts`。
 *
 * 只读状态库，不需要模型凭证：`--cwd` 只决定默认看哪个工作区的任务（`runs` 默认按
 * `-C` 过滤，`--all` 看全部）；`trace <taskId>` 的 taskId 支持唯一前缀匹配。
 *
 * `trace` 用变长参数手动分流而不是挂在子命令上：`trace <taskId> --json` 与
 * `trace diff <a> <b> --json` 都带 `--json`，父命令和子命令同名选项在 commander 里
 * 会被父命令吃掉，改成单一命令 + 首参 `diff` 后两边的 `--json` 行为一致。
 */

import type { Command } from 'commander'

import { EXIT_ERROR } from '../../runtime/driver'
import { resolveCwd } from '../args'
import { executeRuns, executeTrace, executeTraceDiff } from '../execute/trace'
import type { CommandDeps } from './deps'

export function registerTraceCommands(program: Command, deps: CommandDeps): void {
  program
    .command('runs')
    .description('列出最近任务的运行摘要（状态、步数、token、运行指纹、异常数）')
    .option('--limit <n>', '最多列出多少个任务（默认 10）', '10')
    .option('--all', '列出所有工作区的任务（默认只看当前工作区）')
    .option('--json', '输出 JSON')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { limit?: string; all?: boolean; json?: boolean; cwd?: string }) => {
      const cwd = resolveCwd(options, program, deps.cwd)
      deps.setExitCode(
        await executeRuns({
          io: deps.io,
          cwd,
          env: deps.env,
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          limit: Number.parseInt(options.limit ?? '10', 10),
          all: Boolean(options.all),
          asJson: Boolean(options.json),
        }),
      )
    })

  program
    .command('trace [args...]')
    .description(
      '查看任务 Trace（mod trace <taskId>）或对比两次运行（mod trace diff <a> <b>）；taskId 支持唯一前缀',
    )
    .option('--json', '输出 JSON（trace：task / trace / anomalies；diff：diff / anomalies）')
    .option('-C, --cwd <dir>', '工作区目录')
    .addHelpText(
      'after',
      '\n用法：\n  mod trace <taskId> [--json]\n  mod trace diff <a> <b> [--json]（<a> 为基线，<b> 为当前）\n',
    )
    .action(async (args: string[], options: { json?: boolean; cwd?: string }) => {
      const base = {
        io: deps.io,
        cwd: resolveCwd(options, program, deps.cwd),
        env: deps.env,
        ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
        asJson: Boolean(options.json),
      }
      const [first, second, third, ...rest] = args
      if (first === 'diff') {
        if (second === undefined || third === undefined || rest.length > 0) {
          deps.io.err('用法：mod trace diff <a> <b> [--json]\n')
          deps.setExitCode(EXIT_ERROR)
          return
        }
        deps.setExitCode(await executeTraceDiff({ ...base, before: second, after: third }))
        return
      }
      if (args.length !== 1 || first === undefined) {
        deps.io.err('用法：mod trace <taskId> [--json] 或 mod trace diff <a> <b> [--json]\n')
        deps.setExitCode(EXIT_ERROR)
        return
      }
      deps.setExitCode(await executeTrace({ ...base, target: first }))
    })
}
