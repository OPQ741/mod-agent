/**
 * 命令与测试工具（security.md §4 / tools-and-extensions.md §2.5）。
 *
 * 接口是结构化 `executable + args[]`，不接受整段 shell 字符串，
 * 避免把模型生成的文本直接交给有宿主机权限的 shell。
 *
 * 命令达到 timeout 时统一终止整个进程树。后台进程管理器尚未实现，
 * 因此 API 不暴露“超时后转后台”选项，避免声明一个执行器并不支持的行为。
 */

import { z } from 'zod'
import { NetworkProfileSchema } from '../../shared/contracts'
import type { AgentTool, CommandRequestInput, ToolExecutionContext } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import { isRecord } from '../../shared/guards'
import { renderCommandResult } from '../executor'
import { extractFailureSummary } from '../../shared/failure-summary'

// 从 shared/failure-summary 再导出。
export { extractFailureSummary }
import type { PathGuard } from '../../policy/pathguard'

const AbsolutePath = z
  .string()
  .min(1)
  .refine(
    (value) => value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(value),
    {
      message: 'cwd must be an absolute path',
    },
  )

const CommandRunInputSchema = z.object({
  /** 要执行的程序名或绝对路径。不接受 shell 字符串。 */
  executable: z.string().min(1),
  /** 参数数组。每个元素是一个独立参数，不做 shell 解析。 */
  args: z.array(z.string()).default([]),
  cwd: AbsolutePath,
  /** 超时由运行时按 `settings.limits` 补齐与封顶，schema 里不写默认值。 */
  timeoutMs: z.number().int().positive().optional(),
  reason: z.string().min(1, 'reason is required: explain why this command is needed'),
  /**
   * 网络档位。省略时由运行时按沙箱后端能力补齐
   * （Docker → `none`，受限子进程 → `inherit`），见 `normalizeCommandRequest`。
   */
  networkProfile: NetworkProfileSchema.optional(),
})
export type CommandRunInput = z.infer<typeof CommandRunInputSchema>

export interface CommandLimits {
  defaultTimeoutMs: number
  maxTimeoutMs: number
}

const DEFAULT_COMMAND_LIMITS: CommandLimits = {
  defaultTimeoutMs: 120_000,
  maxTimeoutMs: 600_000,
}

/** 补齐默认值并封顶；策略层与执行层必须用同一个值。 */
export function resolvedCommandTimeout(
  requested: number | undefined,
  limits: CommandLimits = DEFAULT_COMMAND_LIMITS,
): number {
  const timeout = requested ?? limits.defaultTimeoutMs
  return Math.min(Math.max(timeout, 1), limits.maxTimeoutMs)
}

