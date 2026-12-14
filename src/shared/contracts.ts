/**
 * 跨模块共享的契约定义（类型 + Zod schema）。
 *
 * 这一层是 ADR-8 与 ADR-3 的落点：
 * - 工具入参过 Zod（不靠提示词约束）；
 * - 命令拆成 `executable` + `args[]` 两个字段，而不是一整段字符串
 *   （否则策略引擎只能对字符串做正则，`&&` 串联与引号转义都能绕过去）。
 *
 * 字段命名沿用 docs/ 里已定义的名字，不新造一套。
 */

import { z } from 'zod'
import type { JsonSchemaObject } from './json-schema'

/* ------------------------------------------------------------------ *
 * 基础枚举
 * ------------------------------------------------------------------ */

/** overview.md §1.2：任务模式，决定 Agent 能执行的动作范围。 */
export const TaskModeSchema = z.enum(['ask', 'plan', 'edit', 'autopilot'])
export type TaskMode = z.infer<typeof TaskModeSchema>

/** Output style changes response presentation, never tool or permission access. */
export const OUTPUT_STYLES = ['default', 'proactive', 'concise', 'explanatory', 'learning'] as const
export const OutputStyleSchema = z.enum(OUTPUT_STYLES)
export type OutputStyle = z.infer<typeof OutputStyleSchema>

/**
 * security.md §4.2：权限档位。与 TaskMode 是两个正交轴 ——
 * 模式决定"做不做"，档位决定"做的时候要不要问人"。
 */
export const PermissionModeSchema = z.enum([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
])
export type PermissionMode = z.infer<typeof PermissionModeSchema>

/** agent-loop.md §1：顶层状态机，14 态。 */
export const TASK_STATUSES = [
  'queued',
  'initializing',
  'exploring',
  'planning',
  'awaiting_approval',
  'executing',
  'validating',
  'repairing',
  'paused',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'expired',
] as const
export const TaskStatusSchema = z.enum(TASK_STATUSES)
export type TaskStatus = z.infer<typeof TaskStatusSchema>

export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'completed',
  'failed',
  'cancelled',
  'expired',
])

export function isTerminalStatus(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}

/** tools-and-extensions.md §2：风险标签。 */
export const ToolRiskSchema = z.enum(['read', 'workspace_write', 'command', 'external_side_effect'])
export type ToolRisk = z.infer<typeof ToolRiskSchema>

export const ToolIdempotencySchema = z.enum(['safe', 'keyed', 'non_idempotent'])
export type ToolIdempotency = z.infer<typeof ToolIdempotencySchema>

/**
 * 网络档位。
 *
 * - `none`：要求真正阻断出口。**只有具备内核级隔离的后端才能兑现**（Docker `--network none`）；
 *   受限子进程后端只能做"意图拦截"，见 `sandbox/index.ts` 的 `networkIntentGuard`。
 * - `package_registry` / `approved_domains`：允许特定出口（当前由策略层表达，沙箱不强制）。
 * - `inherit`：不承诺任何网络限制，继承宿主网络。受限子进程后端的默认档位。
 *
 * 之所以要有 `inherit`：默认值必须反映**实际防护能力**，而不是愿望。
 * 没有这一档时，"默认 none"等于让每个命令都声称自己被隔离了，而事实并非如此。
 */
export const NetworkProfileSchema = z.enum([
  'none',
  'package_registry',
  'approved_domains',
  'inherit',
])
export type NetworkProfile = z.infer<typeof NetworkProfileSchema>

/* ------------------------------------------------------------------ *
 * 命令请求（security.md §4）
 * ------------------------------------------------------------------ */

export const CommandRequestSchema = z.object({
  executable: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1),
  env: z.record(z.string(), z.string()).optional(),
  /** 默认与 `settings.limits.commandTimeoutMs` 对齐；省略时由 normalize 补齐。 */
  timeoutMs: z.number().int().positive().max(600_000).default(120_000),
  /**
   * 网络档位。**省略时由执行方按后端能力补齐**（见 `normalizeCommandRequest` 的 `defaults`）。
   * 这里不写死 `none`：那会让"默认不许联网"成为一句与后端能力无关的口号。
   */
  networkProfile: NetworkProfileSchema.optional(),
  reason: z.string().min(1),
})
/** 规范化后的请求：`normalizeCommandRequest` 保证 `networkProfile` 一定存在。 */
export type CommandRequest = z.infer<typeof CommandRequestSchema> & {
  networkProfile: NetworkProfile
}
/**
 * 调用方视角的命令请求：`args` / `networkProfile` 可省略。
 * 执行前一律经 `normalizeCommandRequest()` 补默认值，避免"改一个默认值要同步改三处"。
 */
