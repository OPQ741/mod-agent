/**
 * 评测结果留档与基线对比。
 *
 * - 每次运行把完整报告写到 `artifacts/eval-history/<suite>/<timestamp>.json`
 *   并覆盖 `latest.json`，只保留最近 30 份（`artifacts/` 已 gitignore）；
 * - 基线在 `evals/baselines/<suite>.json`：每个用例上次是否通过 + 顶层指标，随仓库提交；
 * - 对比给出回归（基线通过 → 现在失败）、修复（基线失败 → 现在通过）、
 *   新增用例、基线里已不存在的用例（仅全量运行时判定）以及指标变化。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

const HISTORY_LIMIT = 30

/** 一个用例的行为摘要（写进结果与基线，也参与行为漂移对比）。 */
export interface BehaviorSummary {
  steps: number
  modelCalls: number
  toolCalls: number
  toolFailures: number
  inputTokens: number
  outputTokens: number
  anomalies: string[]
  configFingerprint: string | null
  promptVersion: string | null
}

/** 对比与留档只关心的最小结果形状；两个 runner 的结果对象都满足它。 */
export interface EvalResultSummary {
  name: string
  passed: boolean
  behavior?: BehaviorSummary
}

/** 基线里单条用例的条目（v2 形态；v1 是裸布尔）。 */
export interface BaselineCaseEntry {
  passed: boolean
  behavior?: Record<string, unknown>
}

/** 读回的基线文件。 */
export interface EvalBaseline {
  path: string
  label: string
  /** 原始条目：v1 布尔或 v2 对象，由 `normalizeCaseEntry` 收窄。 */
  cases: Record<string, unknown>
  /** 顶层指标：只做数字对比，非数字项忽略。 */
  metrics: Record<string, unknown>
}

/** 一条行为字段的前后变化。 */
export interface BehaviorChange {
  field: string
  before: unknown
  after: unknown
}

/** 单个用例的行为漂移。 */
export interface BehaviorDrift {
  name: string
  changes: BehaviorChange[]
}

/** 指标前后值。 */
export interface MetricDelta {
  before: number
  after: number
  delta: number
}

/** `compareToBaseline` 的返回值；无基线时为 `null`。 */
export interface BaselineComparison {
  baseline: string
  regressions: string[]
  fixed: string[]
  added: string[]
  removed: string[]
  behaviorDrift: BehaviorDrift[]
  metrics: Record<string, MetricDelta>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function baselineFilePath(repoRoot: string, suite: string): string {
  return path.join(repoRoot, 'evals', 'baselines', `${suite}.json`)
}

export function historyDir(repoRoot: string, suite: string): string {
  return path.join(repoRoot, 'artifacts', 'eval-history', suite)
}

/** 相对仓库的 posix 路径，跨平台输出稳定。 */
function repoRelative(repoRoot: string, target: string): string {
  return path.relative(repoRoot, target).split(path.sep).join('/')
}

export async function readBaseline(
  repoRoot: string,
  suite: string,
  overridePath: string | undefined,
): Promise<EvalBaseline | null> {
  const target = overridePath ? path.resolve(overridePath) : baselineFilePath(repoRoot, suite)
  let raw: string
  try {
    raw = await fs.readFile(target, 'utf8')
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT' && !overridePath) return null
    const label = overridePath ?? repoRelative(repoRoot, target)
    throw new Error(`读不到基线 ${label}：${errorText(error)}`, { cause: error })
  }
  const label = overridePath ?? repoRelative(repoRoot, target)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`基线不是合法 JSON（${label}）：${errorText(error)}`, { cause: error })
  }
  if (
    !isRecord(parsed) ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    !isRecord(parsed.cases)
  ) {
    throw new Error(`基线格式不对（需要 { version: 1|2, suite, cases }）：${label}`)
  }
  if (parsed.suite !== suite) {
    throw new Error(`基线 suite 不匹配：期望 ${suite}，实际 ${String(parsed.suite)}（${label}）`)
  }
  const metrics = isRecord(parsed.metrics) ? parsed.metrics : {}
  return { path: target, label, cases: parsed.cases, metrics }
}

/** 基线用例条目的两种形态：v1 布尔 / v2 `{ passed, behavior? }`。 */
function normalizeCaseEntry(entry: unknown): BaselineCaseEntry | null {
  if (typeof entry === 'boolean') return { passed: entry }
  if (isRecord(entry) && typeof entry.passed === 'boolean') {
    return {
      passed: entry.passed,
      ...(isRecord(entry.behavior) ? { behavior: entry.behavior } : {}),
    }
  }
  return null
}

/** 参与「行为漂移」对比的字段；指纹字段只存档，不算漂移（改 Prompt 必然变）。 */
const BEHAVIOR_DRIFT_FIELDS = [
  'steps',
  'modelCalls',
  'toolCalls',
  'toolFailures',
  'inputTokens',
  'outputTokens',
  'anomalies',
] as const

function behaviorChanges(beforeBehavior: unknown, afterBehavior: unknown): BehaviorChange[] {
  if (!isRecord(beforeBehavior) || !isRecord(afterBehavior)) return []
  const changes: BehaviorChange[] = []
  for (const field of BEHAVIOR_DRIFT_FIELDS) {
    const before = beforeBehavior[field]
    const after = afterBehavior[field]
    if (before === undefined || after === undefined) continue
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ field, before, after })
    }
  }
  return changes
}

function formatBehaviorValue(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value)
}

