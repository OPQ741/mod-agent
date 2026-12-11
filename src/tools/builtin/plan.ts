/**
 * 规划模式工具与延迟加载检索（agent-loop.md §3.2 / tools-and-extensions.md §2.3）。
 *
 * `enter_plan_mode` / `exit_plan_mode` 的典型特征是**不常用**，所以打 `deferred`
 * 标记：平时不占 schema，需要时由 `tool_search` 激活。工具越多，下发的 schema 越占
 * token，模型挑错工具的概率也越大。
 */

import { z } from 'zod'
import type { AgentTool, ToolExecutionContext } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import { ExecutionPlanSchema, type ExecutionPlan } from '../../shared/contracts'

/** 规划模式控制器：由 runtime 提供，工具本身不持有状态。 */
export interface PlanController {
  /**
   * 进入计划模式。
   *
   * `taskId` 不是可选的装饰：计划模式是**任务级**状态。同一个 Runtime 可能
   * 被 SDK / 调度器同时跑多个任务，用 runtime 级布尔值会让任务 A 一进计划模式，
   * 任务 B 的下一次请求也变成只读 —— 一个任务的状态污染另一个任务。
   */
  enter(taskId: string): Promise<{ active: true; planFilePath: string }>
  /**
   * 提交计划。
   *
   * 两种入口走同一个方法：
   * - 计划模式里提交 → 离开计划模式，成为本任务的计划；
   * - 已有计划时再提交 → **修订**（步骤状态推进 / 范围调整），不需要重新进计划模式。
   *   没有计划也没进计划模式时提交会被拒绝：那不是"执行中更新"，是想绕过计划环节。
   */
  submit(plan: ExecutionPlan, taskId: string): Promise<SubmittedPlan>
  isActive(taskId: string): boolean
  /** 本任务是否已经有一份计划（决定"提交"是首次还是修订）。 */
  hasPlan(taskId: string): boolean
}

/** 提交结果。`status` 区分"首次提交"与"修订"，事件消费端按它选 `plan_ready` / `plan_updated`。 */
export interface SubmittedPlan {
  status: 'submitted' | 'revised'
  /** 修订号；首次提交为 1。 */
  revision: number
  steps: number
  done: number
  /** runtime 归一化后的计划（revision 已回写），主循环用它更新 `s.activePlan`。 */
  plan: ExecutionPlan
  planFilePath: string
}

/** 步骤进度：done/total，加上阻塞数。锚点与事件共用同一种算法。 */
export function planProgress(plan: ExecutionPlan): {
  steps: number
  done: number
  blocked: number
} {
  let done = 0
  let blocked = 0
  for (const step of plan.steps) {
    if (step.status === 'done') done += 1
    else if (step.status === 'blocked') blocked += 1
  }
  return { steps: plan.steps.length, done, blocked }
}

/* ------------------------------------------------------------------ *
 * plan.enter
 * ------------------------------------------------------------------ */

const EnterPlanModeInputSchema = z.object({
  reason: z.string().min(1, 'explain why planning is needed'),
})
export type EnterPlanModeInput = z.infer<typeof EnterPlanModeInputSchema>

