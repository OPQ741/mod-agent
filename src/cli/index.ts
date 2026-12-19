/**
 * CLI 入口（ADR-7：CLI-first）。
 *
 * 这个文件做三件事：装配 I/O 与依赖、注册命令、解析 argv 并分流退出码。
 * 命令注册在 `commands/*`，执行体在 `execute/*`，参数与错误分流在 `args.ts`。
 * 同一套内核也可被 SDK 直接调用（ADR-10）。
 *
 * 退出码（usage.md §4 / agent-loop.md §6.3）：0 成功、1 失败、2 被人打断或挡在审批上。
 */

import { Command } from 'commander'

import { EXIT_ERROR, EXIT_OK } from '../runtime/driver'
import { isCommanderError, readVersion, reportFailure } from './args'
import type { CliContext } from './context'
import { createProcessIo } from './io'
import type { CommandDeps } from './commands/deps'
import { registerConfigCommands } from './commands/config'
import { registerDoctorCommand } from './commands/doctor'
import { registerMainCommand } from './commands/main'
import { registerTraceCommands } from './commands/trace'
import { registerTrustCommands } from './commands/trust'
import { registerWorktreeCommands } from './commands/worktree'
import { registerModelCommands } from './models-command'
import { CREDENTIAL_ENV } from './provider'
import { restoreTerminal } from './ui/tui'

export type { CliContext }

export async function runCli(argv: string[], context: CliContext = {}): Promise<number> {
  const env = context.env ?? process.env
  const io =
    context.io ??
    createProcessIo({
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      input: process.stdin,
      isTty: Boolean(process.stdin.isTTY),
    })
  const cwd = context.cwd ?? process.cwd()

  let exitCode: number = EXIT_OK
  const program = new Command()

  const deps: CommandDeps = {
    io,
    env,
    cwd,
    ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
    ...(context.now !== undefined ? { now: context.now } : {}),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
    isOutputTty: context.isOutputTty ?? Boolean(process.stdout.isTTY),
    setExitCode: (code) => {
      exitCode = code
    },
  }

  registerMainCommand(program, deps, readVersion())
  registerDoctorCommand(program, deps)
  registerTrustCommands(program, deps)
  registerConfigCommands(program, deps)
  registerModelCommands(program, {
    io,
    env,
    ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
    setExitCode: deps.setExitCode,
  })
  registerWorktreeCommands(program, deps)
  registerTraceCommands(program, deps)

  try {
    await program.parseAsync(argv, { from: 'user' })
    return exitCode
  } catch (err) {
    if (isCommanderError(err)) {
      // --help / --version 属于正常退出
      return typeof err.exitCode === 'number' ? err.exitCode : EXIT_ERROR
    }
    return reportFailure(io, err)
  }
}

/**
 * 进程入口。
 *
 * argv 要去掉 node 与脚本路径两位：`runCli` 内部用 commander 的 `from: "user"` 模式，
 * 多传会把 node 路径当成子命令名，`mod doctor` 会落到默认分支去跑任务。
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const io = createProcessIo()
  const controller = new AbortController()
  let interrupted = false
  const onSignal = (): void => {
    if (interrupted) {
      // 第二次 Ctrl-C：立即退出；先尽力还原终端，再强制退出
      restoreTerminal()
      io.close()
      process.exit(130)
    }
    interrupted = true
    controller.abort()
    // 关闭输入流，让等待中的 `io.ask()` 立刻拿到 null。
    // 只 abort 任务而不关输入，Ctrl-C 会停在提示符上没有反应。
    io.close()
  }
  process.on('SIGINT', onSignal)

  let code: number
  try {
    code = await runCli(argv, { io, signal: controller.signal })
  } catch (err) {
    code = reportFailure(io, err)
  } finally {
    process.off('SIGINT', onSignal)
    // 交还终端；这里不 process.exit，避免 stdout 里未刷出的
    // ALT_SCREEN_OFF / SHOW_CURSOR 被截断，终端卡在备用屏幕。
    restoreTerminal()
    io.close()
  }
  process.exitCode = interrupted ? 130 : code
}

export { CREDENTIAL_ENV }
