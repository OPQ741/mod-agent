/**
 * 预算门禁（agent-loop.md §6 / mini-swe-agent 实证）。
 *
 * 终止条件分三类：步数、成本、墙钟时间，缺一类就可能跑飞。
 * 阈值全部来自配置，不写死示例值（agent-loop.md §6）。
 */

import type { Budget, BudgetUsage } from '../shared/contracts'
import { AppError } from '../shared/errors'

export type BudgetDimension =
  'rounds' | 'toolCalls' | 'costUsd' | 'wallClockMs' | 'inputTokens' | 'repairRounds'

export interface BudgetViolation {
  dimension: BudgetDimension
  limit: number
  actual: number
  message: string
}

/** 检查是否撞线，返回第一个命中的维度。 */
export function checkBudget(
  budget: Budget,
  usage: BudgetUsage,
  now: number = Date.now(),
): BudgetViolation | undefined {
  const checks: Array<{
    dimension: BudgetDimension
    limit: number
    actual: number
    format: (n: number) => string
  }> = [
    {
      dimension: 'rounds',
      limit: budget.maxRounds,
      actual: usage.rounds,
      format: (n) => `${n} rounds`,
    },
    {
      dimension: 'toolCalls',
      limit: budget.maxToolCalls,
      actual: usage.toolCalls,
      format: (n) => `${n} tool calls`,
    },
    {
      dimension: 'costUsd',
      limit: budget.maxCostUsd,
      actual: usage.costUsd,
      format: (n) => `$${n.toFixed(4)}`,
    },
    {
      dimension: 'wallClockMs',
      limit: budget.maxWallClockMs,
      actual: now - usage.startedAt,
      format: (n) => `${Math.round(n / 1000)}s`,
    },
    {
      dimension: 'inputTokens',
      limit: budget.maxInputTokens,
      actual: usage.inputTokens,
      format: (n) => `${n} input tokens`,
    },
    // repairRounds 不在这里检查：Repair Loop 自己按 `maxRepairRounds` 停手，
    // 并给出哪条检查没过的诊断。这里提前截断会变成 error_max_turns，看起来像超时。
  ]

  for (const check of checks) {
    if (check.actual >= check.limit) {
      return {
        dimension: check.dimension,
        limit: check.limit,
        actual: check.actual,
        message: `Budget exceeded on ${check.dimension}: used ${check.format(check.actual)}, limit ${check.format(check.limit)}`,
      }
    }
  }
  return undefined
}

/** 撞线即抛。 */
export function assertWithinBudget(
  budget: Budget,
  usage: BudgetUsage,
  now: number = Date.now(),
): void {
  const violation = checkBudget(budget, usage, now)
  if (violation) {
    throw new AppError('BUDGET_EXCEEDED', violation.message, {
      details: { dimension: violation.dimension, limit: violation.limit, actual: violation.actual },
    })
  }
}

/** 剩余预算占比（0–1），供进度守卫与 UI 展示。 */
export function budgetPressure(
  budget: Budget,
  usage: BudgetUsage,
  now: number = Date.now(),
): number {
  const ratios = [
    usage.rounds / budget.maxRounds,
    usage.toolCalls / budget.maxToolCalls,
    budget.maxCostUsd > 0 ? usage.costUsd / budget.maxCostUsd : 0,
    (now - usage.startedAt) / budget.maxWallClockMs,
    budget.maxInputTokens > 0 ? usage.inputTokens / budget.maxInputTokens : 0,
  ]
  return Math.min(1, Math.max(...ratios))
}

/** 一层预算覆盖。配置层由 Zod `.optional()` 推断，键可能存在但值为 `undefined`，所以不用 `Partial<Budget>`。 */
export type BudgetLayer = { [K in keyof Budget]?: Budget[K] | undefined }

/**
 * 逐层合并预算：`base` 打底，后面的层依次覆盖，只覆盖给了值的键。
 * 不用 `{ ...base, ...layer }`：键存在但值为 `undefined` 时，展开会把默认值抹掉。
 */
export function mergeBudget(base: Budget, ...layers: readonly (BudgetLayer | undefined)[]): Budget {
  let merged = base
  for (const layer of layers) {
    if (!layer) continue
    merged = {
      maxRounds: layer.maxRounds ?? merged.maxRounds,
      maxToolCalls: layer.maxToolCalls ?? merged.maxToolCalls,
      maxCostUsd: layer.maxCostUsd ?? merged.maxCostUsd,
      maxWallClockMs: layer.maxWallClockMs ?? merged.maxWallClockMs,
      maxInputTokens: layer.maxInputTokens ?? merged.maxInputTokens,
      maxRepairRounds: layer.maxRepairRounds ?? merged.maxRepairRounds,
      maxNoProgressRounds: layer.maxNoProgressRounds ?? merged.maxNoProgressRounds,
    }
  }
  return merged
}
