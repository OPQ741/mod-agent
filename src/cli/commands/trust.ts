/**
 * `mod trust` / `mod untrust` 的注册。执行体在 `../execute/diagnostics.ts`。
 */

import type { Command } from 'commander'

import { resolveCwd } from '../args'
import { executeWorkspaceTrust } from '../execute/diagnostics'
import type { CommandDeps } from './deps'

export function registerTrustCommands(program: Command, deps: CommandDeps): void {
  program
    .command('trust')
    .description('信任当前工作区，允许加载团队/项目配置')
    .option('--yes', '跳过确认（仅适用于明确的自动化调用）')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { yes?: boolean; cwd?: string }) => {
      deps.setExitCode(
        await executeWorkspaceTrust({
          io: deps.io,
          cwd: resolveCwd(options, program, deps.cwd),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          action: 'trust',
          yes: Boolean(options.yes),
        }),
      )
    })

  program
    .command('untrust')
    .description('撤销工作区信任，并清除该工作区的 MCP Server 信任记录')
    .option('-C, --cwd <dir>', '工作区目录')
    .action(async (options: { cwd?: string }) => {
      deps.setExitCode(
        await executeWorkspaceTrust({
          io: deps.io,
          cwd: resolveCwd(options, program, deps.cwd),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          action: 'untrust',
          yes: true,
        }),
      )
    })
}
