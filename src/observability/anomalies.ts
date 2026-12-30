/**
 * 离线异常检测（observability-evaluation.md §1.5）。
 *
 * `detectAnomalies(trace)` 在 `buildTaskTrace` 的投影结果上跑一组确定性规则，
 * 把「这次运行为什么看起来不对」变成可枚举、可断言的结论。纯函数：不读库、
 * 不读时钟、不写 `task_events`——事件表是事实，异常是派生分析结果。
 *
 * 与在线 `ProgressGuard`（`src/runtime/progress.ts`）的分工：
 * - `ProgressGuard` 在过程内拦停，内存态、任务结束即丢；
 * - 本模块事后可查，带 `runId` / `stepIndex` / `evidence`，可进 CLI 与评测基线。
 * 两者阈值口径对齐（重复调用 3 次、同错误 3 次等），但本模块不改 `ProgressGuard` 的行为。
 *
 * 证据只包含工具名、短指纹、次数、token 等元数据，不含工具参数原文。
 */

import type { AgentRunStatus, AgentStep, AgentTrace, TaskTrace, ToolStep } from './trace'

export type AnomalyCode =
  'repeat_call' | 'search_storm' | 'context_bloat' | 'no_progress' | 'error_loop' | 'budget_burn'

export interface AnomalyThresholds {
  /** 同一工具 + 相同入参指纹连续出现的次数。 */
  repeatCall: number
  /** 同一搜索类工具在单段 run 内的调用次数。 */
  searchStorm: number
  /** `inputTokens` 在无进展期间连续上涨的次数。 */
  contextBloatRises: number
  /** 连续多少步没有文件变更或通过的验证。 */
  noProgressSteps: number
  /** 同一 `errorCode` 在单段 run 内出现的次数。 */
  errorLoop: number
  /** 单段 run 的 token 总量（输入 + 输出）预警阈值。 */
  budgetBurnTokens: number
}

export const DEFAULT_ANOMALY_THRESHOLDS: AnomalyThresholds = {
  repeatCall: 3,
  searchStorm: 6,
  contextBloatRises: 4,
  noProgressSteps: 6,
  errorLoop: 3,
  budgetBurnTokens: 200_000,
}

/**
 * 遍历阈值字段用的键表：`satisfies` 要求键与 `AnomalyThresholds` 一一对应，
 * 新增字段漏写会在编译期报错，也省掉了对 `Object.keys` 结果做类型断言的写法。
 */
const THRESHOLD_KEYS = {
  repeatCall: 'repeatCall',
  searchStorm: 'searchStorm',
  contextBloatRises: 'contextBloatRises',
  noProgressSteps: 'noProgressSteps',
  errorLoop: 'errorLoop',
  budgetBurnTokens: 'budgetBurnTokens',
} as const satisfies { [K in keyof AnomalyThresholds]: K }

interface AnomalyBase {
  /** 触发时所在 run。 */
  runId: string
  attempt: number
  /** `run.steps` 内的步骤下标（`step.index`）；整段 run 级结论指向最后一个非 result 步。 */
  stepIndex: number
  /** 一句人话说明，可直接展示。 */
  message: string
}

export interface RepeatCallAnomaly extends AnomalyBase {
  code: 'repeat_call'
  evidence: { tool: string; argsHash: string; count: number; threshold: number }
}

export interface SearchStormAnomaly extends AnomalyBase {
  code: 'search_storm'
  evidence: { tool: string; calls: number; threshold: number }
}

export interface ContextBloatAnomaly extends AnomalyBase {
  code: 'context_bloat'
  evidence: { fromTokens: number; toTokens: number; rises: number; threshold: number }
}

export interface NoProgressAnomaly extends AnomalyBase {
  code: 'no_progress'
  evidence: { streak: number; threshold: number }
}

export interface ErrorLoopAnomaly extends AnomalyBase {
  code: 'error_loop'
  evidence: { errorCode: string; tool: string; count: number; threshold: number }
}

export interface BudgetBurnAnomaly extends AnomalyBase {
  code: 'budget_burn'
  evidence: { totalTokens: number; modelCalls: number; threshold: number }
}

export type Anomaly =
  | RepeatCallAnomaly
  | SearchStormAnomaly
  | ContextBloatAnomaly
  | NoProgressAnomaly
  | ErrorLoopAnomaly
  | BudgetBurnAnomaly

