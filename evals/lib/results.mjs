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

export function baselineFilePath(repoRoot, suite) {
  return path.join(repoRoot, 'evals', 'baselines', `${suite}.json`)
}

export function historyDir(repoRoot, suite) {
  return path.join(repoRoot, 'artifacts', 'eval-history', suite)
}

/** 相对仓库的 posix 路径，跨平台输出稳定。 */
function repoRelative(repoRoot, target) {
  return path.relative(repoRoot, target).split(path.sep).join('/')
}

export async function readBaseline(repoRoot, suite, overridePath) {
  const target = overridePath ? path.resolve(overridePath) : baselineFilePath(repoRoot, suite)
  let raw
  try {
    raw = await fs.readFile(target, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' && !overridePath) return null
    const label = overridePath ?? repoRelative(repoRoot, target)
    throw new Error(`读不到基线 ${label}：${error.message}`, { cause: error })
  }
  const label = overridePath ?? repoRelative(repoRoot, target)
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`基线不是合法 JSON（${label}）：${error.message}`, { cause: error })
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    parsed.cases === null ||
    typeof parsed.cases !== 'object' ||
    Array.isArray(parsed.cases)
  ) {
    throw new Error(`基线格式不对（需要 { version: 1|2, suite, cases }）：${label}`)
  }
  if (parsed.suite !== suite) {
    throw new Error(`基线 suite 不匹配：期望 ${suite}，实际 ${String(parsed.suite)}（${label}）`)
  }
  const metrics =
    parsed.metrics !== null && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics)
      ? parsed.metrics
      : {}
  return { path: target, label, cases: parsed.cases, metrics }
}

/** 基线用例条目的两种形态：v1 布尔 / v2 `{ passed, behavior? }`。 */
function normalizeCaseEntry(entry) {
  if (typeof entry === 'boolean') return { passed: entry }
  if (
    entry &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    typeof entry.passed === 'boolean'
  ) {
    return entry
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
]

function behaviorChanges(beforeBehavior, afterBehavior) {
  if (!beforeBehavior || !afterBehavior) return []
  if (typeof beforeBehavior !== 'object' || typeof afterBehavior !== 'object') return []
  const changes = []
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

function formatBehaviorValue(value) {
  return typeof value === 'number' ? String(value) : JSON.stringify(value)
}

export function compareToBaseline(baseline, results, metrics, { fullSuite }) {
  if (!baseline) return null
  const regressions = []
  const fixed = []
  const added = []
  const behaviorDrift = []
  const seen = new Set()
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
  const metricsDelta = {}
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

export function formatComparison(comparison) {
  if (!comparison) {
    return '未找到基线（首次可加 --update-baseline 生成 evals/baselines/<suite>.json）'
  }
  const driftCount = comparison.behaviorDrift?.length ?? 0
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
  for (const drift of comparison.behaviorDrift ?? []) {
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
      const sign = item.delta > 0 ? '+' : ''
      return `${key} ${sign}${item.delta}（${item.before} → ${item.after}）`
    })
    lines.push(`  指标：${detail.join(' · ')}`)
  }
  return lines.join('\n')
}

export async function writeBaseline(repoRoot, suite, results, metrics) {
  const cases = {}
  for (const result of [...results].sort((a, b) => a.name.localeCompare(b.name))) {
    const entry = { passed: result.passed }
    if (result.behavior && typeof result.behavior === 'object') {
      const behavior = result.behavior
      entry.behavior = {
        steps: behavior.steps,
        modelCalls: behavior.modelCalls,
        toolCalls: behavior.toolCalls,
        toolFailures: behavior.toolFailures,
        inputTokens: behavior.inputTokens,
        outputTokens: behavior.outputTokens,
        anomalies: Array.isArray(behavior.anomalies) ? [...behavior.anomalies].sort() : [],
        configFingerprint: behavior.configFingerprint ?? null,
        promptVersion: behavior.promptVersion ?? null,
      }
    }
    cases[result.name] = entry
  }
  const doc = { version: 2, suite, cases }
  if (metrics && Object.keys(metrics).length > 0) doc.metrics = metrics
  const target = baselineFilePath(repoRoot, suite)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  return target
}

export async function archiveReport(repoRoot, suite, report) {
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
