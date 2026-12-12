import type { CliIo } from '../io'

/**
 * 命令注册模块共享的运行时依赖。
 *
 * 退出码统一通过 `setExitCode` 回传，避免每个注册函数各自持有并重写入口变量；
 * `homeDir` / `now` / `signal` 保持可选，测试注入与真实运行走同一套代码。
 */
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
