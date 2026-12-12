import type { CliIo } from './io'

/**
 * 一次 CLI 调用可注入的依赖。
 *
 * 测试用 `runCli(argv, context)` 控制环境、I/O、时钟与中断信号；真实进程入口只注入
 * `io` 与 `signal`。放在独立文件里，避免命令注册模块反向 import 入口文件。
 */
export interface CliContext {
  env?: NodeJS.ProcessEnv
  io?: CliIo
  cwd?: string
  homeDir?: string
  now?: () => Date
  /** Ctrl-C 用的中断信号；由 `main()` 注入，测试里可以自己控。 */
  signal?: AbortSignal
  /** 测试注入；默认取 `process.stdout.isTTY`，首次配置必须同时有可交互输出。 */
  isOutputTty?: boolean
}
