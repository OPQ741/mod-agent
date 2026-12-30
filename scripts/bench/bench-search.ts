#!/usr/bin/env node
/**
 * Lexical search baseline (roadmap P1 gate, T3.0).
 *
 * Answers one question before building any index: on this repo, how good is
 * plain ripgrep at (a) finding the file a developer wants and (b) putting it
 * first? Ranking is "lines matched per file" — the crudest lexical score, and
 * deliberately close to what a naive full-text index does.
 *
 * Variant C: rank alphabetically — what `repo.search_text` shipped before this
 *            change (`searchWithRipgrep` sorted by path, not by relevance).
 * Variant A: rank by match count — the shipping behaviour after the fix below.
 * Variant B: rank by match count × path class weight (src > tests > docs),
 *            i.e. what a scope-narrowed index would buy.
 * Variant D: strict path tiers (src > tests > docs, then count) — what
 *            settings.search.priorityDirs does once a repo declares them.
 *
 * Usage:
 *   pnpm run bench:search
 *   node scripts/bench/bench-search.ts --check   # exit 1 when the gate is missed
 *
 * Writes evals/index-baseline-result.json; prints a JSON summary on stdout and
 * a human table on stderr.
 */
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const datasetPath = path.join(repoRoot, 'evals', 'index-baseline.json')
const resultPath = path.join(repoRoot, 'evals', 'index-baseline-result.json')
const SCOPE = ['src', 'docs', 'tests']
const CLASS_WEIGHT: Record<string, number> = { src: 3, tests: 2, docs: 1 }
/** 严格分档（= settings.search.priorityDirs 声明这三个目录时的行为）。 */
const PATH_TIERS = ['src', 'tests', 'docs']
const ITERATIONS = 5
const check = process.argv.includes('--check')

/** evals/index-baseline.json 里本脚本会读到的字段。 */
interface DatasetQuery {
  id: string
  category: string
  terms: string[]
  expected: string
}

interface DatasetControl {
  id: string
  terms: string[]
}

interface SearchDataset {
  queries: DatasetQuery[]
  controls: DatasetControl[]
  gate?: { recallAt5: number; precisionAt3: number }
}

interface RankedFile {
  file: string
  total: number
}

interface SearchBaselineRow {
  id: string
  category: string
  terms: string[]
  expected: string
  candidates: number
  rankA: number
  rankB: number
  rankC: number
  rankD: number
  medianMs: number
  top3A: string[]
  top3B: string[]
}

interface VariantSummary {
  recallAt3: number
  recallAt5: number
  recallAt10: number
  mrr: number
}

function fail(message: string): never {
  console.error(`bench:search: ${message}`)
  process.exit(1)
}

function classOf(file: string): string {
  const segment = file.split('/')[0] ?? ''
  return Object.hasOwn(CLASS_WEIGHT, segment) ? segment : 'other'
}

function weightOf(file: string): number {
  return CLASS_WEIGHT[classOf(file)] ?? 1
}

/** 0 = 最优先目录；不在列表里的目录统一排到最后。 */
function tierOf(file: string): number {
  const index = PATH_TIERS.findIndex((dir) => file === dir || file.startsWith(`${dir}/`))
  return index < 0 ? PATH_TIERS.length : index
}

/** rg -c 的 "path:count" 输出 → Map<path, count>，路径统一为仓库内相对 POSIX 形式。 */
function rgCounts(term: string, dirs: readonly string[]): Map<string, number> {
  const result = spawnSync('rg', ['-c', '-i', '--no-messages', '-e', term, ...dirs], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  const counts = new Map<string, number>()
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    if (!line) continue
    const separator = line.lastIndexOf(':')
    if (separator <= 0) continue
    const file = line.slice(0, separator).replace(/\\/g, '/')
    counts.set(file, Number(line.slice(separator + 1)) || 1)
  }
  return counts
}

