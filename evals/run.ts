#!/usr/bin/env node
/**
 * 离线评测 runner（P2 能力完整性）。
 *
 * 目标不是"再跑一遍单元测试"，而是把**用户可观察的端到端结果**固定下来：
 * 一次真实 CLI 调用 → 工作区文件 / 退出码 / 提交历史 / 审批门禁。
 *
 * 约束：
 * - 不联网：模型走 `--script` 回放，凭证为空；
 * - 不碰真实 HOME：每个用例独立 `homeDir`（状态库也落在临时目录）；
 * - 不依赖 Vitest：`pnpm run eval` = 构建产物 + 本脚本，失败以退出码 1 收口。
 *
 * 用例放在 `evals/cases/<name>.json`（注册表，见 evals/lib/cases.ts），可按
 * category / tag / 关键字筛选；报告留档到 artifacts/eval-history/e2e/，并与
 * `evals/baselines/e2e.json` 对比回归（见 evals/lib/results.ts）。
 *
 * 用法：
 *   pnpm run eval
 *   node evals/run.ts --list
 *   node evals/run.ts --category=git,edit --tag=negative
 *   node evals/run.ts --filter=json
 *   node evals/run.ts --update-baseline
 *
 * stdout 是机器可读 JSON 摘要；人读摘要、失败原因与基线对比走 stderr。
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { createMemoryIo, runCli } from '../src/index.ts'
import { parseArgs } from './lib/args.ts'
import {
  describeSelection,
  filterCases,
  hasFilter,
  loadCases,
  type CaseFilter,
  type EvalCase,
} from './lib/cases.ts'
import {
  archiveReport,
  compareToBaseline,
  formatComparison,
  readBaseline,
  writeBaseline,
  type BehaviorSummary,
} from './lib/results.ts'

const execFileAsync = promisify(execFile)
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 打包后是单文件产物：`dist/index.js` 同时导出 runCli 与 createMemoryIo。
const distEntry = path.join(repoRoot, 'dist', 'index.js')
const SUITE = 'e2e'

/** 从 dist 动态加载出来的 CLI 入口（类型引用源码导出）。 */
interface EvalDeps {
  runCli: typeof runCli
  createMemoryIo: typeof createMemoryIo
}

/** `--output-format json` 的 stdout 结果里本脚本会读到的字段。 */
interface JsonResultDoc {
  type?: unknown
  result?: unknown
  task_id?: unknown
  total_cost_usd?: number
  num_turns?: number
  permission_denials?: Array<{ toolName?: string }>
  validation?: { status?: string; checks?: unknown }
  usage?: { repairRounds?: number }
}

/** `mod trace <taskId> --json` 输出里本脚本会读到的字段。 */
interface TraceDoc {
  trace?: {
    totals?: Record<string, unknown>
    configFingerprint?: unknown
    promptVersion?: unknown
  }
  anomalies?: unknown
}