const ANOMALY_CODE_ORDER: Record<AnomalyCode, number> = {
  repeat_call: 0,
  search_storm: 1,
  error_loop: 2,
  context_bloat: 3,
  no_progress: 4,
  budget_burn: 5,
}

/** 搜索 / 浏览类工具名：出现风暴时通常意味着 Agent 在原地打转。 */
const SEARCH_TOOL_PATTERN = /(search|grep|find|glob|symbols|list)/i

export function isSearchTool(toolName: string): boolean {
  return SEARCH_TOOL_PATTERN.test(toolName)
}

function resolveThresholds(overrides?: Partial<AnomalyThresholds>): AnomalyThresholds {
  const resolved: AnomalyThresholds = { ...DEFAULT_ANOMALY_THRESHOLDS }
  for (const key of Object.values(THRESHOLD_KEYS)) {
    const value = overrides?.[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      resolved[key] = Math.floor(value)
    }
  }
  return resolved
}

function base(run: AgentTrace, stepIndex: number, message: string): AnomalyBase {
  return { runId: run.runId, attempt: run.attempt, stepIndex, message }
}

/** 一步是否算「有效进展」：产生了文件变更，或验证通过。 */
function isProgressStep(step: AgentStep): boolean {
  if (step.type === 'tool') return (step.changedFiles?.length ?? 0) > 0
  if (step.type === 'validation') return step.status === 'passed'
  return false
}

function lastContentIndex(run: AgentTrace): number {
  for (let index = run.steps.length - 1; index >= 0; index -= 1) {
    const step = run.steps[index]
    if (step !== undefined && step.type !== 'result') return step.index
  }
  return run.steps[0]?.index ?? 0
}

