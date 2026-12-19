/**
 * 两次运行的行为对比（observability-evaluation.md §1.6）。
 *
 * 纯函数：吃两份 `buildTaskTrace` 的投影与 `detectAnomalies` 结论，输出
 * 配置指纹、运行指标、工具调用序列与异常集合的差异。用来回答：
 * 「改 Prompt / 工具定义 / 模型配置之后，行为到底变了哪儿」。
 *
 * 只做结构化 diff，不判断哪边"更好"；是否退化由看的人（或基线门禁）判断。
 */

import type { Anomaly } from './anomalies'
import type { AgentRunStatus, TaskTrace, ToolStep } from './trace'

export interface TraceDiffInput {
  trace: TaskTrace
  anomalies: readonly Anomaly[]
}

export interface MetricDelta {
  before: number
  after: number
  delta: number
}

export interface ToolCountDelta {
  tool: string
  before: number
  after: number
  delta: number
}

export interface FingerprintDelta {
  before?: string
  after?: string
  changed: boolean
}

export interface TraceDiffSide {
  taskId: string
  title?: string
  /** 最后一段 run 的状态；没有 run 时为 `none`。 */
  status: AgentRunStatus | 'none'
  model: string | null
}

export interface ToolSequenceDiff {
  before: string[]
  after: string[]
  same: boolean
  /** 首个分歧位置：两侧在此时调用的工具（一侧可能已经结束）。 */
  firstDivergence?: { index: number; before?: string; after?: string }
  counts: ToolCountDelta[]
}

export interface AnomalySetDiff {
  /** 两侧出现过的异常 code（去重后排序）。 */
  before: string[]
  after: string[]
  added: string[]
  removed: string[]
}

export interface TraceDiff {
  before: TraceDiffSide
  after: TraceDiffSide
  config: {
    configFingerprint: FingerprintDelta
    promptVersion: FingerprintDelta
  }
  metrics: {
    runs: MetricDelta
    steps: MetricDelta
    modelCalls: MetricDelta
    toolCalls: MetricDelta
    toolFailures: MetricDelta
    inputTokens: MetricDelta
    outputTokens: MetricDelta
    approvalWaitMs: MetricDelta
    warnings: MetricDelta
    durationMs: MetricDelta
    anomalies: MetricDelta
  }
  tools: ToolSequenceDiff
  anomalies: AnomalySetDiff
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function delta(before: number, after: number): MetricDelta {
  return { before, after, delta: after - before }
}

function sideOf(trace: TaskTrace): TraceDiffSide {
  const last = trace.runs[trace.runs.length - 1]
  return {
    taskId: trace.taskId,
    ...(trace.title !== undefined ? { title: trace.title } : {}),
    status: last?.status ?? 'none',
    model: trace.model,
  }
}

function fingerprintDelta(before: string | undefined, after: string | undefined): FingerprintDelta {
  return {
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    changed: before !== after,
  }
}

function toolSequence(trace: TaskTrace): string[] {
  const sequence: string[] = []
  for (const run of trace.runs) {
    for (const step of run.steps) {
      if (step.type === 'tool') sequence.push(step.tool)
    }
  }
  return sequence
}

function toolCounts(trace: TaskTrace): Map<string, number> {
  const counts = new Map<string, number>()
  for (const run of trace.runs) {
    for (const step of run.steps) {
      if (step.type !== 'tool') continue
      counts.set(step.tool, (counts.get(step.tool) ?? 0) + 1)
    }
  }
  return counts
}

function anomalyCodes(anomalies: readonly Anomaly[]): string[] {
  return [...new Set(anomalies.map((anomaly) => anomaly.code))].sort(compareText)
}

/**
 * 对比两次运行（通常来自同一用例的新旧两版配置，或同一任务的两段 run）。
 *
 * 调用方传 `before` 为基线、`after` 为当前。
 */
export function diffTaskTraces(beforeInput: TraceDiffInput, afterInput: TraceDiffInput): TraceDiff {
  const before = beforeInput.trace
  const after = afterInput.trace

  const sequenceBefore = toolSequence(before)
  const sequenceAfter = toolSequence(after)
  let firstDivergence: ToolSequenceDiff['firstDivergence']
  const shared = Math.min(sequenceBefore.length, sequenceAfter.length)
  for (let index = 0; index < shared; index += 1) {
    if (sequenceBefore[index] !== sequenceAfter[index]) {
      const left = sequenceBefore[index]
      const right = sequenceAfter[index]
      firstDivergence = {
        index,
        ...(left !== undefined ? { before: left } : {}),
        ...(right !== undefined ? { after: right } : {}),
      }
      break
    }
  }
  if (firstDivergence === undefined && sequenceBefore.length !== sequenceAfter.length) {
    const left = sequenceBefore[shared]
    const right = sequenceAfter[shared]
    firstDivergence = {
      index: shared,
      ...(left !== undefined ? { before: left } : {}),
      ...(right !== undefined ? { after: right } : {}),
    }
  }
  const same = firstDivergence === undefined

  const countsBefore = toolCounts(before)
  const countsAfter = toolCounts(after)
  const tools = [...new Set([...countsBefore.keys(), ...countsAfter.keys()])].sort(compareText)
  const countDeltas: ToolCountDelta[] = tools.map((tool) => {
    const countBefore = countsBefore.get(tool) ?? 0
    const countAfter = countsAfter.get(tool) ?? 0
    return { tool, before: countBefore, after: countAfter, delta: countAfter - countBefore }
  })

  const codesBefore = anomalyCodes(beforeInput.anomalies)
  const codesAfter = anomalyCodes(afterInput.anomalies)
  const beforeSet = new Set(codesBefore)
  const afterSet = new Set(codesAfter)

  return {
    before: sideOf(before),
    after: sideOf(after),
    config: {
      configFingerprint: fingerprintDelta(before.configFingerprint, after.configFingerprint),
      promptVersion: fingerprintDelta(before.promptVersion, after.promptVersion),
    },
    metrics: {
      runs: delta(before.totals.runs, after.totals.runs),
      steps: delta(before.totals.steps, after.totals.steps),
      modelCalls: delta(before.totals.modelCalls, after.totals.modelCalls),
      toolCalls: delta(before.totals.toolCalls, after.totals.toolCalls),
      toolFailures: delta(before.totals.toolFailures, after.totals.toolFailures),
      inputTokens: delta(before.totals.inputTokens, after.totals.inputTokens),
      outputTokens: delta(before.totals.outputTokens, after.totals.outputTokens),
      approvalWaitMs: delta(before.totals.approvalWaitMs, after.totals.approvalWaitMs),
      warnings: delta(before.totals.warnings, after.totals.warnings),
      durationMs: delta(before.totals.durationMs, after.totals.durationMs),
      anomalies: delta(beforeInput.anomalies.length, afterInput.anomalies.length),
    },
    tools: {
      before: sequenceBefore,
      after: sequenceAfter,
      same,
      ...(firstDivergence !== undefined ? { firstDivergence } : {}),
      counts: countDeltas,
    },
    anomalies: {
      before: codesBefore,
      after: codesAfter,
      added: codesAfter.filter((code) => !beforeSet.has(code)),
      removed: codesBefore.filter((code) => !afterSet.has(code)),
    },
  }
}

/** 供调用方按需取工具步骤（CLI / 测试）。 */
export function toolStepsOf(trace: TaskTrace): ToolStep[] {
  const steps: ToolStep[] = []
  for (const run of trace.runs) {
    for (const step of run.steps) {
      if (step.type === 'tool') steps.push(step)
    }
  }
  return steps
}
