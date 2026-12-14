/**
 * ⑤ 验证与交付（从 `runTask` 抽出，行为不变）。
 *
 * 模型给出 final 不等于任务成功：先跑验收检查，失败进修复轮，通过才写交付报告。
 * 三条硬约束都在这里：
 * 1. 验证命令必须过策略（`authorize` → `evaluateValidation`），否则仓库内容能指挥 agent 执行任意命令；
 * 2. 验证失败且还有修复预算 → 回灌诊断、落检查点、回循环顶部，而不是照常交付；
 * 3. 交付报告落盘（`persistArtifact`）后才发 `task.completed`。
 */

import type { Decision, TaskEvent, ValidationReport } from '../../shared/contracts'
import { normalizeCommandRequest } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import {
  VALIDATION_TIMEOUT_MS,
  mapAcceptance,
  runChecks,
  summarizeReport,
} from '../../validation/runner'
import { persistArtifact } from './artifacts'
import { saveCheckpoint } from './plumbing'
import { pickFailureAnchor, buildDeliverySummary } from './delivery'
import type { LoopRuntime, StageResult } from './state'

export async function* validateAndDeliver(
  rt: LoopRuntime,
  decided: Extract<Decision, { type: 'final' }>,
): AsyncGenerator<TaskEvent, StageResult, void> {
  const messages = rt.s.messages
  const changedFiles = rt.s.changedFiles
  messages.push({ role: 'assistant', content: decided.summary })
  await rt.flushMessages()

  let validation: ValidationReport | undefined
  if (rt.options.validationChecks && rt.options.validationChecks.length > 0) {
    // 验证是一个独立阶段：状态机上它是 `validating`，不是"还在 executing"
    const toValidating = await rt.moveTo('validating')
    if (toValidating) yield toValidating
    yield await rt.sink.emit('validation.started', {
      checks: rt.options.validationChecks.map((c) => c.id),
    })
    validation = await runChecks(rt.options.validationChecks, {
      /**
       * 验证命令**必须过策略**。
       *
       * 之前这里直接把 `rt.deps.runCommand`（沙箱）交下去，验证流水线因此成为
       * 整个策略体系之外唯一一条执行通道：`rm -rf` 明明被判为 bypass-immune
       * deny，验证阶段照样执行并报 `passed`；而验证命令默认还是从仓库的
       * `package.json` 自动发现的 —— 仓库内容于是能指挥 agent 执行任意命令。
       *
       * 判定规则见 `PolicyEngine.evaluateValidation`：bypass-immune 与 deny
       * 规则永远生效；仓库内容发现的命令不能自我授权（必须有显式 allow 规则
       * 或本会话审批记录），用户显式给出的命令视为已授权。
       */
      authorize: async (check) => {
        const executable = check.command[0]
        if (!executable) return
        const decision = await rt.deps.policy.evaluateValidation(
          {
            // 与 `test.run` 同名同形，这样"模型跑过一次并获批"能直接复用
            // 会话放行记录，不必在验证阶段再问一遍。
            toolName: 'test.run',
            risk: 'command',
            args: {
              cwd: check.cwd,
              command: check.command,
              timeoutMs: VALIDATION_TIMEOUT_MS,
            },
            command: normalizeCommandRequest({
              executable,
              args: check.command.slice(1),
              cwd: check.cwd,
              timeoutMs: VALIDATION_TIMEOUT_MS,
              networkProfile: 'none',
              reason: `Validation check: ${check.kind}`,
            }),
            paths: [check.cwd],
            permissionMode: rt.options.permissionMode,
            taskMode: rt.effectiveTaskMode(),
          },
          { userProvided: check.source !== 'discovered' },
        )
        if (decision.effect !== 'allow') {
          throw new AppError('TOOL_PERMISSION_DENIED', decision.reason, {
            details: { matchedRule: decision.matchedRule },
          })
        }
      },
      runCommand: rt.deps.runCommand,
      persistArtifact: async (content, kind) =>
        persistArtifact(rt.deps, rt.options.taskId, content, kind),
    })
    if (rt.options.acceptanceCriteria) mapAcceptance(rt.options.acceptanceCriteria, validation)
    // 失败锚点跟着最新一次验证走：修好后自动消失，不会留着旧错误误导下一轮
    rt.s.lastFailure = pickFailureAnchor(validation)
    yield await rt.sink.emit('validation.completed', {
      status: validation.status,
      checks: validation.checks.length,
    })

    /**
     * 验证没过 → 进 Repair Loop，而不是照常交付。
     *
     * 之前这里无论验证结果一律 `completed + success`，
     * 于是"必过检查挂了"也能交付成功 —— 交付报告里那行 Status: failed 是唯一痕迹，
     * 退出码还是 0，流水线照样往下走。验证的意义就在于它能拦住交付。
     */
    if (validation.status === 'failed') {
      const diagnosis = summarizeReport(validation)
      if (rt.s.usage.repairRounds < rt.task.budget.maxRepairRounds) {
        rt.s.usage.repairRounds += 1
        rt.deps.metrics.increment('loop.repair')
        yield await rt.sink.emit('task.warning', {
          reason: 'validation_failed',
          attempt: rt.s.usage.repairRounds,
          limit: rt.task.budget.maxRepairRounds,
          diagnosis,
        })
        const toRepairing = await rt.moveTo('repairing')
        if (toRepairing) yield toRepairing
        messages.push({
          role: 'user',
          content:
            `[validation-failed] The delivery checks did not pass (repair ${rt.s.usage.repairRounds}/${rt.task.budget.maxRepairRounds}).\n\n` +
            `${diagnosis}\n\n` +
            'Fix the root cause, then reply with a final summary when you believe it passes. ' +
            'Do not weaken or skip the checks to make them green.',
        })
        rt.s.progressGuard.reset()
        await rt.flushMessages()
        const repaired = await saveCheckpoint(
          rt.deps,
          rt.options,
          rt.s.currentStatus,
          messages,
          changedFiles,
          rt.sink,
          rt.s.activePlan,
        )
        yield repaired
        return { kind: 'continue' }
      }
      yield await rt.sink.emit('task.failed', {
        code: 'TEST_FAILED',
        message: `Validation failed after ${rt.s.usage.repairRounds} repair round(s)`,
        diagnosis,
      })
      const settled = await rt.finish(
        'failed',
        'error_during_execution',
        `Validation did not pass and repair budget (${rt.task.budget.maxRepairRounds}) is exhausted.\n\n${diagnosis}`,
        validation,
      )
      if (settled.event) yield settled.event
      return { kind: 'finished', outcome: settled.outcome }
    }
  }

  const report = buildDeliverySummary(
    decided.summary,
    validation,
    [...changedFiles],
    rt.deps.sandboxFacts,
  )
  await persistArtifact(rt.deps, rt.options.taskId, report, 'delivery-report')
  yield await rt.sink.emit('task.completed', {
    subtype: 'success',
    summary: decided.summary,
    validationStatus: validation?.status ?? 'not_run',
    changedFiles: [...changedFiles],
    turns: rt.s.turns,
    permissionDenials: rt.s.permissionDenials,
  })
  const settled = await rt.finish('completed', 'success', decided.summary, validation)
  if (settled.event) yield settled.event
  return { kind: 'finished', outcome: settled.outcome }
}