export function compareToBaseline(
  baseline: EvalBaseline | null,
  results: readonly EvalResultSummary[],
  metrics: Readonly<Record<string, number | null>> | undefined,
  { fullSuite }: { fullSuite: boolean },
): BaselineComparison | null {
  if (!baseline) return null
  const regressions: string[] = []
  const fixed: string[] = []
  const added: string[] = []
  const behaviorDrift: BehaviorDrift[] = []
  const seen = new Set<string>()
  for (const result of results) {
    seen.add(result.name)
    const before = normalizeCaseEntry(baseline.cases[result.name])
    if (before === null) {
      added.push(result.name)
      continue
    }
    if (before.passed && !result.passed) {
      regressions.push(result.name)
    } else if (!before.passed && result.passed) {
      fixed.push(result.name)
    }
    const changes = behaviorChanges(before.behavior, result.behavior)
    if (changes.length > 0) behaviorDrift.push({ name: result.name, changes })
  }
  const removed = fullSuite
    ? Object.keys(baseline.cases)
        .filter((name) => !seen.has(name))
        .sort()
    : []
  const metricsDelta: Record<string, MetricDelta> = {}
  // 筛选运行（子集）的顶层指标和全量基线不可比，只在全量运行时算指标变化。
  if (fullSuite) {
    for (const [key, before] of Object.entries(baseline.metrics)) {
      const after = metrics?.[key]
      if (typeof before === 'number' && typeof after === 'number') {
        metricsDelta[key] = { before, after, delta: Number((after - before).toFixed(6)) }
      }
    }
  }
  return {
    baseline: baseline.label,
    regressions: regressions.sort(),
    fixed: fixed.sort(),
    added: added.sort(),
    removed,
    behaviorDrift: behaviorDrift.sort((a, b) => a.name.localeCompare(b.name)),
    metrics: metricsDelta,
  }
}

export function formatComparison(comparison: BaselineComparison | null): string {
  if (!comparison) {
    return '未找到基线（首次可加 --update-baseline 生成 evals/baselines/<suite>.json）'
  }
  const driftCount = comparison.behaviorDrift.length
  const counts =
    `回归 ${comparison.regressions.length} · 修复 ${comparison.fixed.length}` +
    ` · 新增 ${comparison.added.length}` +
    `${comparison.removed.length > 0 ? ` · 基线已移除 ${comparison.removed.length}` : ''}` +
    `${driftCount > 0 ? ` · 行为漂移 ${driftCount}` : ''}`
  const lines = [`结果对比（基线 ${comparison.baseline}）：${counts}`]
  if (comparison.regressions.length > 0) {
    lines.push(`  回归：${comparison.regressions.join(', ')}`)
  }
  if (comparison.removed.length > 0) {
    lines.push(`  基线中已不存在：${comparison.removed.join(', ')}`)
  }
  for (const drift of comparison.behaviorDrift) {
    const detail = drift.changes
      .map(
        (change) =>
          `${change.field} ${formatBehaviorValue(change.before)} → ${formatBehaviorValue(change.after)}`,
      )
      .join(' · ')
    lines.push(`  行为漂移：${drift.name}（${detail}）`)
  }
  const metricKeys = Object.keys(comparison.metrics)
  if (metricKeys.length > 0) {
    const detail = metricKeys.map((key) => {
      const item = comparison.metrics[key]
      if (!item) return key
      const sign = item.delta > 0 ? '+' : ''
      return `${key} ${sign}${item.delta}（${item.before} → ${item.after}）`
    })
    lines.push(`  指标：${detail.join(' · ')}`)
  }
  return lines.join('\n')
}

export async function writeBaseline(
  repoRoot: string,
  suite: string,
  results: readonly EvalResultSummary[],
  metrics?: Readonly<Record<string, number | null>>,
): Promise<string> {
  const cases: Record<string, BaselineCaseEntry> = {}
  for (const result of [...results].sort((a, b) => a.name.localeCompare(b.name))) {
    const entry: BaselineCaseEntry = { passed: result.passed }
    const behavior = result.behavior
    if (behavior) {
      entry.behavior = {
        steps: behavior.steps,
        modelCalls: behavior.modelCalls,
        toolCalls: behavior.toolCalls,
        toolFailures: behavior.toolFailures,
        inputTokens: behavior.inputTokens,
        outputTokens: behavior.outputTokens,
        anomalies: [...behavior.anomalies].sort(),
        configFingerprint: behavior.configFingerprint,
        promptVersion: behavior.promptVersion,
      }
    }
    cases[result.name] = entry
  }
  const doc: {
    version: number
    suite: string
    cases: Record<string, BaselineCaseEntry>
    metrics?: Readonly<Record<string, number | null>>
  } = { version: 2, suite, cases }
  if (metrics && Object.keys(metrics).length > 0) doc.metrics = metrics
  const target = baselineFilePath(repoRoot, suite)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  return target
}

export async function archiveReport(
  repoRoot: string,
  suite: string,
  report: unknown,
): Promise<{ archivePath: string; latestPath: string }> {
  const dir = historyDir(repoRoot, suite)
  await fs.mkdir(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const archivePath = path.join(dir, `${stamp}.json`)
  const json = `${JSON.stringify(report, null, 2)}\n`
  await fs.writeFile(archivePath, json, 'utf8')
  const latestPath = path.join(dir, 'latest.json')
  await fs.writeFile(latestPath, json, 'utf8')

  const entries = (await fs.readdir(dir))
    .filter((name) => name !== 'latest.json' && name.endsWith('.json'))
    .sort()
  const overflow = entries.slice(0, Math.max(0, entries.length - HISTORY_LIMIT))
  for (const name of overflow) {
    await fs.rm(path.join(dir, name), { force: true })
  }
  return { archivePath, latestPath }
}
