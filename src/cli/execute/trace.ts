/**
 * `mod runs` / `mod trace <taskId>` / `mod trace diff <a> <b>` 的执行体。
 *
 * 命令注册在 `../commands/trace.ts`。只读状态库（`~/.mod/state.sqlite`）：
 * - 不写事件、不改任务、不创建新库文件（库不存在时 `runs` 输出空列表，`trace` 报找不到）；
 * - 展示层只消费 `buildTaskTrace` / `detectAnomalies` / `diffTaskTraces` 的纯函数结果，
 *   工具入参原文不会出现在输出里（只有已有的 `detail` 摘要与短指纹）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { EXIT_ERROR, EXIT_OK } from '../../runtime/driver'
import { createStore } from '../../store/sqlite'
import type { Store, TaskState } from '../../store/types'
import { defaultStateFile } from '../args'
import type { CliIo } from '../io'
import { createPalette, detectColorSupport, type Palette } from '../ui/shared/color'
import { detectAnomalies, type Anomaly } from '../../observability/anomalies'
import { diffTaskTraces, type MetricDelta, type TraceDiff } from '../../observability/diff'
import { buildTaskTrace, type AgentStep, type TaskTrace } from '../../observability/trace'

export interface TraceCommandBase {
  io: CliIo
  cwd: string
  env: NodeJS.ProcessEnv
  homeDir?: string
}

type OpenStoreResult =
  | { ok: true; store: Store; stateFile: string }
  | { ok: false; missing: boolean; stateFile: string; error: string }

async function openTraceStore(input: TraceCommandBase): Promise<OpenStoreResult> {
  const stateFile = defaultStateFile(input.cwd, input.env, input.homeDir)
  try {
    await fs.access(stateFile)
  } catch {
    return { ok: false, missing: true, stateFile, error: `状态库不存在：${stateFile}` }
  }
  const opened = await createStore({ sqliteFile: stateFile })
  if (opened.degradedReason !== undefined) {
    await opened.store.close()
    return { ok: false, missing: false, stateFile, error: opened.degradedReason }
  }
  return { ok: true, store: opened.store, stateFile }
}

async function resolveTask(store: Store, ref: string): Promise<TaskState | string> {
  const trimmed = ref.trim()
  if (trimmed.length === 0) return '任务 id 不能为空'
  const exact = await store.getTask(trimmed)
  if (exact !== undefined) return exact
  const tasks = await store.listTasks()
  const matches = tasks.filter((task) => task.id.startsWith(trimmed))
  if (matches.length === 1 && matches[0] !== undefined) return matches[0]
  if (matches.length > 1)
    return `任务 id 前缀 ${trimmed} 不唯一（匹配 ${matches.length} 个），请写完整 id`
  return `找不到任务：${trimmed}`
}

interface LoadedTask {
  task: TaskState
  trace: TaskTrace
  anomalies: Anomaly[]
}

async function loadTask(store: Store, task: TaskState): Promise<LoadedTask> {
  const events = await store.readAllEvents(task.id)
  const trace = buildTaskTrace(task, events)
  return { task, trace, anomalies: detectAnomalies(trace) }
}

/** 供 `--json` 与列表展示的任务摘要（不含用户需求正文与消息）。 */
function taskSummary(task: TaskState): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    mode: task.mode,
    workspaceRoot: task.workspaceRoot,
    updatedAt: task.updatedAt,
  }
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  return `${(count / 1000).toFixed(1)}k`
}

/* ------------------------------------------------------------------ *
 * mod runs
 * ------------------------------------------------------------------ */

export interface RunsCommandInput extends TraceCommandBase {
  limit: number
  all: boolean
  asJson: boolean
}

interface RunListRow {
  taskId: string
  title: string
  status: string
  mode: string
  workspaceRoot: string
  updatedAt: string
  model: string | null
  configFingerprint?: string
  promptVersion?: string
  runs: number
  steps: number
  modelCalls: number
  toolCalls: number
  toolFailures: number
  inputTokens: number
  outputTokens: number
  durationMs: number
  anomalies: number
  anomalyCodes: string[]
}