export type CommandRequestInput = z.input<typeof CommandRequestSchema>

/**
 * 补全默认值并做一次结构校验。
 *
 * `defaults.networkProfile` 由**沙箱后端**决定（Docker → `none`，受限子进程 → `inherit`），
 * 调用方不该自己猜。都没有时回落到 `inherit`：不承诺隔离，总比声称隔离却不做要好。
 */
export function normalizeCommandRequest(
  input: CommandRequestInput,
  defaults: { networkProfile?: NetworkProfile } = {},
): CommandRequest {
  const parsed = CommandRequestSchema.parse(input)
  return {
    ...parsed,
    networkProfile: parsed.networkProfile ?? defaults.networkProfile ?? 'inherit',
  }
}

export const CommandResultSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  /** 输出是否被硬上限截断。 */
  truncated: z.boolean(),
  /** 总输出字节超过 kill 阈值时为 true（tools-and-extensions.md §2.5 的 5GB 规则）。 */
  outputLimitExceeded: z.boolean().default(false),
})
export type CommandResult = z.infer<typeof CommandResultSchema>

/**
 * 命令输出的一个增量片段（stdout / stderr 分开）。
 *
 * 与 `CommandResult` 的区别：这是**过程**（可能被截断、可能不完整、可能带 ANSI），
 * 结果则是执行结束后清洗过、受硬上限约束的终态。消费端不该把片段当成最终结果。
 */
export interface CommandOutputChunk {
  stream: 'stdout' | 'stderr'
  text: string
}

/* ------------------------------------------------------------------ *
 * 工具契约（tools-and-extensions.md §2 / §3 / §2.5）
 * ------------------------------------------------------------------ */

export const ToolErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
})
export type ToolError = z.infer<typeof ToolErrorSchema>

export const ToolArtifactSchema = z.object({
  kind: z.string(),
  uri: z.string(),
  sha256: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
})
export type ToolArtifact = z.infer<typeof ToolArtifactSchema>

