/**
 * 主循环的共享状态与阶段契约（`runTask` 拆分第二阶段的骨架）。
 *
 * 拆分前 `runTask` 是一个 1,700 行的生成器，`usage`、`messages`、`changedFiles`、
 * `turns` 等十几个可变量全部以闭包形式被各段共用。闭包的好处是"改了就生效"，
 * 代价是**任何一段都无法单独测试或单独搬家**：它要的输入不是参数，而是整个函数体。
 *
 * 这里把可变状态收进一个显式对象 `LoopState`，把"循环提供的能力"（落库水位线、
 * 状态迁移、收尾）收进 `LoopRuntime`。于是每个阶段都变成
 * `(rt: LoopRuntime, 本轮输入) => AsyncGenerator<TaskEvent, 阶段结果>`：
 *
 * - 输入是参数，不是闭包，阶段可以脱离主循环单独构造；
 * - 产出仍是事件流，`yield*` 把事件原样转给消费端，背压与顺序都不变；
 * - 阶段之间只通过返回值交接，谁改了哪些状态一眼可见。
 *
 * **没有**把 `finish` / `moveTo` 搬进阶段的理由：它们是"循环的生命周期"，
 * 每个阶段都要用，属于运行时（rt）而不是某一段的业务。
 */

import type {
  BudgetUsage,
  ExecutionPlan,
  TaskEvent,
  TaskMode,
  ValidationReport,
} from "../../shared/contracts.js"
import type { TaskStatus } from "../../shared/contracts.js"
import type { ModelMessage } from "../../model/types.js"
import type { TaskAnchors } from "../../context/system-prompt.js"
import type { LoopDeps, LoopOptions, LoopOutcome } from "./index.js"
import type { EventSink } from "./events.js"
import type { ProgressGuard } from "../progress.js"
import type { Store } from "../../store/types.js"

/** `store.getTask()` 的返回值里，主循环实际用到的那几个字段。 */
export interface LoopTaskSnapshot {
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

/** 一轮循环里会被改写的东西。全部显式列出，避免再出现"某段偷偷改了它"。 */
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
  lastFailure: TaskAnchors["lastFailure"]
  /** 当前任务状态（阶段内写库后由 `moveTo` 同步）。 */
  currentStatus: TaskStatus
  /** 无进展守卫（按工具调用序列判断是否在原地打转）。 */
  progressGuard: ProgressGuard
  /** 全新任务（没有历史消息）为 true。 */
  isFreshTask: boolean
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
    subtype: LoopOutcome["subtype"],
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
export type StageResult = { kind: "continue" } | { kind: "finished"; outcome: LoopOutcome }
