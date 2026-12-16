/**
 * 受限子进程后端（默认档）：生命周期与输出上限，没有内核级隔离。
 */

import {
  normalizeCommandRequest,
  type CommandOutputChunk,
  type CommandRequestInput,
  type CommandResult,
} from '../shared/contracts'
import { AppError } from '../shared/errors'
import { runProcess, OutputBudget, type RunProcessResult } from './process-runner'
import type { SandboxBackend, SandboxIsolationFacts } from './types'

/**
 * 受限子进程后端（默认档）。
 *
 * 只提供生命周期与资源约束，没有内核级隔离：
 * - 命令以 `executable + args[]` 启动，不经 shell；
 * - 超时 / 取消杀整棵进程树；
 * - 输出有字节上限与会话内总量上限。
 *
 * 文件系统可见性和网络出口它管不到，文档与 CLI 要如实声明。
 */
export class RestrictedSubprocessBackend implements SandboxBackend {
  readonly id = 'restricted-subprocess'

  /** 没有网络隔离，也没有文件系统隔离；只有超时/取消、输出上限和 cwd 限制。 */
  readonly capabilities = { networkIsolation: false, filesystemIsolation: false } as const

  /** 默认 `inherit`。此后端无法真正断网，默认 `none` 会让人误以为已经断网。 */
  readonly defaultNetworkProfile = 'inherit' as const

  constructor(
    private readonly options: {
      workspaceRoot: string
      maxOutputChars: number
      maxTotalOutputBytes: number
      assertCwd: (cwd: string) => string
      envAllowlist?: readonly string[]
    },
  ) {}

  private readonly budget = new LazyBudget(() => this.options.maxTotalOutputBytes)

  async isAvailable(): Promise<boolean> {
    return true
  }

  /** 宿主后端的事实：没有网络/文件系统隔离，也没有容器限额。 */
  async describeIsolation(): Promise<SandboxIsolationFacts> {
    return {
      backend: this.id,
      mount: this.options.workspaceRoot,
      network: this.defaultNetworkProfile,
      containerUser: { kind: 'host' },
    }
  }

  async exec(
    request: CommandRequestInput,
    signal?: AbortSignal,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ): Promise<CommandResult> {
    // 默认网络档位在后端内部补。分层沙箱要看命令有没有指定网络要求来选后端，
    // runtime 若统一填 `none`，只读 git 检查也会被送进容器。
    const req = normalizeCommandRequest(request, { networkProfile: this.defaultNetworkProfile })
    // 规则 ②：命令 cwd 必须落在授权工作区内
    const cwd = this.options.assertCwd(req.cwd)

    // `networkProfile === "none"` 而本后端不能隔离网络时，只能用正则拦明显的联网命令。
    // `node build.js`、`make` 这类间接联网拦不住，所以错误码是 NETWORK_INTENT_BLOCKED。
    // 要真断网用 Docker 后端（`--network none`）。
    if (req.networkProfile === 'none' && this.capabilities.networkIsolation === false) {
      if (networkIntentGuard(req)) {
        throw new AppError(
          'NETWORK_INTENT_BLOCKED',
          'Command looks like it needs network access, and the active sandbox backend cannot enforce network isolation ' +
            '(heuristic intent guard, not a hard block). Use the Docker sandbox backend for real network isolation.',
          { details: { executable: req.executable, networkProfile: req.networkProfile } },
        )
      }
    }

    const result: RunProcessResult = await runProcess(
      { ...req, cwd },
      {
        maxOutputChars: this.options.maxOutputChars,
        maxTotalOutputBytes: this.options.maxTotalOutputBytes,
        ...(signal ? { signal } : {}),
        ...(options?.onOutput ? { onOutput: options.onOutput } : {}),
        ...(this.options.envAllowlist ? { envAllowlist: this.options.envAllowlist } : {}),
      },
      this.budget.get(),
    )

    if (result.spawnError) {
      throw new AppError('COMMAND_EXIT_NONZERO', result.spawnError, {
        details: { executable: req.executable, args: req.args },
      })
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      truncated: result.truncated,
      outputLimitExceeded: result.outputLimitExceeded,
    }
  }
}

/** 懒初始化，构造时不要求 limit 已知。 */
class LazyBudget {
  private instance: OutputBudget | undefined
  constructor(private readonly limitOf: () => number) {}

  get(): OutputBudget {
    this.instance ??= new OutputBudget(this.limitOf())
    return this.instance
  }
}

/**
 * 网络意图拦截（启发式）。
 *
 * 只看命令文本里的常见联网工具名，不构成隔离：`node build.js`、`make` 等照样能联网。
 * 作用是在 `none` 档下挡住最明显的联网命令，并给出提示。
 */
const NETWORK_INTENT_PATTERN =
  /\b(curl|wget|nc|netcat|ssh|scp|rsync|git\s+(clone|fetch|pull|push)|npm\s+(install|publish)|pip\s+install|apt-get|apk\s+add)\b/i

function networkIntentGuard(request: { executable: string; args?: string[] }): boolean {
  const line = `${request.executable} ${(request.args ?? []).join(' ')}`
  return NETWORK_INTENT_PATTERN.test(line)
}
