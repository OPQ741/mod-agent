/**
 * ② 上下文装配（从 `runTask` 抽出，行为不变）。
 *
 * 一轮开始要准备三样东西：本轮**可请求到**的工具清单（按任务模式与延迟激活过滤）、
 * 每轮重算的锚点块（目标/计划/失败/预算，不经压缩保留），以及压缩后的消息序列。
 *
 * 为什么单独成阶段：它只读"本轮到哪一轮、计划是什么、上次失败在哪"，不碰工具执行
 * 与状态迁移，所以能脱离主循环单独构造输入来验证（压缩阈值、锚点内容、工具过滤）。
 */

import type { TaskEvent } from '../../shared/contracts.js'
import type { ModelMessage } from '../../model/types.js'
import type { ToolRegistry } from '../../tools/registry.js'
import { buildAnchorsBlock } from '../../context/system-prompt.js'
import { compact, dedupeMessages } from '../../context/compaction.js'
import { resolveContextWindowTokens } from '../../model/catalog.js'
import type { LoopRuntime } from './state.js'

/** 一轮装配的产物：工具清单 + 实际发给模型的消息。 */
export interface TurnContext {
  /** 本轮装配出的工具集合（`specs` 下发 schema，`executable` 收口执行）。 */
  assembled: ReturnType<ToolRegistry['assemble']>
  /** 本轮真正可执行的工具名（执行层按它收口，避免"模型点名就能跑"）。 */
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
  /**
   * 本轮真正"可被请求到"的工具集合。
   *
   * 装配层已经按任务模式与延迟激活算过一遍；执行层必须用同一份清单收口，
   * 否则只读档与 `tool_search` 都只是给模型看的提示，谁点名谁就能跑。
   */
  const availableToolNames = new Set(assembled.executable)
  /**
   * 锚点块：目标、计划、最近失败、被拒原因、预算余额。
   *
   * 这些内容**每轮重新渲染**、不参与折叠/摘要。压缩最危险的失败模式是"摘要
   * 漏掉关键事实，之后每一步都信任它"；锚点让关键事实根本不经摘要。
   */
  const anchors = buildAnchorsBlock({
    objective: rt.task.userRequest,
    ...(rt.s.activePlan
      ? {
          plan: {
            summary: rt.s.activePlan.summary,
            /**
             * 只列**未完成**步骤：已完成的步骤留在列表里只会稀释注意力，
             * 而完成度由 done/total 单独给出。阻塞与进行中要带状态标记 ——
             * "卡在哪一步"是模型最需要而摘要最容易丢掉的信息。
             */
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
