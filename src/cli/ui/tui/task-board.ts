/**
 * 任务看板的纯状态推导。
 *
 * 只读 `TaskEvent`，不碰终端、不依赖 TUI 实现，方便单测和以后给全屏 TUI 复用。
 * 有模型计划时展示计划步骤；没有计划时按真实事件推导粗粒度阶段，
 * 不根据改了哪些文件猜计划步骤是否完成。
 */

import type { TaskEvent, ValidationReport } from '../../../shared/contracts'
import { isRecord } from '../../../shared/guards'

export type BoardStepStatus = 'pending' | 'in_progress' | 'done' | 'blocked'

export interface TaskBoardStep {
  id: string
  title: string
  detail?: string
  status: BoardStepStatus
}

export interface BoardFileChange {
  additions?: number
  deletions?: number
}

export interface BoardValidation {
  status: ValidationReport['status'] | 'not_run'
  checks: number
  passed: number
  failed: number
  blocked: number
  blockedChecks: string[]
}

export interface TaskBoardState {
  title: string
  startedAt: number
  source: 'inferred' | 'plan'
  steps: TaskBoardStep[]
  planRevision: number
  readFiles: Set<string>
  readSearches: number
  changedFiles: Map<string, BoardFileChange>
  validation?: BoardValidation
  command?: { text: string; startedAt: number }
  finished: boolean
}

export type ToolDisplayClass = 'read' | 'edit' | 'command' | 'other'

const READ_TOOLS = new Set([
  'repo.read_file',
  'repo.list_files',
  'repo.search_text',
  'repo.symbols',
  'repo.definition',
  'repo.impact',
  'repo.dependencies',
  'repo.git_status',
  'repo.read_diff',
  'tool_search',
])

const EDIT_TOOLS = new Set(['repo.edit_file', 'repo.write_file', 'repo.apply_patch'])
const COMMAND_TOOLS = new Set(['command.run', 'test.run'])

export function classifyTool(tool: string): ToolDisplayClass {
  if (READ_TOOLS.has(tool)) return 'read'
  if (EDIT_TOOLS.has(tool)) return 'edit'
  if (COMMAND_TOOLS.has(tool)) return 'command'
  return 'other'
}

const INFERRED_STEPS: readonly TaskBoardStep[] = [
  { id: 'analyze', title: '分析任务', status: 'pending' },
  { id: 'inspect', title: '检查代码', status: 'pending' },
  { id: 'edit', title: '修改代码', status: 'pending' },
  { id: 'verify', title: '运行验证', status: 'pending' },
]

function inferredSteps(): TaskBoardStep[] {
  return INFERRED_STEPS.map((step, index) => ({
    ...step,
    ...(index === 0 ? { status: 'in_progress' as const } : {}),
  }))
}

export function createTaskBoard(title = '', now = Date.now()): TaskBoardState {
  return {
    title,
    startedAt: now,
    source: 'inferred',
    steps: title.length > 0 ? inferredSteps() : [],
    planRevision: 0,
    readFiles: new Set(),
    readSearches: 0,
    changedFiles: new Map(),
    finished: false,
  }
}