export function createCommandRunTool(deps: {
  pathGuard: PathGuard
  limits?: Partial<CommandLimits>
}): AgentTool<CommandRunInput> {
  const limits: CommandLimits = { ...DEFAULT_COMMAND_LIMITS, ...deps.limits }
  return {
    name: 'command.run',
    description:
      'Run a single command inside the authorized workspace. Pass the executable and an args array (never a shell string). The command is subject to policy review, runs in the sandbox, and is killed as a whole process group on timeout.',
    inputSchema: CommandRunInputSchema,
    risk: 'command',
    idempotency: 'non_idempotent',
    timeoutMs: 600_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyCommand: (input): CommandRequestInput => ({
      executable: input.executable,
      args: input.args,
      cwd: input.cwd,
      timeoutMs: resolvedCommandTimeout(input.timeoutMs, limits),
      networkProfile: input.networkProfile,
      reason: input.reason,
    }),
    policyPaths: (input) => [input.cwd],
    // 长命令（构建、测试）需要边跑边看输出，主循环据此开启进度 flush
    streamsOutput: true,
    async execute(input, ctx: ToolExecutionContext) {
      const cwd = deps.pathGuard.assertCwd(input.cwd)
      const result = await ctx.runCommand(
        {
          executable: input.executable,
          args: input.args,
          cwd,
          timeoutMs: Math.min(
            resolvedCommandTimeout(input.timeoutMs, limits),
            ctx.timeoutMs || resolvedCommandTimeout(input.timeoutMs, limits),
          ),
          networkProfile: input.networkProfile,
          reason: input.reason,
        },
        // 增量输出只转发：节流与事件形状由主循环决定（见 ToolExecutionContext.onOutput）
        ctx.onOutput ? { onOutput: ctx.onOutput } : undefined,
      )

      const rendered = renderCommandResult(result)
      return {
        executable: input.executable,
        args: input.args,
        cwd,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        truncated: rendered.truncated,
        output: rendered.text,
        ...(result.stderr.trim().length > 0 && result.exitCode !== 0
          ? { stderr: result.stderr.slice(0, 4_000) }
          : {}),
        ...(result.exitCode !== 0
          ? {
              hint: `Exit code ${result.exitCode}. Read the failure output, form a hypothesis, then fix and re-run.`,
            }
          : {}),
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * test.run
 * ------------------------------------------------------------------ */

const TestRunInputSchema = z.object({
  cwd: AbsolutePath,
  /** 要跑的检查命令（数组形式）。省略时从 package.json scripts 发现候选。 */
  command: z.array(z.string()).min(1).optional(),
  /** 只跑匹配这些关键词的目标（透传给测试框架）。 */
  filter: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
})
export type TestRunInput = z.infer<typeof TestRunInputSchema>

export interface DiscoveredCheck {
  id: string
  command: string[]
  confidence: number
  source: string
}

/**
 * 从 package.json 推断检查命令（verification-and-multiagent.md §2）。
 *
 * 自动发现的命令只是候选，执行前仍要过 Policy，
 * 不直接执行 README 里复制来的任意命令。
 */
export function discoverChecks(packageJson: unknown): DiscoveredCheck[] {
  const scripts = readScripts(packageJson)
  const checks: DiscoveredCheck[] = []
  const candidates: Array<{ id: string; script: string; confidence: number }> = [
    { id: 'typecheck', script: 'typecheck', confidence: 0.95 },
    { id: 'lint', script: 'lint', confidence: 0.9 },
    { id: 'test', script: 'test', confidence: 0.95 },
    { id: 'build', script: 'build', confidence: 0.8 },
  ]
  const runner = detectRunner(packageJson)
  for (const candidate of candidates) {
    const value = scripts[candidate.script]
    if (typeof value !== 'string') continue
    checks.push({
      id: candidate.id,
      command: toArgs(runner, candidate.script),
      confidence: candidate.confidence,
      source: `package.json scripts.${candidate.script}`,
    })
  }
  return checks
}

function readScripts(packageJson: unknown): Record<string, string> {
  const scripts = isRecord(packageJson) ? packageJson['scripts'] : undefined
  if (!isRecord(scripts)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(scripts)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

/**
 * 识别包管理器。
 *
 * 同时看 `packageManager` 字段和脚本文案：只看脚本会在仅声明
 * `packageManager` 的仓库上误选 npm，绕过锁定的包管理器版本。
 */
function detectRunner(packageJson: unknown): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  const declared = isRecord(packageJson) ? packageJson['packageManager'] : undefined
  if (typeof declared === 'string') {
    const name = declared.split('@', 1)[0]?.toLowerCase()
    if (name === 'pnpm' || name === 'yarn' || name === 'bun') return name
  }

  const scripts = readScripts(packageJson)
  const all = Object.values(scripts).join(' ')
  if (/\bpnpm\b/.test(all)) return 'pnpm'
  if (/\byarn\b/.test(all)) return 'yarn'
  if (/\bbun\b/.test(all)) return 'bun'
  return 'npm'
}

function toArgs(runner: 'npm' | 'pnpm' | 'yarn' | 'bun', script: string): string[] {
  if (runner === 'yarn') return ['yarn', script]
  return [runner, 'run', script]
}

export function createTestRunTool(deps: {
  pathGuard: PathGuard
  /** 读取 package.json 的注入函数。 */
  readPackageJson: (cwd: string) => Promise<unknown>
  limits?: Partial<CommandLimits>
}): AgentTool<TestRunInput> {
  const limits: CommandLimits = {
    defaultTimeoutMs: 300_000,
    maxTimeoutMs: DEFAULT_COMMAND_LIMITS.maxTimeoutMs,
    ...deps.limits,
  }
  return {
    name: 'test.run',
    description:
      "Run the project's verification command (typecheck / lint / test / build) inside the authorized workspace. Omit `command` to auto-discover from package.json scripts. Commands are terminated as a process tree on timeout. Returns exit code, duration and a trimmed failure summary.",
    inputSchema: TestRunInputSchema,
    risk: 'command',
    idempotency: 'keyed',
    timeoutMs: 600_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyPaths: (input) => [input.cwd],
    // 验证命令通常最慢，增量输出最有用
    streamsOutput: true,
    policyCommand: (input) => ({
      executable: input.command?.[0] ?? 'npm',
      // filter 会拼进真实 argv，判定时要一起算上，否则批准的命令和执行的命令不一致。
      args: [...(input.command?.slice(1) ?? ['test']), ...(input.filter ? [input.filter] : [])],
      cwd: input.cwd,
      timeoutMs: resolvedCommandTimeout(input.timeoutMs, limits),
      networkProfile: 'none',
      reason: 'Run project verification',
    }),
    /**
     * 在校验阶段落定自动发现的命令。
     *
     * `policyCommand` 在校验之后求值（见 runtime/loop.ts 的 decide），
     * 这里补全 `input.command`，策略层批准的就是实际执行的命令。
     */
    async validate(input) {
      if (input.command && input.command.length > 0) return
      const packageJson = await deps.readPackageJson(input.cwd)
      const checks = discoverChecks(packageJson).sort((a, b) => b.confidence - a.confidence)
      const chosen = checks.find((c) => c.id === 'test') ?? checks[0]
      if (!chosen) {
        throw new AppError(
          'INVALID_INPUT',
          'No test command could be discovered in package.json. ' +
            'Pass `command` explicitly, e.g. ["npm", "run", "test"].',
        )
      }
      input.command = chosen.command
    },
    async execute(input, ctx: ToolExecutionContext) {
      const cwd = deps.pathGuard.assertCwd(input.cwd)

      let command = input.command
      let source = 'explicit'
      if (!command) {
        const packageJson = await deps.readPackageJson(cwd)
        const checks = discoverChecks(packageJson).sort((a, b) => b.confidence - a.confidence)
        const chosen = checks.find((c) => c.id === 'test') ?? checks[0]
        if (!chosen) {
          throw new AppError(
            'COMMAND_EXIT_NONZERO',
            'No test command could be discovered. Pass `command` explicitly, e.g. ["npm", "run", "test"].',
          )
        }
        command = chosen.command
        source = chosen.source
      }

      const executable = command[0]
      const args = command.slice(1)
      if (executable === undefined) {
        throw new AppError('INVALID_INPUT', 'command must not be empty')
      }
      if (input.filter) args.push(input.filter)

      const result = await ctx.runCommand(
        {
          executable,
          args,
          cwd,
          timeoutMs: Math.min(
            resolvedCommandTimeout(input.timeoutMs, limits),
            ctx.timeoutMs || resolvedCommandTimeout(input.timeoutMs, limits),
          ),
          networkProfile: 'none',
          reason: 'Run project verification',
        },
        ctx.onOutput ? { onOutput: ctx.onOutput } : undefined,
      )

      const rendered = renderCommandResult(result)
      return {
        command: [executable, ...args],
        source,
        cwd,
        exitCode: result.exitCode,
        passed: result.exitCode === 0,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        truncated: rendered.truncated,
        output: rendered.text,
        ...(result.exitCode !== 0
          ? {
              failureSummary: extractFailureSummary(result.stdout, result.stderr),
              hint:
                'Tests failed. Identify the failing assertion, form a hypothesis about the cause, ' +
                'make the minimal fix, then re-run. Do not edit tests to make them pass.',
            }
          : {}),
      }
    },
  }
}
