/**
 * `mod doctor` 的注册。执行体在 `../execute/diagnostics.ts`。
 */

import type { Command } from 'commander'

import { resolveCwd, type GlobalOptions } from '../args'
import { executeDoctor } from '../execute/diagnostics'
import type { CommandDeps } from './deps'

export function registerDoctorCommand(program: Command, deps: CommandDeps): void {
  program
    .command('doctor')
    .description('只读诊断：配置、存储、沙箱、工具、凭证')
    .option('--json', '输出 JSON')
    .action(async (options: { json?: boolean }) => {
      const global = program.opts<GlobalOptions>()
      // `--settings` 与 `-C` 一样会被子命令吞掉，得回 program 上取
      const settings = program.opts<{ settings?: string }>().settings
      deps.setExitCode(
        await executeDoctor({
          io: deps.io,
          env: deps.env,
          cwd: resolveCwd(options, program, deps.cwd),
          // 选项包声明成 `?: T`，所以只把"真的给了值"的键放进去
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
}