export async function executeRuns(input: RunsCommandInput): Promise<number> {
  const { io } = input
  const palette = createPalette(detectColorSupport(io))
  if (!Number.isFinite(input.limit) || input.limit < 1) {
    io.err(`${palette.error('--limit 需要正整数')}\n`)
    return EXIT_ERROR
  }
  const opened = await openTraceStore(input)
  if (!opened.ok) {
    if (opened.missing) {
      if (input.asJson) io.out('[]\n')
      else io.out(`${palette.dim('（还没有任务记录）')}\n`)
      return EXIT_OK
    }
    io.err(`${palette.error(opened.error)}\n`)
    return EXIT_ERROR
  }

  const store = opened.store
  try {
    const cwdResolved = path.resolve(input.cwd)
    const tasks = (await store.listTasks())
      .filter((task) => input.all || path.resolve(task.workspaceRoot) === cwdResolved)
      .sort((left, right) =>
        left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0,
      )
      .slice(0, input.limit)

    const rows: RunListRow[] = []
    for (const task of tasks) {
      const loaded = await loadTask(store, task)
      rows.push({
        taskId: task.id,
        title: task.title,
        status: task.status,
        mode: task.mode,
        workspaceRoot: task.workspaceRoot,
        updatedAt: task.updatedAt,
        model: loaded.trace.model,
        ...(loaded.trace.configFingerprint !== undefined
          ? { configFingerprint: loaded.trace.configFingerprint }
          : {}),
        ...(loaded.trace.promptVersion !== undefined
          ? { promptVersion: loaded.trace.promptVersion }
          : {}),
        runs: loaded.trace.totals.runs,
        steps: loaded.trace.totals.steps,
        modelCalls: loaded.trace.totals.modelCalls,
        toolCalls: loaded.trace.totals.toolCalls,
        toolFailures: loaded.trace.totals.toolFailures,
        inputTokens: loaded.trace.totals.inputTokens,
        outputTokens: loaded.trace.totals.outputTokens,
        durationMs: loaded.trace.totals.durationMs,
        anomalies: loaded.anomalies.length,
        anomalyCodes: [...new Set(loaded.anomalies.map((anomaly) => anomaly.code))].sort(),
      })
    }

    if (input.asJson) {
      io.out(`${JSON.stringify(rows, null, 2)}\n`)
      return EXIT_OK
    }
    if (rows.length === 0) {
      io.out(
        palette.dim(
          input.all ? '（还没有任务记录）\n' : '（当前工作区还没有任务记录；加 --all 查看全部）\n',
        ),
      )
      return EXIT_OK
    }
    for (const row of rows) {
      io.out(
        `${palette.accent(row.taskId)} ${palette.bold(row.status)} ${row.title || palette.dim('(无标题)')}\n`,
      )
      const anomalyText =
        row.anomalies > 0
          ? palette.warn(`异常 ${row.anomalies}（${row.anomalyCodes.join(', ')}）`)
          : palette.dim('异常 0')
      io.out(
        `  ${palette.dim('·')} ${row.runs} 段运行 · ${row.steps} 步 · ${row.modelCalls} 模型 · ${row.toolCalls} 工具（${row.toolFailures} 失败）` +
          ` · ${formatTokens(row.inputTokens)}→${formatTokens(row.outputTokens)} tok · ${formatDuration(row.durationMs)}` +
          ` · 配置 ${row.configFingerprint ?? '-'} · ${anomalyText}\n`,
      )
    }
    return EXIT_OK
  } catch (error) {
    io.err(`${palette.error(error instanceof Error ? error.message : String(error))}\n`)
    return EXIT_ERROR
  } finally {
    await store.close()
  }
}

/* ------------------------------------------------------------------ *
 * mod trace <taskId>
 * ------------------------------------------------------------------ */

export interface TraceCommandInput extends TraceCommandBase {
  target: string
  asJson: boolean
}

