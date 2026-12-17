/**
 * 任务驱动器（ADR-10：CLI 与 Agent SDK 共用同一 runtime 内核）。
 *
 * 主循环遇到审批就交还控制权（agent-loop.md §2.2），所以需要驱动器负责
 * 审批后恢复并继续跑，直到终态。续跑逻辑放在内核里，CLI 与 SDK 对"何时算跑完、
 * 退出码是几"的判断才不会分叉。
 *
 * 驱动器只转发事件，并在审批点决定批、拒还是不再问。渲染和输出格式属于前端。
 */

import type { BudgetUsage, TaskEvent } from '../shared/contracts'
import { AppError } from '../shared/errors'
import { isRecord, stringField } from '../shared/guards'
import type { MetricSnapshot } from '../observability/logger'
import type { ValidationCheck } from '../validation/runner'
import type { LoopOutcome } from './loop/index'
import type { AgentRuntime } from './runtime'

/** 退出码（usage.md §4 / agent-loop.md §6.3）：0 成功、1 失败、2 被人打断或挡住。 */
export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_BLOCKED = 2

export interface PendingApproval {
  approvalId: string
  tool: string
  parameterHash: string
  reason: string
}

export interface ApprovalResolution {
  decision: 'allowed' | 'denied'
  /** true 表示本会话内对相同参数放行。只在本进程有效，不写回配置（security.md §4.4）。 */
  sessionScope?: boolean
  /** 决策人，进审计事件。 */
  by?: string
}

export type ApprovalResolver = (
  request: PendingApproval,
  signal?: AbortSignal,
) => Promise<ApprovalResolution>

export interface DriveOptions {
  signal?: AbortSignal
  onEvent?: (event: TaskEvent) => unknown
  /** 审批求解器。不传或返回 denied 都停在审批点（fail-closed），退出码为 2。 */
  resolveApproval?: ApprovalResolver
  /** 连续审批轮次上限，防止反复审批的死循环。到顶后停在当前审批点，退出码为 2。 */
  maxApprovalRounds?: number
  validationChecks?: readonly ValidationCheck[]
  compactionEnabled?: boolean
  /** `--bare`：不加载仓库规则文件。 */
  skipProjectRules?: boolean
}

export interface DriveResult {
  exitCode: number
  outcome?: LoopOutcome
  /** 仍未决的审批，说明任务卡在审批点。 */
  pendingApproval?: PendingApproval
  durationMs: number
  usage?: BudgetUsage
  metrics: MetricSnapshot
}

export function exitCodeFor(outcome: LoopOutcome | undefined, unresolved: boolean): number {
  if (!outcome) return EXIT_ERROR
  if (unresolved) return EXIT_BLOCKED
  switch (outcome.subtype) {
    case 'success':
      return EXIT_OK
    // 取消和被审批挡住都是人介入的结果，与真失败分开
    case 'cancelled':
    case 'approval_required':
      return EXIT_BLOCKED
    // 失败类子类型逐个列出，新增 subtype 时这里会编译报错，需要决定退出码。
    case 'error_during_execution':
    case 'error_max_budget_usd':
    case 'error_max_turns':
    case 'error_no_progress':
      return EXIT_ERROR
    default:
      return EXIT_ERROR
  }
}

/** 把任务从当前状态驱动到终态，或停在审批点。 */
export async function driveTask(
  runtime: AgentRuntime,
  taskId: string,
  options: DriveOptions = {},
): Promise<DriveResult> {
  const startedAt = Date.now()
  const maxApprovalRounds = options.maxApprovalRounds ?? 20
  let approvalRounds = 0
  let outcome: LoopOutcome | undefined
  let pendingApproval: PendingApproval | undefined

  for (;;) {
    // 分两步写：`})` 后紧跟 `[Symbol.asyncIterator]()` 会触发 no-unexpected-multiline。
    const generator = runtime.run(taskId, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.validationChecks ? { validationChecks: options.validationChecks } : {}),
      ...(options.compactionEnabled !== undefined
        ? { compactionEnabled: options.compactionEnabled }
        : {}),
      ...(options.skipProjectRules ? { skipProjectRules: true } : {}),
    })
    const iterator = generator[Symbol.asyncIterator]()

    pendingApproval = undefined

    // 手动迭代：for await 会丢掉生成器的返回值（LoopOutcome）。
    let step = await iterator.next()
    while (!step.done) {
      const event = step.value
      await options.onEvent?.(event)
      if (event.type === 'approval.required') {
        pendingApproval = toPendingApproval(event)
      }
      step = await iterator.next()
    }
    outcome = step.value

    if (!pendingApproval) break

    if (approvalRounds >= maxApprovalRounds) break
    approvalRounds += 1

    const resolver = options.resolveApproval
    if (!resolver) break
    const approval = pendingApproval

    // 等审批的时间要计入指标，否则报告里分不清耗在模型还是耗在人上。
    const stopTimer = runtime.metrics.startTimer('approval.blocked_ms')
    let resolution: ApprovalResolution | undefined
    try {
      if (options.signal?.aborted) break
      if (options.signal) {
        resolution = await new Promise<ApprovalResolution | undefined>((resolve, reject) => {
          const signal = options.signal
          const onAbort = (): void => {
            signal?.removeEventListener('abort', onAbort)
            resolve(undefined)
          }
          signal.addEventListener('abort', onAbort, { once: true })
          resolver(approval, signal)
            .then((value) => resolve(value))
            .catch(reject)
            .finally(() => signal.removeEventListener('abort', onAbort))
          if (signal.aborted) onAbort()
        })
      } else {
        resolution = await resolver(pendingApproval)
      }
    } finally {
      stopTimer()
    }
    // Cancellation wins a race with a late approval: never persist a late "allow".
    if (!resolution || options.signal?.aborted) break
    const by = resolution.by ?? 'user'
    if (resolution.decision !== 'allowed') {
      await runtime.decideApproval(pendingApproval.approvalId, 'denied', by)
      break
    }
    // 批准 → 会话放行表记账（runtime 内部完成）→ 从检查点恢复继续跑
    const recorded = await runtime.decideApproval(pendingApproval.approvalId, 'allowed', by)
    // 过期时不恢复：动作还没执行，会话放行也没生效，停在审批点等用户重新发起。
    if (recorded === 'expired') break
    await runtime.resume(taskId)
    void resolution.sessionScope
  }

  const state = await runtime.store.getTask(taskId)
  return {
    exitCode: exitCodeFor(outcome, pendingApproval !== undefined),
    ...(outcome ? { outcome } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    durationMs: Date.now() - startedAt,
    ...(state ? { usage: state.usage } : {}),
    metrics: runtime.metrics.snapshot(),
  }
}

function toPendingApproval(event: TaskEvent): PendingApproval {
  // 审批事件只有一个发送方（`loop/tools.ts`），载荷形状由契约固定。
  // 逐字段取值，契约变动时直接报错，不把 `undefined` 当审批参数带出去。
  const payload = event.payload
  if (!isRecord(payload)) {
    throw new AppError('INTERNAL_ERROR', '审批事件载荷不是对象')
  }
  const approvalId = stringField(payload, 'approvalId')
  const tool = stringField(payload, 'tool')
  const parameterHash = stringField(payload, 'parameterHash')
  const reason = stringField(payload, 'reason')
  if (
    approvalId === undefined ||
    tool === undefined ||
    parameterHash === undefined ||
    reason === undefined
  ) {
    throw new AppError('INTERNAL_ERROR', '审批事件载荷字段缺失')
  }
  return { approvalId, tool, parameterHash, reason }
}
