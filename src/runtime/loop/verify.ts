/**
 * ⑤ 验证与交付。模型给出 final 不等于任务成功：先跑验收检查，失败进修复轮，
 * 通过才写交付报告。1. 验证命令要过策略（`authorize` → `evaluateValidation`），
 * 仓库内容不能直接指挥 agent 执行命令；2. 验证失败且还有修复预算：回灌诊断、
 * 落检查点、回循环顶部；3. 交付报告落盘（`persistArtifact`）后才发 `task.completed`。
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
  const checks = rt.options.validationChecks ?? []
  // 自动发现的检查只服务于"改完之后验一遍"：纯聊天、只读问答、计划模式这类
  // 没有改动文件的收尾不跑项目脚本，否则随便说句 hello 也会触发
  // typecheck/lint/test/build（随后还可能因未授权落成 partial）。
  // 调用方显式传入的检查（--check / SDK）保留原语义，即使没有改动也照常执行。
  const hasExplicitChecks = checks.some((check) => check.source !== 'discovered')
  const shouldValidate = checks.length > 0 && (changedFiles.size > 0 || hasExplicitChecks)
  if (shouldValidate) {
    // 状态机上验证是独立的 `validating` 阶段
    const toValidating = await rt.moveTo('validating')
    if (toValidating) yield toValidating
    yield await rt.sink.emit('validation.started', {
      checks: checks.map((c) => c.id),
    })
    validation = await runChecks(checks, {
      // 验证命令要过策略，不能直接走沙箱，否则 bypass-immune deny 的命令也会
      // 被放行，从仓库 `package.json` 发现的命令还能自我授权。判定见
      // `PolicyEngine.evaluateValidation`：bypass-immune 与 deny 规则永远生效；
      // 仓库发现的命令需要显式 allow 规则或本会话审批记录，用户显式给出的
      // 命令视为已授权。
      authorize: async (check) => {
        const executable = check.command[0]
        if (!executable) return
        const decision = await rt.deps.policy.evaluateValidation(
          {
            // 与 `test.run` 同名同形，可直接复用会话放行记录，不必再问一遍。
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
    const count = (status: string): number =>
      validation?.checks.filter((check) => check.status === status).length ?? 0
    const blockedChecks = validation.checks
      .filter((check) => check.status === 'blocked')
      .map((check) => check.id)
    yield await rt.sink.emit('validation.completed', {
      status: validation.status,
      checks: validation.checks.length,
      passed: count('passed'),
      failed: count('failed'),
      blocked: count('blocked'),
      skipped: count('skipped'),
      ...(blockedChecks.length > 0 ? { blockedChecks } : {}),
    })

    // 验证没过进 Repair Loop，不照常交付，否则必过检查挂了也会以退出码 0 交付成功。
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