function formatStep(step: AgentStep, palette: Palette): string {
  const head = palette.dim(`#${step.index}`)
  switch (step.type) {
    case 'model': {
      const parts = [
        `turn ${step.turn ?? '?'}`,
        step.model ?? 'unknown',
        formatDuration(step.durationMs),
      ]
      if (step.inputTokens !== undefined || step.outputTokens !== undefined) {
        parts.push(
          `${formatTokens(step.inputTokens ?? 0)}→${formatTokens(step.outputTokens ?? 0)} tok`,
        )
      }
      if (step.toolCalls !== undefined) parts.push(`${step.toolCalls} 工具调用`)
      if (step.retries > 0) parts.push(`重试 ${step.retries}`)
      if (step.status !== 'succeeded') parts.push(step.status)
      return `${head} 模型 ${parts.join(' · ')}`
    }
    case 'tool': {
      const parts = [palette.accent(step.tool), step.status, formatDuration(step.durationMs)]
      if (step.detail !== undefined) parts.push(step.detail)
      if (step.errorCode !== undefined) parts.push(palette.error(`错误 ${step.errorCode}`))
      const changed = step.changedFiles?.length ?? 0
      if (changed > 0) parts.push(`改动 ${changed} 个文件`)
      return `${head} 工具 ${parts.join(' · ')}`
    }
    case 'approval': {
      const decision = step.decision ?? 'pending'
      return `${head} 审批 ${palette.accent(step.tool)} · ${decision} · 等待 ${formatDuration(step.durationMs)}`
    }
    case 'validation': {
      const parts = [step.status, step.checks.join(', ') || '(无检查)']
      if (step.passed !== undefined) parts.push(`通过 ${step.passed}`)
      if (step.failed !== undefined) parts.push(`失败 ${step.failed}`)
      if (step.blocked !== undefined) parts.push(`阻断 ${step.blocked}`)
      return `${head} 验证 ${parts.join(' · ')}`
    }
    case 'result': {
      const parts = [palette.bold(step.status)]
      if (step.subtype !== undefined) parts.push(step.subtype)
      if (step.errorCode !== undefined) parts.push(step.errorCode)
      if (step.validationStatus !== undefined) parts.push(`验证 ${step.validationStatus}`)
      const changed = step.changedFiles?.length ?? 0
      if (changed > 0) parts.push(`改动 ${changed} 个文件`)
      if (step.summary !== undefined && step.summary.length > 0) {
        parts.push(step.summary.length > 80 ? `${step.summary.slice(0, 79)}…` : step.summary)
      }
      return `${head} 结果 ${parts.join(' · ')}`
    }
  }
}

function formatTraceText(loaded: LoadedTask, palette: Palette): string {
  const { task, trace, anomalies } = loaded
  const lines: string[] = []
  lines.push(
    `${palette.bold('任务')} ${palette.accent(task.id)} ${task.title || palette.dim('(无标题)')}`,
  )
  lines.push(
    `${palette.dim('状态')} ${task.status} · ${palette.dim('模式')} ${task.mode} · ${palette.dim('模型')} ${trace.model ?? '-'}` +
      ` · ${palette.dim('配置')} ${trace.configFingerprint ?? '-'} · ${palette.dim('提示词')} ${trace.promptVersion ?? '-'}`,
  )
  const t = trace.totals
  lines.push(
    `${palette.dim('合计')} ${t.runs} 段运行 · ${t.steps} 步 · ${t.modelCalls} 模型调用 · ${t.toolCalls} 工具调用（${t.toolFailures} 失败）` +
      ` · ${formatTokens(t.inputTokens)}→${formatTokens(t.outputTokens)} tok · 耗时 ${formatDuration(t.durationMs)} · 告警 ${t.warnings}`,
  )
  for (const run of trace.runs) {
    lines.push('')
    const runHead = [
      palette.accent(run.runId),
      run.status,
      formatDuration(run.durationMs),
      `配置 ${run.configFingerprint ?? '-'}`,
      `提示词 ${run.promptVersion ?? '-'}`,
    ]
    lines.push(`── ${runHead.join(' · ')}`)
    for (const step of run.steps) {
      lines.push(`   ${formatStep(step, palette)}`)
    }
    for (const warning of run.warnings) {
      lines.push(
        `   ${palette.warn(`! ${warning.reason}`)}${warning.detail ? `：${warning.detail}` : ''}`,
      )
    }
  }
  lines.push('')
  if (anomalies.length === 0) {
    lines.push(palette.dim('未发现异常'))
  } else {
    lines.push(palette.warn(`异常（${anomalies.length}）`))
    for (const anomaly of anomalies) {
      lines.push(`   [${anomaly.code}] ${anomaly.runId} #${anomaly.stepIndex} ${anomaly.message}`)
    }
  }
  return `${lines.join('\n')}\n`
}

