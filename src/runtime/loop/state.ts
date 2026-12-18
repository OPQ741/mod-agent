/**
 * 主循环的共享状态与阶段契约。可变状态收进显式的 `LoopState`，循环提供的能力
 * （落库水位线、状态迁移、收尾）收进 `LoopRuntime`。每个阶段是
 * `(rt, 本轮输入) => AsyncGenerator<TaskEvent, 阶段结果>`：输入是参数而非闭包，
 * 可脱离主循环构造；`yield*` 原样转发事件，背压与顺序不变；阶段之间只靠返回值
 * 交接。`finish` / `moveTo` 是循环的生命周期，每个阶段都要用，所以留在 rt。
 */

import type {
  BudgetUsage,
  ExecutionPlan,
  TaskEvent,
  TaskMode,
  ValidationReport,
} from '../../shared/contracts'
import type { TaskStatus } from '../../shared/contracts'
import type { TokenCalibrator } from '../../shared/tokens'
import type { ModelMessage } from '../../model/types'
import type { TaskAnchors } from '../../context/system-prompt'
import type { LoopDeps, LoopOptions, LoopOutcome } from './index'
import type { EventSink } from './events'
import type { ProgressGuard } from '../progress'
import type { Store } from '../../store/types'

/** `store.getTask()` 的返回值里，主循环实际用到的那几个字段。 */
interface LoopTaskSnapshot {
  userRequest: string
  workspaceRoot: string
  messages: readonly ModelMessage[]
  status: TaskStatus
  budget: {
    maxRounds: number
    maxCostUsd: number
    maxNoProgressRounds: number
    maxRepairRounds: number
    [key: string]: unknown
  }
}

/** 一轮循环里会被改写的状态，全部显式列出。 */
export interface LoopState {
  /** 预算累计（token、成本、轮次、工具调用、修复轮次）。 */
  usage: BudgetUsage
  /** 会话消息（含本轮新增的 assistant / tool_result）。 */
  messages: ModelMessage[]
  /** 已落库的消息条数水位线：只 append 新增部分。 */
  persisted: number
  /** 累计改动文件（跨 resume 继承）。 */
  changedFiles: Set<string>
  /** 已经发过 `file.changed` 的文件，避免重复播报。 */
  emittedChangedFiles: Set<string>
  /** 本轮被拒清单，进交付报告。 */
  permissionDenials: Array<{ toolName: string; reason: string }>
  /** 累计轮次（跨 resume 接着数，否则 `maxRounds` 可被 resume 绕过）。 */
  turns: number
  /** 输出截断续写次数。 */
  truncationRecoveries: number
  /** 断流恢复次数（每任务上限见 `MAX_STREAM_RECOVERIES`）。 */
  streamRecoveries: number
  /** 当前生效的计划（由检查点继承，`plan.exit_plan_mode` 可更新）。 */
  activePlan: ExecutionPlan | undefined
  /** 最近一次验证失败的锚点，每轮由 `buildAnchorsBlock` 注入。 */
  lastFailure: TaskAnchors['lastFailure']
  /** 当前任务状态（阶段内写库后由 `moveTo` 同步）。 */
  currentStatus: TaskStatus
  /** 无进展守卫（按工具调用序列判断是否在原地打转）。 */
  progressGuard: ProgressGuard
  /** 仓库级全量校验按类别计数，用于提醒模型迭代期改用定向检查。 */
  repositoryCheckRuns: Map<string, number>
  /** 全新任务（没有历史消息）为 true。 */
  isFreshTask: boolean
  /** 按供应商 usage 校准的 token 估算系数（本任务内逐步收敛）。 */
  tokenCalibrator: TokenCalibrator
}

/** 阶段之间共用的运行时能力。 */
export interface LoopRuntime {
  deps: LoopDeps
  options: LoopOptions
  store: Store
  sink: EventSink
  task: LoopTaskSnapshot
  s: LoopState
  now: () => Date
  /** 本轮生效的任务模式（计划模式可在任务中途被打开）。 */
  effectiveTaskMode: () => TaskMode
  /** 把 `s.messages` 里尚未落库的部分追加进 store。 */
  flushMessages: () => Promise<void>
  /** 显式状态迁移；非法或竞态下返回 undefined，不抛。 */
  moveTo: (to: TaskStatus) => Promise<TaskEvent | undefined>
  /** 收尾：落库 + 状态与事件同事务 + 组装 outcome。 */
  finish: (
    status: TaskStatus,
    subtype: LoopOutcome['subtype'],
    summary?: string,
    validation?: ValidationReport,
  ) => Promise<{ outcome: LoopOutcome; event?: TaskEvent }>
}

/**
 * 阶段的终止语义。
 *
 * - `continue`：本轮结束、回到循环顶部（重建上下文再问模型）；
 * - `finished`：任务到终态，把 outcome 交回 `runTask` 直接 return。
 */
export type StageResult = { kind: 'continue' } | { kind: 'finished'; outcome: LoopOutcome }
