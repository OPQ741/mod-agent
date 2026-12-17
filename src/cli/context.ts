import type { CliIo } from './io'

/**
 * 一次 CLI 调用可注入的依赖。
 *
 * 测试用 `runCli(argv, context)` 控制环境、I/O、时钟与中断信号，真实进程入口只注入
 * `io` 与 `signal`。独立成文件，避免命令注册模块反向 import 入口文件。
 */
export interface CliContext {
  env?: NodeJS.ProcessEnv
  io?: CliIo
  cwd?: string
  homeDir?: string
  now?: () => Date
  /** Ctrl-C 用的中断信号，由 `main()` 注入。 */
  signal?: AbortSignal
  /** 测试注入；默认取 `process.stdout.isTTY`，首次配置要求输出可交互。 */
  isOutputTty?: boolean
}

/**
 * `doctor` / `config` / `set-key` 等命令执行体共用的入参：
 * I/O、工作区、配置层与命令行全局覆盖项。字段声明成 `?: T`，实际没给值的键不放入。
 */
export interface CommandInput {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  cliSettings?: string
  model?: string
  provider?: string
  baseUrl?: string
  homeDir?: string
  trustWorkspace?: boolean
}