export const ToolExecutionResultSchema = z.object({
  callId: z.string(),
  toolName: z.string(),
  status: z.enum(['succeeded', 'failed', 'timed_out', 'cancelled']),
  output: z.unknown().optional(),
  error: ToolErrorSchema.optional(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  /** observation 一律标注截断，让模型知道结果不完整。 */
  truncated: z.boolean().default(false),
  artifacts: z.array(ToolArtifactSchema).default([]),
  usage: z
    .object({
      inputTokens: z.number().nonnegative().optional(),
      outputTokens: z.number().nonnegative().optional(),
      costUsd: z.number().nonnegative().optional(),
    })
    .optional(),
})
export type ToolExecutionResult = z.infer<typeof ToolExecutionResultSchema>

/** 工具输入的硬阈值（tools-and-extensions.md §2.5）—— 契约的一部分，不是实现细节。 */
export interface ToolLimits {
  /** 单次返回的最大 token 数。 */
  maxOutputTokens: number
  /** 整读文件的字节硬顶。 */
  maxReadBytes: number
  /** 搜索结果条数上限，超过即要求收窄查询而非硬塞。 */
  maxSearchResults: number
}

export const DEFAULT_TOOL_LIMITS: ToolLimits = {
  maxOutputTokens: 25_000,
  maxReadBytes: 256 * 1024,
  maxSearchResults: 100,
}

/**
 * 一次文件改动的前后内容。
 *
 * 由写文件的工具上报给主循环，用来生成 `file.changed` 事件里的 diff。
 * **不进模型上下文**：几百行 diff 塞进 tool_result 是纯浪费 token，
 * 模型需要时应该重新读文件，而不是读自己刚写的内容。
 */
export interface FileChangeDetail {
  path: string
  before: string
  after: string
}

/** 工具执行的上下文：由运行时注入，工具不得自己造。 */
export interface ToolExecutionContext {
  callId: string
  taskId: string
  /** 授权工作区根（realpath 后的绝对路径）。 */
  workspaceRoot: string
  cwd: string
  signal: AbortSignal
  timeoutMs: number
  budgetTokens: number
  /** 执行有副作用的命令的命令运行器（sandbox 注入）。 */
  runCommand: (
    req: CommandRequestInput,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ) => Promise<CommandResult>
  /**
   * 长命令的增量输出回调。
   *
   * 工具只负责"把沙箱吐出的片段转给主循环"，不做节流、不做展示决策 ——
   * 节流与事件形状属于主循环（它知道事件要落库、知道多大的批量合适）。
   * 不提供时工具照常执行，只是拿不到实时输出。
   */
  onOutput?: (chunk: CommandOutputChunk) => void
  logger: ToolLogger
  /**
   * 记录本次调用读取了哪个文件（read-before-edit 的依据）。
   *
   * 第三个参数 `content` 不能省：已读表里还要存读取时的内容 hash，
   * 供补丁基准校验用。少了它，记录只能记下 mtime。
   */
  trackRead: (path: string, mtimeMs: number, content: string) => void
  /** 查询某文件是否已读、读取时的 mtime。 */
  readState: (path: string) => { read: boolean; mtimeMs?: number } | undefined
  /** 记录文件被本 Agent 修改，刷新 mtime 记录。 */
  trackWrite: (path: string) => void
  /** 大结果落盘（返回可回取的 URI）。 */
  persistArtifact: (content: string, kind: string) => Promise<{ uri: string; sha256: string }>
  /**
   * **当前任务**的编辑会话（read-before-edit 的唯一来源）。
   *
   * 必须是任务级的，不能是 runtime 级的：同一个 REPL 里连续跑两个任务时，
   * 任务 A 读过 `src/a.ts`、任务 B 没读就直接改 —— 若共用一张已读表，
   * 任务 B 会被误判为"已经读过"，read-before-edit 在第二个任务上直接失效。
   */
  editEngine: EditSession
  /**
   * 上报一次文件改动的**前后内容**，供主循环生成 diff 展示。
   *
   * 与 `trackWrite` 的分工：`trackWrite` 只记"改过这个路径"（用于已读表、
   * 变更范围守卫），拿不到内容；这里要的是内容，用来算 diff。
   * 不提供时工具照常写盘，只是终端看不到这次改动的 diff。
   */
  trackChange?: (change: FileChangeDetail) => void
}

/** 已读表的只读视图。 */
export interface ReadRecordView {
  mtimeMs: number
  hash: string
  readAt: number
}

export interface ReplaceEditRequest {
  path: string
  oldString: string
  newString: string
  allowMultiple?: boolean
  expectedMatches?: number
}

export interface EditOutcomeView {
  path: string
  /** 应用后的完整内容。 */
  content: string
  baseHash: string
  newHash: string
  matches: number
  additions: number
  deletions: number
}

/**
 * 编辑会话接口。
 *
 * 定义在 shared 而不是 patch，是因为**工具层**要拿它（`ToolExecutionContext`），
 * 而 shared 不能反向依赖 patch。实现类在 `patch/edit.ts`，用 `implements`
 * 强制两边签名同步，避免契约与实现各写一份形状。
 */
export interface EditSession {
  recordRead(absolutePath: string, mtimeMs: number, content: string): void
  recordWrite(absolutePath: string, content: string): Promise<void>
  readRecord(absolutePath: string): ReadRecordView | undefined
  hasRead(absolutePath: string): boolean
  readonly trackedFiles: string[]
  replace(input: ReplaceEditRequest): Promise<EditOutcomeView>
  writeWhole(
    absolutePath: string,
    content: string,
    options?: { maxBytes?: number },
  ): Promise<EditOutcomeView>
}

export interface ToolLogger {
  debug(event: string, data?: Record<string, unknown>): void
  info(event: string, data?: Record<string, unknown>): void
  warn(event: string, data?: Record<string, unknown>): void
  error(event: string, data?: Record<string, unknown>): void
}

export interface AgentTool<I = unknown> {
  name: string
  description: string
  /**
   * 入参 schema。第二个类型参数使用 `unknown`，允许字段带 `.default()` /
   * `.optional()`（此时输入类型与输出类型不同）。
   */
  inputSchema: z.ZodType<I, unknown>
  /**
   * 外部工具（MCP）的真实 JSON Schema。
   *
   * Zod 只负责把"入参是个对象"守住；外部 schema 才是下发给模型、并用于
   * 独立校验的那一份。不塞进 Zod 是因为外部 schema 可能包含 Zod 表达不了的
   * 组合（oneOf、$ref），硬转只会静默丢约束。
   */
  externalInputSchema?: JsonSchemaObject
  outputSchema?: z.ZodType
  risk: ToolRisk
  idempotency: ToolIdempotency
  timeoutMs: number
  limits?: Partial<ToolLimits>

  /** fail-closed 默认值：未显式声明时按 false 处理。 */
  isConcurrencySafe?: (input: I) => boolean
  isReadOnly?: boolean
  isDestructive?: boolean

  /** 延迟加载：只给名字不给 schema，靠 tool_search 按需激活。 */
  deferred?: boolean
  /**
   * 该工具会执行长命令、值得把增量输出流给用户（`command.run` / `test.run`）。
   *
   * 主循环只对声明了它的工具做"边执行边 flush 进度"：给每个工具都加一个
   * 200ms 定时器会让只读调用白等一个 tick，而它们的输出本来就是即时的。
   */
  streamsOutput?: boolean
  /** 是否在本轮启用（任务模式 / 功能开关）。 */
  isEnabled?: (ctx: { mode: TaskMode; permissionMode: PermissionMode }) => boolean
  /** 向系统提示词注入该工具的专属使用指南（内聚于工具，无需改全局渲染）。 */
  prompt?: () => string

  /**
   * 策略引擎需要结构化的判定输入（ADR-8：判定不读模型自然语言）。
   * 工具自己声明"这次调用涉及哪条命令 / 哪些路径 / 哪些域名"，
   * 引擎不做文本猜测，也就不存在被绕过的空间。
   */
  /**
   * 返回 `CommandRequestInput`（可选字段由 `normalizeCommandRequest()` 补齐），
   * 这样工具作者只需给出"这次要跑什么"，不必重复填写 networkProfile
   * 这类默认值 —— 默认值只在一处定义，不会因为漏填而漂移。
   */
  policyCommand?: (input: I) => CommandRequestInput | undefined
  policyPaths?: (input: I) => string[]
  policyDomains?: (input: I) => string[]

  /** 便宜的业务校验：在 Zod 之后、读盘之前跑。 */
  validate?: (input: I, ctx: ToolExecutionContext) => void | Promise<void>
  /** 工具自带的权限前置检查。 */
  checkPermissions?: (input: I, ctx: ToolExecutionContext) => boolean | Promise<boolean>

  execute(input: I, ctx: ToolExecutionContext): Promise<unknown>
}

/* ------------------------------------------------------------------ *
 * 模型决策（development-guide.md §4）
 * ------------------------------------------------------------------ */

export const FinalDecisionSchema = z.object({
  type: z.literal('final'),
  summary: z.string(),
})

export const ToolUseDecisionSchema = z.object({
  type: z.literal('tool_use'),
  callId: z.string(),
  toolName: z.string(),
  args: z.record(z.string(), z.unknown()),
})

export const AskDecisionSchema = z.object({
  type: z.literal('ask'),
  question: z.string(),
})

export const DecisionSchema = z.discriminatedUnion('type', [
  FinalDecisionSchema,
  ToolUseDecisionSchema,
  AskDecisionSchema,
])
export type Decision = z.infer<typeof DecisionSchema>
export type ToolUseDecision = z.infer<typeof ToolUseDecisionSchema>

/* ------------------------------------------------------------------ *
 * 事件（data-and-events.md §1）
 * ------------------------------------------------------------------ */

/**
 * 事件类型白名单。
 *
 * 这里只列**真的会 emit** 的类型：契约是系统对外的承诺，列出永远发不出来的
 * 事件等于给消费端一个假的接口。
 *
 * `agent.message_delta` 在流式落地后重新加回：`capabilities.streaming === true`
 * 的后端走 `gateway.stream()`，主循环把文本增量按阈值合并成该事件
 * （payload `{ turn, text }`）。注意它是**合并后的增量**，不是逐 token ——
 * 事件要落库，逐 token 会把事件表撑爆。
 *
 * `tool.progress` 同理，按 `PROGRESS_TICK_MS` 节流：长命令（构建、测试）在执行
 * 期间每 200ms 最多一条，payload `{ callId, tool, stream, text }`。
 * 它描述的是"命令正在往外打什么"，不是工具结果 —— 结果仍然只走 `tool.completed`。
 */
export const TASK_EVENT_TYPES = [
  'task.status_changed',
  'task.plan_ready',
  /** 计划修订（v2 及以后）：步骤状态变了，是同一份计划的新版本，不是新计划。 */
  'task.plan_updated',
  'tool.started',
  'tool.progress',
  'tool.completed',
  /** data-and-events.md §1.2：模型流式输出的合并增量。 */
  'agent.message_delta',
  'approval.required',
  'approval.decided',
  /** 审批在无人处理的情况下过期：与"被拒绝"不同，它是超时而不是人的决定。 */
  'approval.expired',
  'file.changed',
  'validation.started',
  'validation.completed',
  'checkpoint.created',
  'task.warning',
  'task.completed',
  'task.failed',
  'task.cancelled',
  /** data-and-events.md §1.3 ②：每次模型退避重试都是一条独立事件，供恢复时判断退避时长。 */
  'retry.api',
] as const
export const TaskEventTypeSchema = z.enum(TASK_EVENT_TYPES)
export type TaskEventType = z.infer<typeof TaskEventTypeSchema>

export interface TaskEvent<T = unknown> {
  eventId: string
  taskId: string
  seq: number
  type: string
  timestamp: string
  payload: T
  /**
   * 谁发起我：主会话为 null，子代理指向派生它的 tool_use_id（data-and-events.md §1.2）。
   *
   * 必填且可为 null，而不是可选：事件落库后这一列永远有值（NULL 表示主会话），
   * 用 `string | null` 表达能避免"缺失"与"空值"两种状态在消费端被混为一谈。
   */
  parentCallId: string | null
}

export const TaskEventSchema: z.ZodType<TaskEvent> = z.object({
  eventId: z.string(),
  taskId: z.string(),
  seq: z.number().int().nonnegative(),
  type: z.string(),
  timestamp: z.string(),
  payload: z.unknown(),
  parentCallId: z.string().nullable(),
})

/**
 * 计划事件的载荷（`task.plan_ready` / `task.plan_updated` 共用）。
 *
 * `plan` 保留完整计划原文：事件流是审计事实，消费端现在只读计数，
 * 但事后要回答"提交时计划长什么样"只能靠它。
 */
export interface PlanEventPayload {
  revision: number
  steps: number
  done: number
  blocked: number
  plan: unknown
  /** 人可读的计划文件路径；没写文件时为 null。 */
  planFilePath: string | null
}

/**
 * `task.warning` 的载荷。
 *
 * 以 `reason` 区分：同一个事件类型承载多种"任务能继续、但需要人知道"的情况，
 * 分开定义后消费端 switch reason 才能收窄到具体字段。新增 reason 必须在这里
 * 登记，否则发送端编译不过 —— 这正是这条契约存在的意义。
 */
export type TaskWarningPayload =
  | {
      reason: 'context_compacted'
      beforeTokens: number
      afterTokens: number
      folded: number
      summarized: boolean
      summaryChars?: number
    }
  | { reason: 'no_progress' | 'no_progress_compressed'; diagnosis: string }
  | { reason: 'clarification_required'; question: string }
  | { reason: 'cancelled'; message: string }
  | { reason: 'output_truncated'; attempt: number; limit: number }
  | {
      reason: 'stream_interrupted'
      message: string
      recoveredToolCalls: number
      recoveriesLeft: number
    }
  | { reason: 'denial_limit_reached'; message: string; denials: number }
  | { reason: 'validation_failed'; attempt: number; limit: number; diagnosis: string }
  | { reason: 'pause_ignored' | 'cancel_ignored'; status: TaskStatus; detail: string }

/** 模型退避重试（`retry.api`）的载荷，字段与 `ModelGateway` 的 `RetryEvent` 一致。 */
export interface RetryEventPayload {
  attempt: number
  maxRetries: number
  retryDelayMs: number
  errorStatus?: number
  error: string
}

/**
 * 每类事件的载荷契约。
 *
 * 这张表是事件流唯一的载荷定义：`EventSink.emit` 用它约束发送端，
 * CLI / TUI / 审计端用它收窄读取端。之前 `payload` 只有 `unknown`，
 * 发送端写错字段名、读取端读不存在的字段都不会被发现 —— 只能靠
 * "这条分支永远走不到"来掩盖（`retry.api` 就因此错过一次字段改名）。
 */
export interface TaskEventPayloads {
  'task.status_changed': {
    from?: TaskStatus | null
    to: TaskStatus
    subtype?: string
    reason?: string
    openCalls?: number
    unknownOutcomes?: string[]
  }
  'task.plan_ready': PlanEventPayload
  'task.plan_updated': PlanEventPayload
  'tool.started': { callId: string; tool: string; risk: ToolRisk }
  'tool.progress': CommandOutputChunk & { callId: string; tool: string }
  'tool.completed': {
    callId: string
    tool: string
    status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
    durationMs: number
    errorCode?: string
    truncated: boolean
  }
  'agent.message_delta': { turn: number; text: string }
  'approval.required': {
    approvalId: string
    tool: string
    parameterHash: string
    reason: string
  }
  'approval.decided': {
    approvalId: string
    tool: string
    decision: string
    by: string
    parameterHash: string
  }
  'approval.expired': { approvalId: string; tool: string; expiresAt: string }
  'file.changed': {
    path: string
    /** 新增 / 删除行数；由 `patch/diff.ts` 统计，缺失表示发送端没算（老记录）。 */
    additions?: number
    deletions?: number
    /**
     * 有界的 unified diff 文本，供终端渲染。
     *
     * 刻意**不**放完整 diff：事件表不是日志仓库。主循环按行数与字符数双重上限
     * 截断后写入（见 `formatUnifiedDiffBounded`），完整改动仍在检查点与磁盘上。
     */
    diff?: string
  }
  'validation.started': { checks: string[] }
  'validation.completed': { status: ValidationReport['status']; checks: number }
  'checkpoint.created': { checkpointId: string; version: number }
  'task.warning': TaskWarningPayload
  'task.completed': {
    subtype: string
    summary?: string
    validationStatus: ValidationReport['status'] | 'not_run'
    changedFiles: string[]
    turns: number
    permissionDenials: Array<{ toolName: string; reason: string }>
  }
  'task.failed': { code: string; message: string; diagnosis?: string }
  'task.cancelled': { reason: string; phase?: 'requested' }
  'retry.api': RetryEventPayload
}

/** 某个事件类型的载荷类型。 */
export type TaskEventPayload<K extends TaskEventType> = TaskEventPayloads[K]

/** 带类型载荷的事件视图，供读取端在收窄 `type` 后直接使用。 */
export type TypedTaskEvent = {
  [K in TaskEventType]: Omit<TaskEvent<TaskEventPayloads[K]>, 'type'> & { type: K }
}[TaskEventType]

/* ------------------------------------------------------------------ *
 * 权限判定（security.md §4.2）
 * ------------------------------------------------------------------ */

export type PolicyEffect = 'allow' | 'ask' | 'deny'

export interface PolicyDecision {
  effect: PolicyEffect
  reason: string
  /** 命中的规则原文，便于审计与"为什么这么判"的回归测试。 */
  matchedRule?: string
  /** 命中 bypass-immune 时为 true：即使 bypassPermissions 也拦。 */
  bypassImmune?: boolean
  timeoutMs: number
  networkProfile: NetworkProfile
  /** 需要审批时与参数绑定，防止批准后偷偷改参数。 */
  parameterHash?: string
}

/* ------------------------------------------------------------------ *
 * 计划与验证（verification-and-multiagent.md §1）
 * ------------------------------------------------------------------ */

/**
 * 计划步骤。
 *
 * 带了 `status`，所以计划不只是"提交时的一张纸"，而是一份**可被持续更新的
 * 执行状态**：模型在推进过程中把步骤标成 done / blocked，下一次提交即为修订。
 * 状态由模型显式维护（像 todo 清单），不做"按改动文件猜完成度"的推断 ——
 * 猜错比不猜更糟：它会让计划显示 100% 完成，而任务其实没做完。
 */
export const ExecutionPlanStepSchema = z.object({
  id: z.string(),
  objective: z.string(),
  filesLikelyAffected: z.array(z.string()).default([]),
  toolsAllowed: z.array(z.string()).default([]),
  dependencies: z.array(z.string()).default([]),
  doneWhen: z.array(z.string()).default([]),
  risk: z.enum(['low', 'medium', 'high']).default('low'),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked']).default('pending'),
  /** 为什么卡住 / 为什么算完成；给下一轮和交付报告看，不参与校验。 */
  note: z.string().optional(),
})

export const ExecutionPlanSchema = z.object({
  summary: z.string(),
  assumptions: z.array(z.string()).default([]),
  steps: z.array(ExecutionPlanStepSchema).min(1),
  validation: z
    .array(
      z.object({
        command: z.array(z.string()).min(1),
        purpose: z.string(),
        required: z.boolean().default(true),
      }),
    )
    .default([]),
  requiresApproval: z.boolean().default(false),
  /**
   * 修订号：由 runtime 计算并回写（模型传什么都会被覆盖）。
   * 放在计划体内而不是单独一列，是为了随检查点一起持久化 —— `--resume` 之后
   * 修订号接着数，不会又变回 v1。
   */
  revision: z.number().int().nonnegative().default(0),
})
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>
export type ExecutionPlanStep = z.infer<typeof ExecutionPlanStepSchema>

export const ValidationReportSchema = z.object({
  status: z.enum(['passed', 'failed', 'partial', 'not_run']),
  checks: z.array(
    z.object({
      id: z.string(),
      command: z.array(z.string()),
      status: z.enum(['passed', 'failed', 'skipped', 'blocked']),
      exitCode: z.number().int().optional(),
      durationMs: z.number().int().nonnegative().optional(),
      summary: z.string(),
      artifactUri: z.string().optional(),
    }),
  ),
  acceptance: z.array(
    z.object({
      criterionId: z.string(),
      status: z.enum(['verified', 'not_verified', 'failed']),
      evidence: z.array(z.string()).optional(),
    }),
  ),
})
export type ValidationReport = z.infer<typeof ValidationReportSchema>

/* ------------------------------------------------------------------ *
 * 预算（agent-loop.md §6）
 * ------------------------------------------------------------------ */

export const BudgetSchema = z.object({
  maxRounds: z.number().int().positive().default(30),
  maxToolCalls: z.number().int().positive().default(200),
  maxCostUsd: z.number().nonnegative().default(2),
  maxWallClockMs: z
    .number()
    .int()
    .positive()
    .default(30 * 60_000),
  maxInputTokens: z.number().int().nonnegative().default(2_000_000),
  maxRepairRounds: z.number().int().nonnegative().default(3),
  /** 连续无进展轮次上限，超过即停。 */
  maxNoProgressRounds: z.number().int().nonnegative().default(3),
})
export type Budget = z.infer<typeof BudgetSchema>

/**
 * 预算默认值：**从 schema 解析空对象得到**，而不是另抄一份常量。
 * 这样"配置层的默认值"和"运行期的默认值"永远是同一份，
 * 不会出现改了 schema 忘了改常量、两边悄悄漂移的情况。
 */
export const DEFAULT_BUDGET: Budget = BudgetSchema.parse({})

export interface BudgetUsage {
  rounds: number
  toolCalls: number
  costUsd: number
  inputTokens: number
  outputTokens: number
  startedAt: number
  repairRounds: number
}

/**
 * 预算用量零值。放在契约层而不是 runtime 层：store（L5）读回一行任务时
 * 也要造这个零值做兜底，若放 runtime（L3）就会形成 store → runtime 的反向依赖。
 */
export function createUsage(now: number = Date.now()): BudgetUsage {
  return {
    rounds: 0,
    toolCalls: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    startedAt: now,
    repairRounds: 0,
  }
}

/* ------------------------------------------------------------------ *
 * 仓库画像（context-engineering.md §2）
 * ------------------------------------------------------------------ */

export const RepoProfileSchema = z.object({
  repoId: z.string(),
  rootPath: z.string(),
  git: z.object({
    branch: z.string(),
    baseCommit: z.string(),
    dirty: z.boolean(),
  }),
  languages: z.array(z.string()).default([]),
  packageManagers: z.array(z.string()).default([]),
  frameworks: z.array(z.string()).default([]),
  monorepo: z.boolean().default(false),
  packages: z
    .array(
      z.object({ name: z.string(), path: z.string(), scripts: z.record(z.string(), z.string()) }),
    )
    .default([]),
  checks: z
    .array(z.object({ id: z.string(), command: z.array(z.string()), confidence: z.number() }))
    .default([]),
  ruleFiles: z.array(z.object({ path: z.string(), sha256: z.string() })).default([]),
  indexVersion: z.string(),
})
export type RepoProfile = z.infer<typeof RepoProfileSchema>