function intersect(termCounts: ReadonlyArray<Map<string, number>>): RankedFile[] {
  const first = termCounts[0] ?? new Map<string, number>()
  const files = [...first.keys()].filter((file) => termCounts.every((counts) => counts.has(file)))
  return files.map((file) => ({
    file,
    total: termCounts.reduce((sum, counts) => sum + (counts.get(file) ?? 0), 0),
  }))
}

function rankOf(entries: readonly RankedFile[], expected: string): number {
  const index = entries.findIndex((entry) => entry.file === expected)
  return index < 0 ? 0 : index + 1
}

function rankBy(
  entries: readonly RankedFile[],
  score: (entry: RankedFile) => number,
): RankedFile[] {
  return [...entries].sort(
    (left, right) => score(right) - score(left) || left.file.localeCompare(right.file),
  )
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return (
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))] ?? 0
  )
}

function summarize(ranks: readonly number[]): VariantSummary {
  const scored = ranks.filter((rank) => rank > 0)
  return {
    recallAt3: ranks.filter((rank) => rank > 0 && rank <= 3).length / ranks.length,
    recallAt5: ranks.filter((rank) => rank > 0 && rank <= 5).length / ranks.length,
    recallAt10: ranks.filter((rank) => rank > 0 && rank <= 10).length / ranks.length,
    mrr: scored.reduce((sum, rank) => sum + 1 / rank, 0) / ranks.length,
  }
}

function msr(startedAt: number): number {
  return Number((performance.now() - startedAt).toFixed(1))
}

