/**
 * 验证流水线（verification-and-multiagent.md §1）。
 *
 * 按成本从低到高运行，避免每一轮都跑全仓库的耗时任务：
 *   diff 可应用 → 格式 → 受影响包的类型检查 → lint → 相关测试 → 构建 → 全量
 *
 * 某一步失败即进入 Repair Loop，不等到最后一步。
 *
 * 不同错误码的恢复策略不同：`TEST_FAILED` 让模型进 Repair Loop 去修；
 * `NETWORK_BLOCKED` / `NETWORK_INTENT_BLOCKED` 不是代码的错（出口被拦，或命令被判定要联网），
 * 不应让模型反复重写代码；`TOOL_PERMISSION_DENIED` 不能让模型换命令绕过策略。
 */

import type { CommandRequestInput, CommandResult, ValidationReport } from '../shared/contracts'
import { AppError } from '../shared/errors'
import { extractFailureSummary } from '../shared/failure-summary'

export type CheckKind = 'format' | 'typecheck' | 'lint' | 'test' | 'build'

/**
 * 单条验证命令的超时。策略判定与实际 kill 使用同一个值，避免批准值与执行值不一致。
 */
export const VALIDATION_TIMEOUT_MS = 300_000

export interface ValidationCheck {
  id: string
  kind: CheckKind
  command: string[]
  /** 该检查是否必须通过（false 时失败只记 partial，不判 failed）。 */
  required: boolean
  /** 工作目录。 */
  cwd: string
  /**
   * 命令来源，决定能否自我授权。
   *
   * - `user`（默认）：调用方显式给出（CLI `--check`、SDK），视为已授权；
   * - `discovered`：从仓库内容（`package.json` scripts）发现，不能自我授权。
   */
  source?: 'user' | 'discovered'
}

export interface RunCheckContext {
  runCommand: (req: CommandRequestInput) => Promise<CommandResult>
  /**
   * 执行前的授权检查（策略判定）。抛错记为 `blocked`（没能验证），不记为 `failed`，
   * 以免模型去改代码或换命令绕过策略。
   */
  authorize?: (check: ValidationCheck) => Promise<void>
  /** 大结果落盘，返回可引用的 URI。 */
  persistArtifact: (content: string, kind: string) => Promise<{ uri: string; sha256: string }>
}

/** 成本递增顺序，流水线按此顺序运行。 */
const COST_ORDER: Readonly<Record<CheckKind, number>> = {
  format: 0,
  typecheck: 1,
  lint: 2,
  test: 3,
  build: 4,
}

/**
 * 运行检查列表，产出归一化的 ValidationReport。
 *
 * 每条 check 的状态都来自真实执行的退出码，不采信模型的口头声明。
 */
export async function runChecks(
  checks: readonly ValidationCheck[],
  ctx: RunCheckContext,
): Promise<ValidationReport> {
  const ordered = [...checks].sort((a, b) => COST_ORDER[a.kind] - COST_ORDER[b.kind])
  const report: ValidationReport = { status: 'not_run', checks: [], acceptance: [] }

  if (ordered.length === 0) {
    report.status = 'not_run'
    return report
  }

  let requiredFailed = false
  let anyRan = false
  /** 有检查没跑成（非必过检查失败，或必过检查被策略挡住），对应契约里的 `partial`。 */
  let anyFailed = false
  /** 必过检查被策略挡住：不判成代码有问题，也不算验证通过。 */
  let requiredBlocked = false

  for (const check of ordered) {
    const executable = check.command[0]
    if (!executable) {
      report.checks.push({
        id: check.id,
        command: check.command,
        status: 'skipped',
        summary: 'Empty command',
      })
      continue
    }

    const startedAt = Date.now()
    try {
      // 授权先于执行，被策略挡住的命令不进沙箱
      if (ctx.authorize) await ctx.authorize(check)
      const result = await ctx.runCommand({
        executable,
        args: check.command.slice(1),
        cwd: check.cwd,
        timeoutMs: VALIDATION_TIMEOUT_MS,
        networkProfile: 'none',
        reason: `Validation check: ${check.kind}`,
      })
      anyRan = true
      const passed = result.exitCode === 0

      let artifactUri: string | undefined
      if (!passed) {
        const summary = extractFailureSummary(result.stdout, result.stderr)
        const stored = await ctx.persistArtifact(
          `exit=${result.exitCode}\n\n${result.stdout}\n\n${result.stderr}`,
          `validation-${check.kind}`,
        )
        artifactUri = stored.uri
        report.checks.push({
          id: check.id,
          command: check.command,
          status: 'failed',
          exitCode: result.exitCode,
          durationMs: Date.now() - startedAt,
          summary: summary.slice(0, 4_000),
          ...(artifactUri ? { artifactUri } : {}),
        })
        if (check.required) {
          requiredFailed = true
          // 便宜的检查先失败就停止流水线
          break
        }
        anyFailed = true
        continue
      }

      report.checks.push({
        id: check.id,
        command: check.command,
        status: 'passed',
        exitCode: 0,
        durationMs: Date.now() - startedAt,
        summary: `exit 0 in ${Date.now() - startedAt}ms`,
      })
    } catch (err) {
      // 抛异常说明没拿到退出码，不计入 `anyRan`。
      // 策略挡住表示这次没能验证，不是代码有问题，所以记 blocked 而不是 failed。
      const appError =
        err instanceof AppError ? err : new AppError('COMMAND_EXIT_NONZERO', String(err))
      report.checks.push({
        id: check.id,
        command: check.command,
        status: 'blocked',
        durationMs: Date.now() - startedAt,
        summary: `${appError.code}: ${appError.message}`,
      })
      if (check.required) {
        if (appError.code === 'TOOL_PERMISSION_DENIED') {
          // 被挡住就继续跑后面的检查，但不算通过（见 requiredBlocked）
          requiredBlocked = true
          continue
        }
        requiredFailed = true
        break
      }
      anyFailed = true
    }
  }

  // `requiredBlocked` 单独判 `partial`：全部检查被策略挡住时 `anyRan` 为 false，
  // 但结果应是"没被授权"，而不是"没配验证"（`not_run`）。
  report.status = requiredFailed
    ? 'failed'
    : requiredBlocked
      ? 'partial'
      : !anyRan
        ? 'not_run'
        : anyFailed
          ? 'partial'
          : 'passed'
  return report
}

/** 把验收条件映射到报告（默认按检查结果推断，不做模型自评）。 */
export function mapAcceptance(
  acceptanceCriteria: ReadonlyArray<{ id: string; description: string }>,
  report: ValidationReport,
): ValidationReport {
  const evidence = report.checks
    .filter((c) => c.status === 'passed')
    .map((c) => `${c.id}: ${c.command.join(' ')} (exit 0)`)
  report.acceptance =
    report.status === 'passed'
      ? acceptanceCriteria.map((criterion) => ({
          criterionId: criterion.id,
          status: 'verified' as const,
          evidence,
        }))
      : acceptanceCriteria.map((criterion) => ({
          criterionId: criterion.id,
          status: 'not_verified' as const,
        }))
  return report
}

/** 报告的人读摘要（用于 TUI 与 headless text 输出）。 */
export function summarizeReport(report: ValidationReport): string {
  const lines = [`Validation: ${report.status}`]
  for (const check of report.checks) {
    lines.push(
      `  [${check.status}] ${check.id} (${check.command.join(' ')})${check.exitCode !== undefined ? ` exit=${check.exitCode}` : ''}`,
    )
  }
  return lines.join('\n')
}