function cloneBoard(board: TaskBoardState): TaskBoardState {
  return {
    ...board,
    steps: board.steps.map((step) => ({ ...step })),
    readFiles: new Set(board.readFiles),
    changedFiles: new Map(board.changedFiles),
    ...(board.validation
      ? {
          validation: {
            ...board.validation,
            blockedChecks: [...board.validation.blockedChecks],
          },
        }
      : {}),
    ...(board.command ? { command: { ...board.command } } : {}),
  }
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const PHASE_ORDER = ['analyze', 'inspect', 'edit', 'verify'] as const

function advanceInferred(board: TaskBoardState, phase: (typeof PHASE_ORDER)[number]): void {
  if (board.source !== 'inferred') return
  if (board.title.length === 0) return
  if (board.steps.length === 0) board.steps = inferredSteps()
  const targetIndex = PHASE_ORDER.indexOf(phase)
  for (const step of board.steps) {
    const index = PHASE_ORDER.indexOf(step.id as (typeof PHASE_ORDER)[number])
    if (index < 0) continue
    if (index < targetIndex) step.status = 'done'
    else if (index === targetIndex) step.status = 'in_progress'
    else step.status = 'pending'
  }
}

function markCurrentStepDone(board: TaskBoardState): void {
  if (board.source !== 'inferred') return
  for (const step of board.steps) {
    if (step.status === 'in_progress') step.status = 'done'
  }
}

function stepDetail(board: TaskBoardState, id: string): TaskBoardStep | undefined {
  return board.steps.find((step) => step.id === id)
}

function updateInferredDetail(board: TaskBoardState): void {
  if (board.source !== 'inferred') return
  const inspect = stepDetail(board, 'inspect')
  if (inspect) {
    const parts: string[] = []
    if (board.readFiles.size > 0) parts.push(`已读取 ${board.readFiles.size} 个文件`)
    if (board.readSearches > 0) parts.push(`搜索 ${board.readSearches} 次`)
    if (parts.length > 0) inspect.detail = parts.join(' · ')
  }
  const verify = stepDetail(board, 'verify')
  if (verify && board.command) verify.detail = board.command.text
}

function planSteps(payload: Record<string, unknown>): TaskBoardStep[] {
  const plan = isRecord(payload['plan']) ? payload['plan'] : undefined
  const rawSteps = Array.isArray(plan?.['steps']) ? plan['steps'] : []
  const steps: TaskBoardStep[] = []
  for (const [index, raw] of rawSteps.entries()) {
    if (!isRecord(raw)) continue
    const id = stringField(raw, 'id') ?? `step-${index + 1}`
    const title = stringField(raw, 'objective') ?? id
    const rawStatus = raw['status']
    const status: BoardStepStatus =
      rawStatus === 'done' || rawStatus === 'in_progress' || rawStatus === 'blocked'
        ? rawStatus
        : 'pending'
    const note = stringField(raw, 'note')
    const files = Array.isArray(raw['filesLikelyAffected'])
      ? raw['filesLikelyAffected'].filter((file): file is string => typeof file === 'string')
      : []
    const detail = note ?? (files.length > 0 ? files.slice(0, 2).join('、') : undefined)
    steps.push({ id, title, status, ...(detail ? { detail } : {}) })
  }
  return steps
}

export function applyBoardEvent(
  board: TaskBoardState,
  item: TaskEvent,
  now = Date.now(),
): TaskBoardState {
  const next = cloneBoard(board)
  const payload = isRecord(item.payload) ? item.payload : {}
  const tool = stringField(payload, 'tool')

  switch (item.type) {
    case 'model.requested': {
      if (next.source === 'inferred' && next.steps.length === 0 && next.title.length > 0) {
        next.steps = inferredSteps()
      }
      break
    }
    case 'tool.started': {
      if (!tool) break
      const kind = classifyTool(tool)
      const detail = stringField(payload, 'detail') ?? ''
      if (kind === 'read') {
        advanceInferred(next, 'inspect')
      } else if (kind === 'edit') {
        advanceInferred(next, 'edit')
        const edit = stepDetail(next, 'edit')
        if (edit && detail.length > 0) edit.detail = detail
      } else if (kind === 'command') {
        advanceInferred(next, 'verify')
        next.command = { text: detail || tool, startedAt: now }
        updateInferredDetail(next)
      }
      break
    }
    case 'tool.completed': {
      if (!tool) break
      const kind = classifyTool(tool)
      const detail = stringField(payload, 'detail') ?? ''
      const failed = stringField(payload, 'status') !== 'succeeded'
      if (kind === 'read') {
        const readDetail = detail || ''
        if (tool === 'repo.read_file') {
          if (readDetail.length > 0) next.readFiles.add(readDetail)
        } else if (tool === 'repo.search_text' && !failed) {
          next.readSearches += 1
        }
        updateInferredDetail(next)
      } else if (kind === 'command') {
        delete next.command
        updateInferredDetail(next)
      }
      break
    }
    case 'file.changed': {
      const path = stringField(payload, 'path')
      if (path) {
        const additions = numberField(payload, 'additions')
        const deletions = numberField(payload, 'deletions')
        next.changedFiles.set(path, {
          ...(additions !== undefined ? { additions } : {}),
          ...(deletions !== undefined ? { deletions } : {}),
        })
        advanceInferred(next, 'edit')
        const edit = stepDetail(next, 'edit')
        if (edit) edit.detail = path
      }
      break
    }
    case 'validation.started': {
      advanceInferred(next, 'verify')
      const checks = Array.isArray(payload['checks'])
        ? payload['checks'].filter((check): check is string => typeof check === 'string')
        : []
      const verify = stepDetail(next, 'verify')
      if (verify && checks.length > 0) verify.detail = checks.join(' · ')
      break
    }
    case 'validation.completed': {
      const status = stringField(payload, 'status')
      const validationStatus =
        status === 'passed' || status === 'failed' || status === 'partial' || status === 'not_run'
          ? status
          : 'not_run'
      const blockedChecks = Array.isArray(payload['blockedChecks'])
        ? payload['blockedChecks'].filter((check): check is string => typeof check === 'string')
        : []
      next.validation = {
        status: validationStatus,
        checks: numberField(payload, 'checks') ?? 0,
        passed: numberField(payload, 'passed') ?? 0,
        failed: numberField(payload, 'failed') ?? 0,
        blocked: numberField(payload, 'blocked') ?? 0,
        blockedChecks,
      }
      if (validationStatus === 'passed') markCurrentStepDone(next)
      break
    }
    case 'task.plan_ready':
    case 'task.plan_updated': {
      const steps = planSteps(payload)
      if (steps.length > 0) {
        next.source = 'plan'
        next.steps = steps
        next.planRevision = numberField(payload, 'revision') ?? 0
      }
      break
    }
    case 'task.completed':
    case 'task.failed':
    case 'task.cancelled': {
      markCurrentStepDone(next)
      next.finished = true
      delete next.command
      break
    }
    default:
      break
  }
  return next
}

export function boardReadSummary(board: TaskBoardState): string {
  const parts: string[] = []
  if (board.readFiles.size > 0) parts.push(`已读取 ${board.readFiles.size} 个文件`)
  if (board.readSearches > 0) parts.push(`搜索 ${board.readSearches} 次`)
  return parts.join(' · ')
}

export function boardFileTotals(board: TaskBoardState): {
  additions: number
  deletions: number
  known: boolean
} {
  let additions = 0
  let deletions = 0
  let known = false
  for (const change of board.changedFiles.values()) {
    if (change.additions !== undefined || change.deletions !== undefined) known = true
    additions += change.additions ?? 0
    deletions += change.deletions ?? 0
  }
  return { additions, deletions, known }
}