interface EvalCaseResult {
  name: string
  passed: boolean
  exit: number
  durationMs: number
  turns?: number
  costUsd?: number
  validationStatus?: string
  repairRounds?: number
  behavior?: BehaviorSummary
  stderrTail?: string
  failures: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error)
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2), {
    booleans: ['list', 'update-baseline'],
    lists: ['category', 'tag'],
    values: ['filter', 'baseline'],
  })
  const allCases = await loadCases(repoRoot)
  const selection: CaseFilter = {
    categories: options.category,
    tags: options.tag,
    ...(options.filter !== undefined ? { text: options.filter } : {}),
  }
  const cases = filterCases(allCases, selection)

  if (options.list) {
    const listing = cases.map(({ name, category, tags }) => ({ name, category, tags }))
    process.stdout.write(`${JSON.stringify({ total: listing.length, cases: listing }, null, 2)}\n`)
    return
  }
  if (cases.length === 0) throw new Error(`没有匹配的用例：${describeSelection(selection)}`)
  const filtered = hasFilter(selection)
  if (options.updateBaseline && filtered) {
    throw new Error('--update-baseline 需要跑完整用例集，不能与 --category / --tag / --filter 同用')
  }
  if (options.updateBaseline && options.baseline) {
    throw new Error('--baseline 与 --update-baseline 不能同时使用')
  }

  try {
    await fs.access(distEntry)
  } catch {
    throw new Error('找不到 dist/index.js：请先运行 pnpm run build（pnpm run eval 已包含）')
  }

  const { runCli: runCliDist, createMemoryIo: createMemoryIoDist } = (await import(
    pathToFileURL(distEntry).href
  )) as EvalDeps
  const startedAt = Date.now()
  const results: EvalCaseResult[] = []
  for (const testCase of cases) {
    results.push(
      await runCase(testCase, { runCli: runCliDist, createMemoryIo: createMemoryIoDist }),
    )
  }
  const passed = results.filter((result) => result.passed).length
  const totalCost = results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0)
  const validated = results.filter((result) => result.validationStatus !== undefined)
  const firstPass = validated.filter(
    (result) => result.validationStatus === 'passed' && result.repairRounds === 0,
  )
  const sumBehavior = (pick: (behavior: BehaviorSummary) => number): number =>
    results.reduce(
      (sum, result) => sum + (result.behavior !== undefined ? pick(result.behavior) : 0),
      0,
    )
  const metrics: Record<string, number | null> = {
    taskSuccessRate: results.length > 0 ? passed / results.length : 0,
    firstPassValidationRate: validated.length > 0 ? firstPass.length / validated.length : null,
    costPerSuccessfulTask: passed > 0 ? totalCost / passed : null,
    totalCostUsd: Number(totalCost.toFixed(6)),
    traceSteps: sumBehavior((behavior) => behavior.steps),
    traceToolCalls: sumBehavior((behavior) => behavior.toolCalls),
    traceInputTokens: sumBehavior((behavior) => behavior.inputTokens),
    anomalyCount: sumBehavior((behavior) => behavior.anomalies.length),
  }

  const baseline = await readBaseline(repoRoot, SUITE, options.baseline)
  const comparison = compareToBaseline(baseline, results, metrics, { fullSuite: !filtered })
  const report = {
    version: 2,
    suite: SUITE,
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Date.now() - startedAt,
    selection: {
      filter: describeSelection(selection),
      matched: cases.length,
      total: allCases.length,
    },
    metrics,
    comparison,
    cases: results,
  }
  let baselineNote: string | undefined
  if (options.updateBaseline) {
    const target = await writeBaseline(repoRoot, SUITE, results, metrics)
    baselineNote = `已更新基线：${path.relative(repoRoot, target).split(path.sep).join('/')}`
  }
  const archived = await archiveReport(repoRoot, SUITE, report)

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  process.stderr.write(
    `\n评测：${passed}/${results.length} 通过` +
      `${filtered ? `（筛选 ${describeSelection(selection)}，全量 ${allCases.length}）` : ''}` +
      `，用时 ${(report.durationMs / 1000).toFixed(1)}s\n`,
  )
  for (const result of results) {
    const regression = comparison?.regressions.includes(result.name) ? ' [回归]' : ''
    process.stderr.write(
      `${result.passed ? '✓' : '✗'} ${result.name} (${result.durationMs}ms)${regression}` +
        `${result.failures.length > 0 ? `\n  - ${result.failures.join('\n  - ')}` : ''}\n`,
    )
  }
  process.stderr.write(
    `${formatComparison(comparison)}\n` +
      `${baselineNote ? `${baselineNote}\n` : ''}` +
      `详细报告：${path.relative(repoRoot, archived.archivePath).split(path.sep).join('/')}\n`,
  )
  if (passed !== results.length) process.exitCode = 1
}

