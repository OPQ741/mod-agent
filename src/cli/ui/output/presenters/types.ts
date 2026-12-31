/**
 * 显示层的数据形状（CLI 输出规范 §4.1）。
 *
 * 投影层（`project.ts`）把 `TaskEvent` / `TransientUiEvent` / `DriveResult` 转成这些
 * 结构化显示项；行式视图（`line.ts`）与后续的 TUI 视图只读显示项做排版，
 * 不再各自按 `event.type` 拼文案（OUT-PIPE-1/2）。
 */

import type {
  BudgetUsage,
  PermissionDenial,
  TaskMode,
  ValidationReport,
} from '../../../../shared/contracts'
import type { PendingApproval } from '../../../../runtime/driver'
import type { ToolDisplayClass } from '../../tui/task-board'

/** 显示项的去向：正文、过程状态、终态结果块。 */
export type DisplayChannel = 'body' | 'status' | 'result'

/** 显示项的语义色调；最终颜色与符号由视图层按 TTY / NO_COLOR 决定。 */
export type DisplayTone = 'plain' | 'success' | 'warning' | 'error' | 'dim'

export interface DisplayItemBase {
  taskId: string
  channel: DisplayChannel
  /** 同任务内单调递增，只用于排序断言与合并定位；不落库、不跨进程。 */
  displaySeq: number
}

export interface PlanStepView {
  status: 'pending' | 'in_progress' | 'done' | 'blocked'
  objective: string
  files: string[]
  risk: 'low' | 'medium' | 'high'
}

/**
 * 终态摘要的视图无关字段（规范 §5.5）。
 *
 * 行式 text 与 TUI 的 `final` 都只从这份视图取数，不得各自增删字段（OUT-WORD-9）。
 */
export interface ChangedFileView {
  path: string
  additions?: number
  deletions?: number
}

export interface FinalSummaryView {
  taskId: string
  exitCode: number
  subtype: string
  /** 任务模式：无改动时 plan 模式写 `未修改文件（plan 模式）`。 */
  mode: TaskMode
  summary?: string
  /** 正文已通过流式增量送到 body；为 true 时终态不复读 summary。 */
  omitSummary: boolean
  changedFiles: readonly ChangedFileView[]
  validation?: ValidationReport
  permissionDenials: readonly PermissionDenial[]
  pendingApproval?: PendingApproval
  failure?: { code: string; text: string }
  cancel?: { reasonText: string; checkpointVersion?: number }
  usage?: BudgetUsage
  durationMs: number
}

/** 显示项本体（尚未带上任务归属、通道与显示序号）。 */
export type DisplayItemVariant =
  | { kind: 'status-line'; label: string; detail?: string; tone?: DisplayTone }
  | { kind: 'assistant-delta'; text: string }
  | { kind: 'assistant-closed' }
  | {
      kind: 'model-round'
      turn: number
      model: string
      durationMs: number
      inputTokens: number
      outputTokens: number
      toolCalls: number
      stopReason: string
    }
  | {
      kind: 'tool-started'
      callId: string
      tool: string
      displayName: string
      detail?: string
      category: ToolDisplayClass
    }
  | {
      kind: 'tool-progress'
      callId: string
      tool: string
      stream: 'stdout' | 'stderr'
      text: string
    }
  | {
      kind: 'tool-finished'
      callId: string
      tool: string
      displayName: string
      detail?: string
      category: ToolDisplayClass
      /** 契约原值透传（`succeeded` / `failed` / `timed_out` / `cancelled`）；色调由视图映射。 */
      status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
      durationMs: number
      command?: string
      resultSummary?: string
      errorCode?: string
      errorText?: string
      truncated?: boolean
    }
  | { kind: 'file-changed'; path: string; additions?: number; deletions?: number }
  | {
      kind: 'plan'
      updated: boolean
      revision: number
      summary?: string
      /** 载荷里的步骤总数（`payload.steps`）；`steps` 只包含能解析出结构的明细。 */
      stepCount: number
      steps: readonly PlanStepView[]
      done: number
      blocked: number
      planFilePath: string | null
      requiresApproval: boolean
      /** 计划里声明的验证命令（已过滤空命令），供视图展开。 */
      validationCommands: readonly (readonly string[])[]
    }
  | {
      kind: 'approval-requested'
      approvalId: string
      tool: string
      displayName: string
      detail?: string
      reasonText: string
      parameterHash: string
    }
  | {
      kind: 'approval-decided'
      approvalId: string
      tool: string
      displayName: string
      decision: string
      by: string
      allowed: boolean
    }
  | {
      kind: 'approval-expired'
      approvalId: string
      tool: string
      displayName: string
      expiresAt: string
    }
  | { kind: 'validation-started'; checkIds: readonly string[] }
  | {
      kind: 'validation-finished'
      status: ValidationReport['status']
      checks: number
      passed: number
      failed: number
      blocked: number
      skipped: number
      blockedChecks: readonly string[]
    }
  | { kind: 'retry'; attempt: number; maxRetries: number; delayMs: number; errorText: string }
  | { kind: 'warning'; text: string }
  | { kind: 'failure'; code: string; message: string; text: string }
  | { kind: 'cancelled'; reasonText: string; checkpointVersion?: number }
  | { kind: 'final'; view: FinalSummaryView }
  | { kind: 'generic'; eventType: string; payloadText: string }

export type DisplayItem = DisplayItemBase & DisplayItemVariant

export interface TaskPresentationState {
  taskId: string
  /** assistant：有未闭合的助手段；tool：最近一项是工具；idle：其他。 */
  segment: 'idle' | 'assistant' | 'tool'
  /** 本任务已向 body 通道写过内容；决定 final.omitSummary。 */
  streamedBody: boolean
  /** 来自 task.created 的标题，供 task.started 行使用。 */
  title?: string
  /** 最近一次已展示的计划修订，用于抑制重复展开。 */
  lastPlanRevision: number
  /** 已记录的改动文件（去重，终态兜底）。 */
  changedFiles: ReadonlyMap<string, { additions?: number; deletions?: number }>
  /** 本任务最近一次 `task.failed` 的失败摘要，供 `projectFinal` 填充 `view.failure`。 */
  failure?: { code: string; text: string }
  /** 本任务最近一次 `task.cancelled` 的取消原因，供 `projectFinal` 填充 `view.cancel`。 */
  cancel?: { reasonText: string; checkpointVersion?: number }
  /** 下一个显示序号；投影自己递增，保证同任务内 `displaySeq` 从 0 连续。 */
  nextDisplaySeq: number
}

export interface ProjectionContext {
  mode: TaskMode
  verbose: boolean
}

export interface ProjectionResult {
  state: TaskPresentationState
  items: readonly DisplayItem[]
}

/** 视图层对一条显示项的行式落点：`text` 已带换行，直接交给 writer。 */
export interface RenderedLine {
  stream: 'out' | 'err'
  text: string
}
