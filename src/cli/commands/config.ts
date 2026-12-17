/**
 * `mod config *` 的注册。执行体在 `../execute/diagnostics.ts`，凭证写入在
 * `../set-key.ts`。
 */

import type { Command } from 'commander'

import { executeConfig, executeConfigPath, executeConfigValidate } from '../execute/diagnostics'
import { executeConfigSetKey } from '../set-key'
import { commandInput, type CommandDeps } from './deps'

export function registerConfigCommands(program: Command, deps: CommandDeps): void {
  const config = program.command('config').description('查看生效配置与分层来源')

  config
    .command('show')
    .description('打印合并后的生效配置')
    .option('--json', '输出 JSON')
    .action(async (options: { json?: boolean }) => {
      deps.setExitCode(
        await executeConfig({
          ...commandInput(program, deps, options),
          asJson: Boolean(options.json),
        }),
      )
    })

  config
    .command('path')
    .description('显示用户级配置、模型档案和凭证文件路径')
    .action(() => {
      deps.setExitCode(executeConfigPath(deps.io))
    })

  config
    .command('set-key')
    .description('交互式写入本地凭证文件里的 API Key（不回显，不进命令行参数）')
    .option(
      '--provider <id>',
      '写入哪个后端的槽位：anthropic | openai-compat（默认取当前生效后端）',
    )
    .action(async (options: { provider?: string }) => {
      // --provider 同时是全局参数，commander 通常把它归到 program 上，
      // 子命令收不到，所以两处都取，写在 config 前后都可用
      deps.setExitCode(await executeConfigSetKey(commandInput(program, deps, options)))
    })

  config
    .command('validate')
    .description('校验当前可见配置层并报告字段错误')
    .action(async () => {
      deps.setExitCode(await executeConfigValidate(commandInput(program, deps)))
    })
}