export async function executeTrace(input: TraceCommandInput): Promise<number> {
  const { io } = input
  const palette = createPalette(detectColorSupport(io))
  const opened = await openTraceStore(input)
  if (!opened.ok) {
    io.err(`${palette.error(opened.error)}\n`)
    return EXIT_ERROR
  }
  const store = opened.store
  try {
    const resolved = await resolveTask(store, input.target)
    if (typeof resolved === 'string') {
      io.err(`${palette.error(resolved)}\n`)
      return EXIT_ERROR
    }
    const loaded = await loadTask(store, resolved)
    if (input.asJson) {
      io.out(
        `${JSON.stringify({ task: taskSummary(loaded.task), trace: loaded.trace, anomalies: loaded.anomalies }, null, 2)}\n`,
      )
      return EXIT_OK
    }
    io.out(formatTraceText(loaded, palette))
    return EXIT_OK
  } catch (error) {
    io.err(`${palette.error(error instanceof Error ? error.message : String(error))}\n`)
    return EXIT_ERROR
  } finally {
    await store.close()
  }
}

/* ------------------------------------------------------------------ *
 * mod trace diff <a> <b>
 * ------------------------------------------------------------------ */

export interface TraceDiffCommandInput extends TraceCommandBase {
  before: string
  after: string
  asJson: boolean
}

function formatMetric(label: string, item: MetricDelta): string {
  const sign = item.delta > 0 ? '+' : ''
  return `${label} ${item.before} → ${item.after}（${item.delta === 0 ? '不变' : `${sign}${item.delta}`}）`
}

function formatFingerprint(
  label: string,
  item: { before?: string; after?: string; changed: boolean },
): string {
  const status = item.changed ? '变化' : '未变'
  return `${label} ${item.before ?? '-'} → ${item.after ?? '-'}（${status}）`
}