export function createEnterPlanModeTool(controller: PlanController): AgentTool<EnterPlanModeInput> {
  return {
    name: 'plan.enter_plan_mode',
    description:
      'Enter plan mode: write and command tools are removed from your tool list for the next turn (not merely discouraged), so you can only read and search. Use this before a multi-file change. Submit the plan with plan.exit_plan_mode.',
    inputSchema: EnterPlanModeInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 5_000,
    deferred: true,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input, ctx: ToolExecutionContext) {
      const entered = await controller.enter(ctx.taskId)
      return {
        active: true,
        reason: input.reason,
        planFilePath: entered.planFilePath,
        note:
          'Plan mode is active. From your next turn on, write and command tools are not registered — ' +
          'you cannot request them. Read and search freely, then submit the plan via plan.exit_plan_mode.',
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * plan.exit_plan_mode
 * ------------------------------------------------------------------ */

const ExitPlanModeInputSchema = z.object({
  plan: ExecutionPlanSchema,
})
export type ExitPlanModeInput = z.infer<typeof ExitPlanModeInputSchema>

export function createExitPlanModeTool(controller: PlanController): AgentTool<ExitPlanModeInput> {
  return {
    name: 'plan.exit_plan_mode',
    description:
      'Submit the structured plan (steps with ids, dependencies, and per-step status) and leave plan mode. ' +
      'Call it again later to revise the active plan: flip steps to done/blocked as you progress, ' +
      'or adjust scope. Each revision is recorded as a task.plan_updated event.',
    inputSchema: ExitPlanModeInputSchema,
    risk: 'read',
    idempotency: 'keyed',
    timeoutMs: 10_000,
    deferred: true,
    isReadOnly: true,
    isConcurrencySafe: () => false,
    validate(input, ctx) {
      /**
       * 不在计划模式也允许提交，但仅限"已有计划"的修订 —— 否则 `exit_plan_mode`
       * 就成了绕过计划模式的快捷方式：不读代码、直接交计划、立刻拿到写权限。
       */
      if (!controller.isActive(ctx.taskId) && !controller.hasPlan(ctx.taskId)) {
        throw new AppError(
          'INVALID_INPUT',
          'Not in plan mode and this task has no plan yet. Enter plan mode first (plan.enter_plan_mode).',
        )
      }
      const ids = new Set<string>()
      for (const step of input.plan.steps) {
        if (ids.has(step.id)) {
          throw new AppError('INVALID_INPUT', `Duplicate step id: ${step.id}`)
        }
        ids.add(step.id)
      }
      const dependencies = new Map<string, string[]>()
      for (const step of input.plan.steps) {
        for (const dependency of step.dependencies) {
          if (!ids.has(dependency)) {
            throw new AppError(
              'INVALID_INPUT',
              `Step "${step.id}" depends on unknown step "${dependency}"`,
            )
          }
        }
        dependencies.set(step.id, [...step.dependencies])
      }
      // 依赖成环的计划永远跑不到"全部完成"：现在拦住，比执行到一半发现强
      const cycle = findDependencyCycle(dependencies)
      if (cycle) {
        throw new AppError('INVALID_INPUT', `Dependency cycle: ${cycle.join(' -> ')}`)
      }
    },
    async execute(input, ctx: ToolExecutionContext) {
      const submitted = await controller.submit(input.plan, ctx.taskId)
      const progress = planProgress(submitted.plan)
      return {
        status: submitted.status,
        revision: submitted.revision,
        steps: submitted.steps,
        done: progress.done,
        blocked: progress.blocked,
        plan: submitted.plan,
        planFilePath: submitted.planFilePath,
        note:
          submitted.status === 'revised'
            ? `Plan revised (v${submitted.revision}). ${progress.done}/${progress.steps} steps done. Call it again when the picture changes.`
            : 'Plan submitted and recorded. Plan mode is off; write tools are available again.',
      }
    },
  }
}

/** 找一条依赖环（DFS 回溯），无环返回 undefined。 */
function findDependencyCycle(graph: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const visited = new Set<string>()
  const stack: string[] = []
  const onStack = new Set<string>()

  const visit = (node: string): string[] | undefined => {
    if (onStack.has(node)) {
      const start = stack.indexOf(node)
      return [...stack.slice(start), node]
    }
    if (visited.has(node)) return undefined
    visited.add(node)
    onStack.add(node)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const cycle = visit(next)
      if (cycle) return cycle
    }
    stack.pop()
    onStack.delete(node)
    return undefined
  }

  for (const node of graph.keys()) {
    const cycle = visit(node)
    if (cycle) return cycle
  }
  return undefined
}

/* ------------------------------------------------------------------ *
 * tool_search（延迟加载激活）
 * ------------------------------------------------------------------ */

const ToolSearchInputSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().positive().max(20).default(5),
})
export type ToolSearchInput = z.infer<typeof ToolSearchInputSchema>

export interface DeferredToolEntry {
  name: string
  description: string
  keywords: string[]
}

export function createToolSearchTool(options: {
  /** 列出所有延迟加载工具。 */
  listDeferred: () => DeferredToolEntry[]
  /**
   * 激活命中的工具名，下一轮请求才带上完整 schema。
   *
   * 激活同样是**任务级**状态：任务 A 为了做计划激活了 `plan.*`，
   * 任务 B 的工具表不该因此多出这两个 schema —— 延迟加载的意义是
   * 按当前任务的需要控制上下文体积，不是全局开一次就永远开着。
   */
  activate: (names: string[], taskId: string) => void
}): AgentTool<ToolSearchInput> {
  return {
    name: 'tool_search',
    description:
      'Find and activate deferred tools by keyword. Deferred tools are not in your tool list yet; matched tools become available in your NEXT turn with their full input schema.',
    inputSchema: ToolSearchInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 5_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input, ctx: ToolExecutionContext) {
      const query = input.query.toLowerCase()
      const scored = options
        .listDeferred()
        .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, input.limit)

      if (scored.length === 0) {
        return {
          query: input.query,
          activated: [],
          note: 'No deferred tool matched. Try different keywords.',
        }
      }

      const names = scored.map((item) => item.entry.name)
      options.activate(names, ctx.taskId)
      return {
        query: input.query,
        activated: names,
        tools: scored.map((item) => ({
          name: item.entry.name,
          description: item.entry.description,
        })),
        note: `Activated ${names.length} tool(s). Their schemas will be included in your next request.`,
      }
    },
  }
}

function scoreEntry(entry: DeferredToolEntry, query: string): number {
  const terms = query.split(/\s+/).filter((t) => t.length > 0)
  let score = 0
  for (const term of terms) {
    if (entry.name.toLowerCase().includes(term)) score += 5
    if (entry.keywords.some((k) => k.toLowerCase().includes(term))) score += 3
    if (entry.description.toLowerCase().includes(term)) score += 1
  }
  return score
}
