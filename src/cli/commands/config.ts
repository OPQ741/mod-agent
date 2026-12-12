/**
 * `mod config *` 的注册。执行体在 `../execute/diagnostics.ts`，凭证写入走
 * 现成的 `../set-key.ts`。
 */

import type { Command } from 'commander'

import { resolveCwd, type GlobalOptions } from '../args'
import { executeConfig, executeConfigPath, executeConfigValidate } from '../execute/diagnostics'
import { executeConfigSetKey } from '../set-key'
import type { CommandDeps } from './deps'

export function registerConfigCommands(program: Command, deps: CommandDeps): void {
  const config = program.command('config').description('查看生效配置与分层来源')

  config
    .command('show')
    .description('打印合并后的生效配置')
    .option('--json', '输出 JSON')
    .action(async (options: { json?: boolean }) => {
      const global = program.opts<GlobalOptions>()
      const settings = program.opts<{ settings?: string }>().settings
      deps.setExitCode(
        await executeConfig({
          io: deps.io,
          env: deps.env,
          cwd: resolveCwd(options, program, deps.cwd),
          ...(settings !== undefined ? { cliSettings: settings } : {}),
          ...(global.model !== undefined ? { model: global.model } : {}),
          ...(global.provider !== undefined ? { provider: global.provider } : {}),
          ...(global.baseUrl !== undefined ? { baseUrl: global.baseUrl } : {}),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          trustWorkspace: Boolean(global.trustWorkspace),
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
      const global = program.opts<GlobalOptions>()
      /**
       * `--provider` 同时也是全局参数（本次运行覆盖）。commander 会把它归到
       * program 上，子命令自己那份通常收不到；两处取并集，写在 `config`
       * 前后的形式都能用。
       */
      const provider = options.provider ?? global.provider
      deps.setExitCode(
        await executeConfigSetKey({
          io: deps.io,
          env: deps.env,
          cwd: resolveCwd(options, program, deps.cwd),
          ...(provider ? { provider } : {}),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          trustWorkspace: Boolean(global.trustWorkspace),
        }),
      )
    })

  config
    .command('validate')
    .description('校验当前可见配置层并报告字段错误')
    .action(async () => {
      const global = program.opts<GlobalOptions>()
      deps.setExitCode(
        await executeConfigValidate({
          io: deps.io,
          cwd: resolveCwd({}, program, deps.cwd),
          ...(global.settings !== undefined ? { cliSettings: global.settings } : {}),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          trustWorkspace: Boolean(global.trustWorkspace),
        }),
      )
    })
}
