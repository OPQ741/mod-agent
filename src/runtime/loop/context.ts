/**
 * ② 上下文装配。
 *
 * 一轮开始要准备三样东西：本轮可请求到的工具清单（按任务模式与延迟激活过滤）、
 * 每轮重算的锚点块（目标/计划/失败/预算，不经压缩），以及压缩后的消息序列。
 * 本阶段只读状态，不碰工具执行与状态迁移，可以脱离主循环单独测试。
 */

import type { TaskEvent } from '../../shared/contracts'
import type { ModelMessage } from '../../model/types'
import type { ToolRegistry } from '../../tools/registry'
import { buildAnchorsBlock } from '../../context/system-prompt'
import { compact, dedupeMessages } from '../../context/compaction'
import { estimateToolSpecsTokens } from '../../shared/tokens'
import { resolveContextWindowTokens } from '../../model/catalog'
import type { LoopRuntime } from './state'

/** 一轮装配的产物：工具清单 + 实际发给模型的消息。 */
export interface TurnContext {
  /** 本轮装配出的工具集合（`specs` 下发 schema，`executable` 收口执行）。 */
  assembled: ReturnType<ToolRegistry['assemble']>
  /** 本轮真正可执行的工具名，执行层按它收口。 */
  availableToolNames: Set<string>
  /** 压缩后的消息序列（含 system 与动态上下文）。 */
  sentMessages: ModelMessage[]
}

export async function* assembleTurn(
  rt: LoopRuntime,
  summarizeMiddle: (middle: readonly ModelMessage[]) => Promise<string>,
): AsyncGenerator<TaskEvent, TurnContext, void> {
  const messages = rt.s.messages
  /* ---- ② 上下文装配（含压缩） ---- */
  const assembled = rt.deps.registry.assemble({
    taskMode: rt.effectiveTaskMode(),
    permissionMode: rt.options.permissionMode,
    ...(rt.deps.activatedDeferred ? { activatedDeferred: rt.deps.activatedDeferred() } : {}),
  })
  // 本轮可被请求到的工具集合。装配层已按任务模式与延迟激活算过，
  // 执行层用同一份清单收口，只读档与 `tool_search` 才不会只是提示。
  const availableToolNames = new Set(assembled.executable)
  // 锚点块：目标、计划、最近失败、被拒原因、预算余额。每轮重新渲染，不参与折叠和摘要，
  // 避免摘要漏掉关键事实后被后续步骤一路信任。
  const anchors = buildAnchorsBlock({
    objective: rt.task.userRequest,
    ...(rt.s.activePlan
      ? {
          plan: {
            summary: rt.s.activePlan.summary,
            // 只列未完成步骤，完成度由 done/total 给出。阻塞与进行中的步骤带状态标记，
            // 方便模型看到卡在哪一步。
            pending: rt.s.activePlan.steps
              .filter((step) => step.status !== 'done')
              .map((step) =>
                step.status === 'pending'
                  ? `${step.id}: ${step.objective}`
                  : `${step.id} (${step.status}): ${step.objective}`,
              ),
            done: rt.s.activePlan.steps.filter((step) => step.status === 'done').length,
            total: rt.s.activePlan.steps.length,
            revision: rt.s.activePlan.revision,
          },
        }
      : {}),
    ...(rt.s.lastFailure ? { lastFailure: rt.s.lastFailure } : {}),
    ...(rt.s.permissionDenials.length > 0
      ? {
          blockers: rt.s.permissionDenials
            .slice(-3)
            .map((denial) => `${denial.toolName}: ${denial.reason}`),
        }
      : {}),
    budget: {
      roundsUsed: rt.s.turns,
      maxRounds: rt.task.budget.maxRounds,
      costUsd: rt.s.usage.costUsd,
      maxCostUsd: rt.task.budget.maxCostUsd,
    },
  })
  const refreshedProjectRules = await rt.options.dynamicProjectRules?.()
  const contextMessages: ModelMessage[] = [
    { role: 'system', content: rt.options.systemPrompt },
    {
      role: 'user',
      content: [
        rt.options.dynamicContext(rt.s.turns + 1, rt.s.activePlan),
        anchors,
        rt.options.repoMap,
        refreshedProjectRules,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join('\n\n'),
    },
    ...messages,
  ]

  let sentMessages = contextMessages
  if (rt.options.compactionEnabled !== false) {
    const compacted = await compact(dedupeMessages(contextMessages), {
      contextWindowTokens: resolveContextWindowTokens(
        rt.deps.settings.limits.contextWindowTokens,
        rt.deps.settings.model,
      ),
      threshold: rt.deps.settings.limits.compactionThreshold,
      // 本轮下发的工具 schema 不进消息数组，但同样占窗口，必须计入总占用。
      overheadTokens: estimateToolSpecsTokens(assembled.specs),
      calibrationFactor: rt.s.tokenCalibrator.factor(),
      summarizer: summarizeMiddle,
    })
    if (compacted.compacted) {
      // 压缩前后各发一条事件（development-guide.md §9.6）
      yield await rt.sink.emit('task.warning', {
        reason: 'context_compacted',
        beforeTokens: compacted.beforeTokens,
        afterTokens: compacted.afterTokens,
        folded: compacted.folded,
        ...(compacted.summary
          ? { summarized: true, summaryChars: compacted.summary.length }
          : { summarized: false }),
      })
      sentMessages = compacted.messages
      rt.deps.metrics.increment('context.compaction')
    }
  }

  return { assembled, availableToolNames, sentMessages }
}