function detectRunAnomalies(run: AgentTrace, thresholds: AnomalyThresholds): Anomaly[] {
  const found: Anomaly[] = []
  const toolSteps: ToolStep[] = []
  for (const step of run.steps) {
    if (step.type === 'tool') toolSteps.push(step)
  }

  /* ① repeat_call：同一工具 + 相同入参指纹在连续的工具调用里重复出现。
     只看工具步序列——两段工具调用之间天然隔着模型步，不能按全部步骤判连续。 */
  let prevTool: string | undefined
  let prevHash: string | undefined
  let streak = 0
  for (const step of toolSteps) {
    if (step.argsHash === undefined) {
      prevTool = undefined
      prevHash = undefined
      streak = 0
      continue
    }
    if (step.tool === prevTool && step.argsHash === prevHash) {
      streak += 1
    } else {
      streak = 1
      prevTool = step.tool
      prevHash = step.argsHash
    }
    if (streak === thresholds.repeatCall) {
      found.push({
        code: 'repeat_call',
        ...base(
          run,
          step.index,
          `连续 ${streak} 次以相同参数调用 ${step.tool}（argsHash ${step.argsHash}）`,
        ),
        evidence: {
          tool: step.tool,
          argsHash: step.argsHash,
          count: streak,
          threshold: thresholds.repeatCall,
        },
      })
    }
  }

  /* ② search_storm：同一搜索类工具在单段 run 内调用次数超阈值（每工具每 run 报一次）。 */
  const toolCalls = new Map<string, number>()
  for (const step of run.steps) {
    if (step.type !== 'tool' || !isSearchTool(step.tool)) continue
    const calls = (toolCalls.get(step.tool) ?? 0) + 1
    toolCalls.set(step.tool, calls)
    if (calls === thresholds.searchStorm) {
      found.push({
        code: 'search_storm',
        ...base(
          run,
          step.index,
          `搜索类工具 ${step.tool} 在本次运行中被调用 ${calls} 次（阈值 ${thresholds.searchStorm}）`,
        ),
        evidence: { tool: step.tool, calls, threshold: thresholds.searchStorm },
      })
    }
  }

  /* ③ error_loop：相同 errorCode 反复出现（每错误码每 run 报一次）。 */
  const errorCounts = new Map<string, number>()
  for (const step of toolSteps) {
    if (step.errorCode === undefined) continue
    const count = (errorCounts.get(step.errorCode) ?? 0) + 1
    errorCounts.set(step.errorCode, count)
    if (count === thresholds.errorLoop) {
      found.push({
        code: 'error_loop',
        ...base(
          run,
          step.index,
          `工具错误 ${step.errorCode} 在本次运行中重复出现 ${count} 次（阈值 ${thresholds.errorLoop}）`,
        ),
        evidence: {
          errorCode: step.errorCode,
          tool: step.tool,
          count,
          threshold: thresholds.errorLoop,
        },
      })
    }
  }

  /* ④ context_bloat：inputTokens 连续上涨，期间没有文件变更或验证通过。 */
  let lastTokens: number | undefined
  let startTokens: number | undefined
  let rises = 0
  let bloatReported = false
  for (const step of run.steps) {
    if (step.type === 'result' || step.type === 'approval') continue
    if (isProgressStep(step)) {
      lastTokens = undefined
      startTokens = undefined
      rises = 0
      continue
    }
    if (step.type !== 'model' || step.inputTokens === undefined) continue
    if (lastTokens === undefined || startTokens === undefined) {
      lastTokens = step.inputTokens
      startTokens = step.inputTokens
      rises = 0
      continue
    }
    if (step.inputTokens > lastTokens) {
      rises += 1
      lastTokens = step.inputTokens
      if (!bloatReported && rises >= thresholds.contextBloatRises) {
        bloatReported = true
        found.push({
          code: 'context_bloat',
          ...base(
            run,
            step.index,
            `上下文连续 ${rises} 轮上涨（${startTokens} → ${step.inputTokens} tokens），期间无文件变更或验证通过`,
          ),
          evidence: {
            fromTokens: startTokens,
            toTokens: step.inputTokens,
            rises,
            threshold: thresholds.contextBloatRises,
          },
        })
      }
    } else {
      lastTokens = step.inputTokens
      startTokens = step.inputTokens
      rises = 0
    }
  }

  /* ⑤ no_progress：连续多步无文件变更、无验证通过（审批等待不计入）。 */
  let idleStreak = 0
  let idleReported = false
  for (const step of run.steps) {
    if (step.type === 'result' || step.type === 'approval') continue
    if (isProgressStep(step)) {
      idleStreak = 0
      continue
    }
    idleStreak += 1
    if (!idleReported && idleStreak >= thresholds.noProgressSteps) {
      idleReported = true
      found.push({
        code: 'no_progress',
        ...base(
          run,
          step.index,
          `连续 ${idleStreak} 步没有产生文件变更或通过的验证（阈值 ${thresholds.noProgressSteps}）`,
        ),
        evidence: { streak: idleStreak, threshold: thresholds.noProgressSteps },
      })
    }
  }

  /* ⑥ budget_burn：单段 run 的 token 总量超过预警阈值。 */
  const totalTokens = run.summary.inputTokens + run.summary.outputTokens
  if (totalTokens >= thresholds.budgetBurnTokens) {
    const index = lastContentIndex(run)
    found.push({
      code: 'budget_burn',
      ...base(
        run,
        index,
        `本段运行共消耗 ${totalTokens} tokens（预警阈值 ${thresholds.budgetBurnTokens}，${run.summary.modelCalls} 次模型调用）`,
      ),
      evidence: {
        totalTokens,
        modelCalls: run.summary.modelCalls,
        threshold: thresholds.budgetBurnTokens,
      },
    })
  }

  return found
}

/**
 * 在一份 Trace 上运行全部异常检测规则。
 *
 * 返回按 `attempt → stepIndex → 规则顺序` 排序的异常列表；阈值可通过 `overrides` 覆盖。
 */
export function detectAnomalies(
  trace: TaskTrace,
  overrides?: Partial<AnomalyThresholds>,
): Anomaly[] {
  const thresholds = resolveThresholds(overrides)
  const all: Anomaly[] = []
  for (const run of trace.runs) {
    all.push(...detectRunAnomalies(run, thresholds))
  }
  all.sort(
    (left, right) =>
      left.attempt - right.attempt ||
      left.stepIndex - right.stepIndex ||
      ANOMALY_CODE_ORDER[left.code] - ANOMALY_CODE_ORDER[right.code],
  )
  return all
}

/** 异常涉及的最后一段 run 状态（CLI 摘要用）。 */
export function lastRunStatus(trace: TaskTrace): AgentRunStatus | 'none' {
  return trace.runs[trace.runs.length - 1]?.status ?? 'none'
}