async function main(): Promise<void> {
  const dataset = JSON.parse(await fs.readFile(datasetPath, 'utf8')) as SearchDataset

  const version = spawnSync('rg', ['--version'], { encoding: 'utf8' })
  if (version.status !== 0)
    fail(`ripgrep unavailable (${version.error?.message ?? 'exit ' + String(version.status)})`)
  const rgVersion = (version.stdout ?? '').split(/\r?\n/)[0]?.replace('ripgrep ', '').trim() ?? ''

  const rows: SearchBaselineRow[] = []
  const durations: number[] = []

  for (const query of dataset.queries) {
    let entries: RankedFile[] = []
    const samples: number[] = []
    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const startedAt = performance.now()
      entries = intersect(query.terms.map((term) => rgCounts(term, SCOPE)))
      samples.push(msr(startedAt))
    }
    const median = percentile(samples, 0.5)

    const byCount = rankBy(entries, (entry) => entry.total)
    const byWeight = rankBy(entries, (entry) => entry.total * weightOf(entry.file))
    const byAlpha = [...entries].sort((left, right) => left.file.localeCompare(right.file))
    const byTier = [...entries].sort(
      (left, right) =>
        tierOf(left.file) - tierOf(right.file) ||
        right.total - left.total ||
        left.file.localeCompare(right.file),
    )

    rows.push({
      id: query.id,
      category: query.category,
      terms: query.terms,
      expected: query.expected,
      candidates: entries.length,
      rankA: rankOf(byCount, query.expected),
      rankB: rankOf(byWeight, query.expected),
      rankC: rankOf(byAlpha, query.expected),
      rankD: rankOf(byTier, query.expected),
      medianMs: median,
      top3A: byCount.slice(0, 3).map((entry) => entry.file),
      top3B: byWeight.slice(0, 3).map((entry) => entry.file),
    })
    durations.push(median)
  }

  const control: Array<{
    id: string
    terms: string[]
    expected: string
    hits: number
    passed: boolean
    found: string[]
  }> = []
  for (const probe of dataset.controls) {
    const hits = intersect(probe.terms.map((term) => rgCounts(term, ['src'])))
    control.push({
      id: probe.id,
      terms: probe.terms,
      expected: 'no hits under src/',
      hits: hits.length,
      passed: hits.length === 0,
      found: hits.slice(0, 3).map((entry) => entry.file),
    })
  }

  const variantA = summarize(rows.map((row) => row.rankA))
  const variantB = summarize(rows.map((row) => row.rankB))
  const variantC = summarize(rows.map((row) => row.rankC))
  const variantD = summarize(rows.map((row) => row.rankD))
  const latency = { medianMs: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95) }
  const thresholds = dataset.gate ?? { recallAt5: 0.85, precisionAt3: 0.75 }

  const verdict =
    variantA.recallAt5 < thresholds.recallAt5
      ? 'RECALL_GAP'
      : variantA.recallAt3 < thresholds.precisionAt3
        ? 'RANKING_GAP'
        : 'TOOLING_SUFFICIENT'

  const report = {
    generatedAt: new Date().toISOString(),
    rgVersion,
    iterations: ITERATIONS,
    queries: rows.length,
    variantA,
    variantB,
    variantC,
    variantD,
    latency,
    thresholds,
    verdict,
    control,
    details: rows,
  }

  await fs.writeFile(resultPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

  for (const row of rows) {
    const label = `[${row.category}] ${row.id} ${row.terms.join('+')} → ${row.expected}`
    console.error(
      `${label}  A#${row.rankA || 'miss'}  B#${row.rankB || 'miss'}  C#${row.rankC || 'miss'}  D#${row.rankD || 'miss'}  候选${String(row.candidates).padStart(3)}  ${row.medianMs}ms`,
    )
  }
  for (const probe of control) {
    console.error(
      `[control] ${probe.id} ${probe.terms.join('+')} → 命中${probe.hits} ${probe.passed ? 'ok' : 'FAILED'}`,
    )
  }
  console.error(
    `A 召回@3/5/10 = ${(variantA.recallAt3 * 100).toFixed(0)}%/${(variantA.recallAt5 * 100).toFixed(0)}%/${(variantA.recallAt10 * 100).toFixed(0)}%  MRR=${variantA.mrr.toFixed(2)}`,
  )
  console.error(
    `B 召回@3/5/10 = ${(variantB.recallAt3 * 100).toFixed(0)}%/${(variantB.recallAt5 * 100).toFixed(0)}%/${(variantB.recallAt10 * 100).toFixed(0)}%  MRR=${variantB.mrr.toFixed(2)}`,
  )
  console.error(
    `C 召回@3/5/10 = ${(variantC.recallAt3 * 100).toFixed(0)}%/${(variantC.recallAt5 * 100).toFixed(0)}%/${(variantC.recallAt10 * 100).toFixed(0)}%  MRR=${variantC.mrr.toFixed(2)}（C=字母序，即改动前出厂行为）`,
  )
  console.error(
    `D 召回@3/5/10 = ${(variantD.recallAt3 * 100).toFixed(0)}%/${(variantD.recallAt5 * 100).toFixed(0)}%/${(variantD.recallAt10 * 100).toFixed(0)}%  MRR=${variantD.mrr.toFixed(2)}（D=严格分档，= priorityDirs 声明 ${PATH_TIERS.join('>')}）`,
  )
  console.error(
    `延迟 中位 ${latency.medianMs}ms / p95 ${latency.p95Ms}ms（每查询 ${ITERATIONS} 次取样）`,
  )

  console.log(
    JSON.stringify(
      {
        verdict,
        recallAt5: variantA.recallAt5,
        precisionAt3: variantA.recallAt3,
        mrr: variantA.mrr,
        variantB: {
          recallAt3: variantB.recallAt3,
          recallAt5: variantB.recallAt5,
          mrr: variantB.mrr,
        },
        variantC: {
          recallAt3: variantC.recallAt3,
          recallAt5: variantC.recallAt5,
          mrr: variantC.mrr,
        },
        variantD: {
          recallAt3: variantD.recallAt3,
          recallAt5: variantD.recallAt5,
          mrr: variantD.mrr,
        },
        latency,
        controlPassed: control.every((probe) => probe.passed),
        report: path.relative(repoRoot, resultPath),
      },
      null,
      2,
    ),
  )

  if (check && (verdict === 'RECALL_GAP' || !control.every((probe) => probe.passed))) {
    process.exit(1)
  }
}

await main()