function formatTraceDiffText(diff: TraceDiff, palette: Palette): string {
  const lines: string[] = []
  lines.push(
    `${palette.bold('对比')} ${palette.accent(diff.before.taskId)} ${diff.before.title ?? ''} ${palette.dim('→')} ${palette.accent(diff.after.taskId)} ${diff.after.title ?? ''}`.trimEnd(),
  )
  lines.push(
    `状态 ${diff.before.status} → ${diff.after.status} · 模型 ${diff.before.model ?? '-'} → ${diff.after.model ?? '-'}`,
  )
  lines.push(formatFingerprint(`${palette.dim('配置指纹')}`, diff.config.configFingerprint))
  lines.push(formatFingerprint(`${palette.dim('提示词指纹')}`, diff.config.promptVersion))
  lines.push('')
  lines.push(palette.bold('指标'))
  const m = diff.metrics
  lines.push(`   ${formatMetric('运行段数', m.runs)} · ${formatMetric('步骤', m.steps)}`)
  lines.push(
    `   ${formatMetric('模型调用', m.modelCalls)} · ${formatMetric('工具调用', m.toolCalls)}`,
  )
  lines.push(`   ${formatMetric('工具失败', m.toolFailures)} · ${formatMetric('告警', m.warnings)}`)
  lines.push(
    `   ${formatMetric('输入 tokens', m.inputTokens)} · ${formatMetric('输出 tokens', m.outputTokens)}`,
  )
  lines.push(
    `   ${formatMetric('审批等待 ms', m.approvalWaitMs)} · ${formatMetric('耗时 ms', m.durationMs)} · ${formatMetric('异常', m.anomalies)}`,
  )
  lines.push('')
  lines.push(palette.bold('工具调用序列'))
  if (diff.tools.same) {
    lines.push(`   相同（共 ${diff.tools.before.length} 次）`)
  } else {
    const div = diff.tools.firstDivergence
    if (div !== undefined) {
      lines.push(
        `   不同：首个分歧在第 ${div.index} 个工具调用（前 ${diff.tools.before.slice(0, div.index).join(' → ') || '(无)'}；` +
          `之前 ${div.before ?? '(已结束)'}，之后 ${div.after ?? '(已结束)'}）`,
      )
    } else {
      lines.push('   不同')
    }
  }
  const changedCounts = diff.tools.counts.filter((item) => item.delta !== 0)
  if (changedCounts.length > 0) {
    lines.push(
      `   计数变化：${changedCounts
        .map(
          (item) =>
            `${item.tool} ${item.before} → ${item.after}（${item.delta > 0 ? '+' : ''}${item.delta}）`,
        )
        .join(' · ')}`,
    )
  }
  lines.push('')
  lines.push(palette.bold('异常'))
  const codesBefore = diff.anomalies.before.length > 0 ? diff.anomalies.before.join(', ') : '(无)'
  const codesAfter = diff.anomalies.after.length > 0 ? diff.anomalies.after.join(', ') : '(无)'
  lines.push(`   code：${codesBefore} → ${codesAfter}`)
  if (diff.anomalies.added.length > 0) {
    lines.push(`   ${palette.warn(`新增：${diff.anomalies.added.join(', ')}`)}`)
  }
  if (diff.anomalies.removed.length > 0) {
    lines.push(`   消失：${diff.anomalies.removed.join(', ')}`)
  }
  if (diff.anomalies.added.length === 0 && diff.anomalies.removed.length === 0) {
    lines.push(palette.dim('   异常集合没有变化'))
  }
  return `${lines.join('\n')}\n`
}

export async function executeTraceDiff(input: TraceDiffCommandInput): Promise<number> {
  const { io } = input
  const palette = createPalette(detectColorSupport(io))
  const opened = await openTraceStore(input)
  if (!opened.ok) {
    io.err(`${palette.error(opened.error)}\n`)
    return EXIT_ERROR
  }
  const store = opened.store
  try {
    const beforeTask = await resolveTask(store, input.before)
    if (typeof beforeTask === 'string') {
      io.err(`${palette.error(beforeTask)}\n`)
      return EXIT_ERROR
    }
    const afterTask = await resolveTask(store, input.after)
    if (typeof afterTask === 'string') {
      io.err(`${palette.error(afterTask)}\n`)
      return EXIT_ERROR
    }
    const before = await loadTask(store, beforeTask)
    const after = await loadTask(store, afterTask)
    const diff = diffTaskTraces(
      { trace: before.trace, anomalies: before.anomalies },
      { trace: after.trace, anomalies: after.anomalies },
    )
    if (input.asJson) {
      io.out(
        `${JSON.stringify({ diff, anomalies: { before: before.anomalies, after: after.anomalies } }, null, 2)}\n`,
      )
      return EXIT_OK
    }
    io.out(formatTraceDiffText(diff, palette))
    return EXIT_OK
  } catch (error) {
    io.err(`${palette.error(error instanceof Error ? error.message : String(error))}\n`)
    return EXIT_ERROR
  } finally {
    await store.close()
  }
}

/** 供其它诊断路径复用：把异常列表压成一行摘要。 */
export function summarizeAnomalies(anomalies: readonly Anomaly[]): string {
  if (anomalies.length === 0) return '0'
  const codes = [...new Set(anomalies.map((anomaly) => anomaly.code))].sort()
  return `${anomalies.length}（${codes.join(', ')}）`
}
