import type { CliIo } from '../io'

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
