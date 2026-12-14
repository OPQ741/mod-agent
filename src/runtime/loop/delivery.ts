/**
 * 交付前的那几条检查与报告生成（从 `loop.ts` 搬出，纯搬移、行为不变）。
 *
 * 这里的四个函数都只依赖入参与 `LoopDeps`，不碰主循环的局部状态：
 * - `pickFailureAnchor`：把最新一次验证的失败提炼成可跨轮记住的锚点；
 * - `buildDeliverySummary`：交付报告的固定骨架（改动清单 + 验证结论）；
 * - `inspectChangeScope`：变更范围守卫，超阈值才返回理由；
 * - `computeDiff`：按"改前/改后"读取器算统一 diff。
 */

import type { ValidationReport } from '../../shared/contracts'
import type { SandboxIsolationFacts, SandboxResourceLimits } from '../../sandbox/types'
import { diffText, summarize } from '../../patch/diff'
import type { TaskAnchors } from '../../context/system-prompt'
import type { ChangeScopeLimits } from '../change-scope'
import { evaluateChangeScope, parseNumstatChangedLines } from '../change-scope'
import type { LoopDeps } from './index'

/** 从最新一次验证里挑出"该记住的失败"：只取第一条 failed check。 */
export function pickFailureAnchor(validation: ValidationReport): TaskAnchors['lastFailure'] {
  const failed = validation.checks.find((check) => check.status === 'failed')
  if (!failed) return undefined
  return {
    checkId: failed.id,
    ...(failed.exitCode !== undefined ? { exitCode: failed.exitCode } : {}),
    summary: failed.summary,
    ...(failed.artifactUri ? { artifactUri: failed.artifactUri } : {}),
  }
}

export function buildDeliverySummary(
  summary: string,
  validation: ValidationReport | undefined,
  changedFiles: readonly string[],
  sandbox?: SandboxIsolationFacts,
): string {
  const lines = [
    '# Delivery report',
    '',
    summary.trim(),
    '',
    `## Changed files (${changedFiles.length})`,
    ...(changedFiles.length > 0 ? changedFiles.map((f) => `- ${f}`) : ['- (none)']),
    '',
    '## Validation',
  ]
  if (!validation) {
    lines.push(
      'No validation commands were run for this task. This is a verification gap, not a pass.',
    )
  } else {
    lines.push(`Status: ${validation.status}`)
    for (const check of validation.checks) {
      lines.push(
        `- [${check.status}] ${check.id}: ${check.command.join(' ')}${
          check.exitCode !== undefined ? ` (exit ${check.exitCode})` : ''
        }`,
      )
    }
  }
  lines.push('', '## Sandbox isolation')
  lines.push(...sandboxLines(sandbox), ...(sandbox?.note ? [`Note: ${sandbox.note}`] : []))
  return lines.join('\n')
}

/**
 * 交付报告里的隔离声明。
 *
 * 与 `doctor` 是**同一份事实、两种呈现**：这里给英文报告看，doctor 给终端看。
 * 刻意不做成"可选段落"：没有事实时必须明写"未报告"，否则读者会默认以为有隔离。
 */
function sandboxLines(sandbox: SandboxIsolationFacts | undefined): string[] {
  if (!sandbox) {
    return ['Not reported — no sandbox backend was selected. Do not assume isolation.']
  }
  const user =
    sandbox.containerUser.kind === 'uid'
      ? `workspace-owner(${sandbox.containerUser.uid}:${sandbox.containerUser.gid})`
      : sandbox.containerUser.kind === 'root'
        ? `root (${sandbox.containerUser.reason})`
        : 'host (no container)'
  return [
    `Backend: ${sandbox.backend}`,
    ...(sandbox.image ? [`Image: ${sandbox.image}`] : []),
    `Mount: ${sandbox.mount}`,
    `Network: ${sandbox.network}`,
    `Container user: ${user}`,
    `Limits: ${sandbox.limits ? limitText(sandbox.limits) : 'none (runs on host)'}`,
  ]
}

function limitText(limits: SandboxResourceLimits): string {
  return `cpus=${limits.cpus} · memory=${limits.memory} · pids=${limits.pids}`
}

/**
 * 变更范围守卫：文件数直接数 `changedFiles`；行数用 `git diff --numstat`。
 *
 * 没有配置阈值时零成本返回；`git` 不可用（非 git 工作区）或命令失败时不阻断，
 * 因为这条守卫是"额外的安全网"，不该成为仓库能否运行的硬依赖。
 */
export async function inspectChangeScope(
  deps: LoopDeps,
  workspaceRoot: string,
  fileCount: number,
): Promise<string | undefined> {
  const maxChangedFiles = deps.settings.limits.maxChangedFiles
  const maxChangedLines = deps.settings.limits.maxChangedLines
  if (maxChangedFiles === undefined && maxChangedLines === undefined) return undefined
  const limits: ChangeScopeLimits = {
    // 阈值是可选配置项；`?: number` 不接受显式 undefined，只传真配了的。
    ...(maxChangedFiles !== undefined ? { maxChangedFiles } : {}),
    ...(maxChangedLines !== undefined ? { maxChangedLines } : {}),
  }

  let changedLines: number | undefined
  if (maxChangedLines !== undefined) {
    try {
      const result = await deps.runCommand({
        executable: 'git',
        args: ['diff', '--numstat'],
        cwd: workspaceRoot,
        timeoutMs: 10_000,
        networkProfile: 'none',
        reason: 'Change scope guard',
      })
      if (result.exitCode === 0) changedLines = parseNumstatChangedLines(result.stdout)
    } catch (err) {
      deps.logger.warn('change_scope.numstat_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return evaluateChangeScope({ fileCount, limits }, changedLines)
}

/** 计算当前 diff（交付前用）。 */
export async function computeDiff(
  changedFiles: readonly string[],
  readBefore: (file: string) => Promise<string | undefined>,
  readAfter: (file: string) => Promise<string | undefined>,
): Promise<ReturnType<typeof summarize>> {
  const diffs = []
  for (const file of changedFiles) {
    const before = (await readBefore(file)) ?? ''
    const after = (await readAfter(file)) ?? ''
    if (before === after) continue
    diffs.push(diffText(before, after, file))
  }
  return summarize(diffs)
}