async function runCase(testCase: EvalCase, deps: EvalDeps): Promise<EvalCaseResult> {
  const startedAt = Date.now()
  const failures: string[] = []
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mod-eval-'))
  const workspace = path.join(tempRoot, 'workspace')
  const homeDir = path.join(tempRoot, 'home')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(homeDir, { recursive: true })

  try {
    for (const [rel, content] of Object.entries(testCase.files ?? {})) {
      const target = safePath(workspace, rel)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, String(content), 'utf8')
    }
    if (testCase.git) await initGitRepo(workspace)
    for (const rel of testCase.stage ?? []) {
      await git(workspace, ['add', '--', rel])
    }

    const scriptPath = path.join(tempRoot, 'script.json')
    const steps = replaceTemplate(testCase.steps, { root: workspace })
    await fs.writeFile(scriptPath, JSON.stringify(steps), 'utf8')

    const io = deps.createMemoryIo()
    // Eval workspaces are freshly generated fixtures controlled by this test runner.
    // Explicitly trust them so repository-owned settings remain part of each scenario.
    let exit = 1
    let thrown: unknown
    try {
      exit = await deps.runCli(
        [
          '--trust-workspace',
          '-p',
          testCase.prompt,
          ...(testCase.bare === false ? [] : ['--bare']),
          '--script',
          scriptPath,
          '--output-format',
          'json',
          '--mode',
          testCase.mode ?? 'edit',
          '--permission-mode',
          testCase.permissionMode ?? 'default',
        ],
        { cwd: workspace, homeDir, env: {}, io },
      )
    } catch (err) {
      thrown = err
      failures.push(`CLI 抛错：${err instanceof Error ? err.message : String(err)}`)
    }

    const expect = testCase.expect ?? {}
    if (expect.exit !== undefined && exit !== expect.exit) {
      failures.push(`退出码：期望 ${expect.exit}，实际 ${exit}`)
    }
    if (thrown) {
      // 抛错已经记过，后续断言继续执行以便一次看全问题
    }

    let parsed: JsonResultDoc | undefined
    try {
      parsed = JSON.parse(io.stdoutText()) as JsonResultDoc
    } catch {
      failures.push(`stdout 不是单个 JSON 对象：${JSON.stringify(io.stdoutText().slice(0, 200))}`)
    }
    if (parsed) {
      if (parsed.type !== 'result') failures.push(`stdout type 不是 result：${String(parsed.type)}`)
      if (typeof parsed.task_id !== 'string' || parsed.task_id.length === 0) {
        failures.push('结果缺少 task_id')
      }
      if (expect.resultContains && !textOf(parsed.result).includes(expect.resultContains)) {
        failures.push(`结果未包含「${expect.resultContains}」：${textOf(parsed.result)}`)
      }
      if (typeof parsed.total_cost_usd !== 'number') {
        failures.push('结果缺少 total_cost_usd')
      }
      for (const toolName of expect.permissionDenials ?? []) {
        const denials = Array.isArray(parsed.permission_denials) ? parsed.permission_denials : []
        if (!denials.some((denial) => denial?.toolName === toolName)) {
          failures.push(`缺少对 ${toolName} 的权限拒绝记录`)
        }
      }
      if (expect.validationStatus) {
        const actual = parsed.validation?.status
        if (actual !== expect.validationStatus) {
          failures.push(
            `验证状态：期望 ${expect.validationStatus}，实际 ${String(actual)}` +
              `（${JSON.stringify(parsed.validation?.checks ?? [])}）`,
          )
        }
      }
      if (expect.validationSkipped === true && parsed.validation !== undefined) {
        failures.push(`期望没有改动时跳过自动验证，实际得到 ${String(parsed.validation?.status)}`)
      }
    }

    for (const [rel, content] of Object.entries(expect.files ?? {})) {
      try {
        const actual = await fs.readFile(safePath(workspace, rel), 'utf8')
        if (actual !== content) failures.push(`文件 ${rel} 内容不符：${JSON.stringify(actual)}`)
      } catch {
        failures.push(`文件不存在：${rel}`)
      }
    }
    for (const rel of expect.absent ?? []) {
      try {
        await fs.access(safePath(workspace, rel))
        failures.push(`不该存在的文件出现了：${rel}`)
      } catch {
        // 不存在才是期望
      }
    }
    if (expect.lastCommit) {
      try {
        const subject = (await git(workspace, ['log', '-1', '--pretty=%s'])).stdout.trim()
        if (subject !== expect.lastCommit) {
          failures.push(`最近提交：期望「${expect.lastCommit}」，实际「${subject}」`)
        }
      } catch (err) {
        failures.push(`读取 git log 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    for (const needle of expect.gitStatusContains ?? []) {
      try {
        const status = (await git(workspace, ['status', '--porcelain'])).stdout
        if (!status.includes(needle)) failures.push(`git status 缺少「${needle}」：${status}`)
      } catch (err) {
        failures.push(`读取 git status 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (expect.gitLogEmpty) {
      try {
        const log = (await git(workspace, ['log', '--oneline'])).stdout.trim()
        if (log.length > 0) failures.push(`期望没有任何提交，实际有：${log}`)
      } catch {
        // 没有 commit 时 git log 会以非 0 退出，这正是期望
      }
    }

    // Trace 摘要（P3）：通过数之外再看行为——步数、工具调用、token、异常与运行指纹
    let behavior: BehaviorSummary | undefined
    if (parsed && typeof parsed.task_id === 'string' && parsed.task_id.length > 0) {
      behavior = await readTraceBehavior(deps, {
        workspace,
        homeDir,
        taskId: parsed.task_id,
        failures,
      })
    }

    return {
      name: testCase.name,
      passed: failures.length === 0,
      exit,
      durationMs: Date.now() - startedAt,
      ...(parsed?.num_turns !== undefined ? { turns: parsed.num_turns } : {}),
      ...(parsed?.total_cost_usd !== undefined ? { costUsd: parsed.total_cost_usd } : {}),
      ...(parsed?.validation?.status !== undefined
        ? { validationStatus: parsed.validation.status }
        : {}),
      ...(parsed?.usage?.repairRounds !== undefined
        ? { repairRounds: parsed.usage.repairRounds }
        : {}),
      ...(behavior !== undefined ? { behavior } : {}),
      ...(failures.length > 0 ? { stderrTail: io.stderrText().slice(-1_000) } : {}),
      failures,
    }
  } catch (err) {
    failures.push(`用例执行失败：${errorText(err)}`)
    return {
      name: testCase.name,
      passed: false,
      exit: 1,
      durationMs: Date.now() - startedAt,
      failures,
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

/**
 * 用 `mod trace <taskId> --json` 读回本用例的 Trace 摘要（P3 跨版本回归）。
 *
 * 返回的字段写进用例结果与基线：`steps` / `modelCalls` / `toolCalls` / `toolFailures` /
 * `inputTokens` / `outputTokens` / `anomalies` 的漂移由 results.ts 对比；
 * `configFingerprint` / `promptVersion` 只入库存档，用来说明是哪版配置跑出来的。
 */
async function readTraceBehavior(
  deps: EvalDeps,
  {
    workspace,
    homeDir,
    taskId,
    failures,
  }: { workspace: string; homeDir: string; taskId: string; failures: string[] },
): Promise<BehaviorSummary | undefined> {
  const io = deps.createMemoryIo()
  let exit: number
  try {
    exit = await deps.runCli(['trace', taskId, '--json'], {
      cwd: workspace,
      homeDir,
      env: {},
      io,
    })
  } catch (err) {
    failures.push(`trace 汇总抛错：${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
  if (exit !== 0) {
    failures.push(`trace 汇总失败（退出码 ${exit}）：${io.stderrText().slice(0, 200)}`)
    return undefined
  }
  let doc: TraceDoc
  try {
    doc = JSON.parse(io.stdoutText()) as TraceDoc
  } catch (err) {
    failures.push(`trace 输出不是合法 JSON：${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
  const trace = doc.trace ?? {}
  const totals = trace.totals ?? {}
  const anomalies = Array.isArray(doc.anomalies) ? doc.anomalies : []
  const num = (value: unknown): number => (typeof value === 'number' ? value : 0)
  return {
    steps: num(totals['steps']),
    modelCalls: num(totals['modelCalls']),
    toolCalls: num(totals['toolCalls']),
    toolFailures: num(totals['toolFailures']),
    inputTokens: num(totals['inputTokens']),
    outputTokens: num(totals['outputTokens']),
    anomalies: anomalies.map((item) => String(isRecord(item) ? item['code'] : item)).sort(),
    configFingerprint: typeof trace.configFingerprint === 'string' ? trace.configFingerprint : null,
    promptVersion: typeof trace.promptVersion === 'string' ? trace.promptVersion : null,
  }
}

function replaceTemplate(value: unknown, context: { root: string }): unknown {
  if (typeof value === 'string') {
    return value.replaceAll('{{root}}', context.root)
  }
  if (Array.isArray(value)) return value.map((item) => replaceTemplate(item, context))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceTemplate(item, context)]),
    )
  }
  return value
}

function safePath(root: string, rel: string): string {
  const target = path.resolve(root, rel)
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`用例路径越界：${rel}`)
  }
  return target
}

async function initGitRepo(dir: string): Promise<void> {
  await git(dir, ['init'])
  await git(dir, ['config', 'user.name', 'mod-agent eval'])
  await git(dir, ['config', 'user.email', 'eval@mod-agent.local'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
}

async function git(
  cwd: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    shell: false,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 10 * 1024 * 1024,
  })
}

/** 把 JSON 字段（unknown）安全转成展示用文本。 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return JSON.stringify(value) ?? ''
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
  process.exitCode = 1
})
