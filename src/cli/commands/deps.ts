import type { Command } from 'commander'

import { resolveCwd, type GlobalOptions } from '../args'
import type { CommandInput } from '../context'
import type { CliIo } from '../io'
import { isRecord, stringField } from '../../shared/guards'

/** 命令注册模块共享的运行时依赖。退出码通过 `setExitCode` 回传，测试可注入 `homeDir` / `now` / `signal`。 */
export interface CommandDeps {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  homeDir?: string
  now?: () => Date
  signal?: AbortSignal
  isOutputTty: boolean
  setExitCode: (code: number) => void
}

/**
 * 从 program 全局选项与子命令 options 组装 execute* 入参。
 *
 * commander 会把 `-C` / `--settings` / `--model` 等全局参数留在 program 上，
 * 子命令通常收不到；所以 cwd 与各覆盖项统一回 program 上取。选项包声明成
 * `?: T`，只放入实际给了值的键。
 */
export function commandInput(
  program: Command,
  deps: CommandDeps,
  options: unknown = {},
): CommandInput {
  const global = program.opts<GlobalOptions>()
  const ownProvider = isRecord(options) ? stringField(options, 'provider') : undefined
  const provider = ownProvider ?? global.provider
  return {
    io: deps.io,
    env: deps.env,
    cwd: resolveCwd(options, program, deps.cwd),
    ...(global.settings !== undefined ? { cliSettings: global.settings } : {}),
    ...(global.model !== undefined ? { model: global.model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(global.baseUrl !== undefined ? { baseUrl: global.baseUrl } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    trustWorkspace: Boolean(global.trustWorkspace),
  }
}
