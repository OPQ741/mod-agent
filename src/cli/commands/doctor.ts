/**
 * `mod doctor` 的注册。执行体在 `../execute/diagnostics.ts`。
 */

import type { Command } from 'commander'

import { executeDoctor } from '../execute/diagnostics'
import { commandInput, type CommandDeps } from './deps'

export function registerDoctorCommand(program: Command, deps: CommandDeps): void {
  program
    .command('doctor')
    .description('只读诊断：配置、存储、沙箱、工具、凭证')
    .option('--json', '输出 JSON')
    .action(async (options: { json?: boolean }) => {
      deps.setExitCode(
        await executeDoctor({
          ...commandInput(program, deps, options),
          asJson: Boolean(options.json),
        }),
      )
    })
}
