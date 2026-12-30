/**
 * 跨模块共享的契约定义（类型 + Zod schema）。
 *
 * 工具入参一律过 Zod。命令拆成 `executable` + `args[]`，不用整段字符串，
 * 否则策略引擎只能对字符串做正则，`&&` 串联和引号转义都能绕过去（ADR-8、ADR-3）。
 * 字段命名沿用 docs/ 里已有的名字。
 */

import { z } from 'zod'
import type { JsonSchemaObject } from './json-schema'

/* ------------------------------------------------------------------ *
 * 基础枚举
 * ------------------------------------------------------------------ */

/** overview.md §1.2：任务模式，决定 Agent 能执行的动作范围。 */
export const TaskModeSchema = z.enum(['ask', 'plan', 'edit', 'autopilot'])
export type TaskMode = z.infer<typeof TaskModeSchema>

/** 输出风格只影响回复的呈现，不影响工具和权限。 */
export const OUTPUT_STYLES = ['default', 'proactive', 'concise', 'explanatory', 'learning'] as const
export const OutputStyleSchema = z.enum(OUTPUT_STYLES)
export type OutputStyle = z.infer<typeof OutputStyleSchema>

/** 终端主题名；具体 token 表见 `src/cli/ui/shared/theme.ts`，两者共用一个名字清单。 */
export const UI_THEMES = ['default', 'high-contrast', 'mono'] as const
export const UiThemeSchema = z.enum(UI_THEMES)
export type UiTheme = z.infer<typeof UiThemeSchema>

/**
 * security.md §4.2：权限档位。与 TaskMode 相互独立：
 * 模式决定能不能做，档位决定做的时候要不要问人。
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
 * - `none`：要求真正阻断出口。只有内核级隔离的后端能做到（Docker `--network none`），
 *   受限子进程后端只能做意图拦截，见 `sandbox/index.ts` 的 `networkIntentGuard`。
 * - `package_registry` / `approved_domains`：允许特定出口，目前只由策略层表达，沙箱不强制。
 * - `inherit`：不做任何网络限制，继承宿主网络，是受限子进程后端的默认档位。
 *
 * 需要 `inherit` 是因为默认值得反映实际防护能力。若默认是 `none`，
 * 没有网络隔离的后端也会声称命令被隔离了。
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
  /** 网络档位。省略时由执行方按后端能力补齐（见 `normalizeCommandRequest` 的 `defaults`），不在这里写死。 */
  networkProfile: NetworkProfileSchema.optional(),
  reason: z.string().min(1),
})
/** 规范化后的请求：`normalizeCommandRequest` 保证 `networkProfile` 一定存在。 */
export type CommandRequest = z.infer<typeof CommandRequestSchema> & {
  networkProfile: NetworkProfile
}
/** 调用方传入的命令请求，`args` / `networkProfile` 可省略，执行前统一经 `normalizeCommandRequest()` 补默认值。 */
export type CommandRequestInput = z.input<typeof CommandRequestSchema>

/**
 * 补全默认值并做一次结构校验。
 *
 * `defaults.networkProfile` 由沙箱后端决定（Docker 为 `none`，受限子进程为 `inherit`）。
 * 两边都没给时回落到 `inherit`，不声称隔离。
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
 * 与 `CommandResult` 不同，片段是执行过程中的输出，可能被截断、不完整或带 ANSI。
 * 最终结果以 `CommandResult` 为准。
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

/** 工具输入的硬阈值（tools-and-extensions.md §2.5）。 */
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
 * 不进模型上下文，几百行 diff 放进 tool_result 只会浪费 token。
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
   * 工具只把沙箱的输出片段转给主循环，节流和事件形状由主循环决定。
   * 不提供时工具照常执行，只是没有实时输出。
   */
  onOutput?: (chunk: CommandOutputChunk) => void
  logger: ToolLogger
  /**
   * 记录本次调用读取了哪个文件（read-before-edit 的依据）。
   * `content` 用来算读取时的内容 hash，补丁基准校验要用。
   */
  trackRead: (path: string, mtimeMs: number, content: string) => void
  /** 查询某文件是否已读、读取时的 mtime。 */
  readState: (path: string) => { read: boolean; mtimeMs?: number } | undefined
  /** 记录文件被本 Agent 修改，刷新 mtime 记录。 */
  trackWrite: (path: string) => void
  /** 大结果落盘（返回可回取的 URI）。 */
  persistArtifact: (content: string, kind: string) => Promise<{ uri: string; sha256: string }>
  /**
   * 当前任务的编辑会话，read-before-edit 以它为准。
   *
   * 必须按任务隔离，不能挂在 runtime 上。同一个 REPL 连续跑两个任务时，
   * 若共用已读表，任务 A 读过的文件会让任务 B 的未读直接编辑通过检查。
   */
  editEngine: EditSession
  /**
   * 上报一次文件改动的前后内容，供主循环生成 diff。
   *
   * `trackWrite` 只记录改过哪个路径（已读表、变更范围守卫用），这里带内容。
   * 不提供时工具照常写盘，只是终端看不到 diff。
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
 * 接口放在 shared 是因为 `ToolExecutionContext` 要引用它，而 shared 不能依赖 patch。
 * 实现类在 `patch/edit.ts`，用 `implements` 保证签名一致。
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
   * 入参 schema。第二个类型参数用 `unknown`，因为字段带 `.default()` /
   * `.optional()` 时输入和输出类型不同。
   */
  inputSchema: z.ZodType<I, unknown>
  /**
   * 外部工具（MCP）的原始 JSON Schema。
   *
   * 下发给模型并用于独立校验的是这一份，Zod 只保证入参是对象。
   * 外部 schema 可能带 oneOf、$ref 这类 Zod 表达不了的写法，硬转会悄悄丢掉约束。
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
   * 该工具会执行长命令，需要把增量输出流给用户（`command.run` / `test.run`）。
   *
   * 主循环只对声明了它的工具边执行边 flush 进度。给所有工具都挂 200ms 定时器，
   * 只会让输出本就即时的只读调用白等一个 tick。
   */
  streamsOutput?: boolean
  /** 是否在本轮启用（任务模式 / 功能开关）。 */
  isEnabled?: (ctx: { mode: TaskMode; permissionMode: PermissionMode }) => boolean
  /** 向系统提示词注入该工具的使用指南，不用改全局渲染。 */
  prompt?: () => string

  /**
   * 策略引擎要结构化的判定输入（ADR-8），不读模型的自然语言。
   * 工具自己声明这次调用涉及哪条命令、哪些路径、哪些域名，引擎不做文本猜测。
   */
  /**
   * 返回 `CommandRequestInput`，可选字段由 `normalizeCommandRequest()` 补齐，
   * 工具作者不用重复填 networkProfile 这类默认值。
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
 * 事件类型白名单，只列实际会 emit 的类型，列出发不出来的事件等于给消费端一个假接口。
 *
 * `agent.message_delta`：`capabilities.streaming === true` 的后端走 `gateway.stream()`，
 * 主循环按整句 / 定时检查点把文本增量合并成该事件落库（payload `{ turn, text }`）。
 * 逐 token 的实时显示走仅内存的 `TransientUiEvent`，不写事件表。
 *
 * `tool.progress` 按 `PROGRESS_TICK_MS` 节流，长命令执行期间每 200ms 最多一条，
 * payload `{ callId, tool, stream, text }`。它是命令正在输出的内容，
 * 不是工具结果，结果仍然只走 `tool.completed`。
 */
export const TASK_EVENT_TYPES = [
  /** 状态机细粒度迁移（14 态）：调试、审计与内部消费端使用。 */
  'task.status_changed',
  /** 统一任务事件协议：任务行创建（与创建同事务写入，seq = 1）。 */
  'task.created',
  /** 统一任务事件协议：任务进入待执行队列（创建、resume 重新入队）。 */
  'task.queued',
  /** 统一任务事件协议：主循环开始或恢复执行（与 status_changed → executing 同事务）。 */
  'task.started',
  /**
   * 统一任务事件协议：每段 run 启动时记录实际生效的运行指纹（提示词 / 工具集 / 技能 /
   * 规则 / 模型配置），紧随 `task.started` 同事务落库。续跑会重新记一条。
   */
  'task.environment',
  /** 统一任务事件协议：任务被暂停。 */
  'task.paused',
  'task.plan_ready',
  /** 计划修订（v2 及以后）：步骤状态变了，是同一份计划的新版本。 */
  'task.plan_updated',
  'tool.started',
  'tool.progress',
  'tool.completed',
  /** 每轮向模型发起请求前一条：终端显示轮次 / 模型 / 上下文与工具数，而不是只有一个转圈。 */
  'model.requested',
  /** 模型响应收尾：耗时、本次输入输出 token、是否产生工具调用。 */
  'model.responded',
  /** data-and-events.md §1.2：模型流式输出的合并增量。 */
  'agent.message_delta',
  'approval.required',
  'approval.decided',
  /** 审批无人处理而过期，是超时，不是人的拒绝。 */
  'approval.expired',
  'file.changed',
  'validation.started',
  'validation.completed',
  'checkpoint.created',
  'task.warning',
  'task.completed',
  'task.failed',
  'task.cancelled',
  /** data-and-events.md §1.3 ②：每次模型退避重试一条事件，恢复时用来判断退避时长。 */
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
   * 发起方：主会话为 null，子代理指向派生它的 tool_use_id（data-and-events.md §1.2）。
   *
   * 类型是 `string | null` 而不是可选，事件落库后这一列一定有值（NULL 表示主会话），
   * 消费端不会把缺失和空值混为一谈。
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
 * 仅内存的临时 UI 事件：不分配 seq、不落库，用来把流式正文逐块送到终端。
 *
 * 与 `TaskEvent` 分开是为了避免消费端误以为它可以审计或重放；持久化仍由
 * `agent.message_delta` 在整句 / 定时检查点完成。
 */
export interface TransientUiEvent {
  taskId: string
  type: 'agent.message_delta'
  timestamp: string
  payload: TaskEventPayload<'agent.message_delta'>
}

/**
 * 计划事件的载荷（`task.plan_ready` / `task.plan_updated` 共用）。
 *
 * `plan` 保留完整计划原文。事件流是审计依据，消费端目前只读计数，
 * 但事后要查提交时的计划只能靠它。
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
 * 用 `reason` 区分：同一个事件类型承载多种任务能继续、但需要人知道的情况，
 * 消费端 switch reason 后才能收窄到具体字段。新增 reason 必须在这里登记，
 * 否则发送端编译不过。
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
 * 每类事件的载荷契约，是事件流唯一的载荷定义：`EventSink.emit` 用它约束发送端，
 * CLI / TUI / 审计端用它收窄读取端。`payload` 若只有 `unknown`，
 * 字段名写错或读了不存在的字段都发现不了（`retry.api` 就因此漏过一次字段改名）。
 */
/** `task.queued` 的入队原因；与 resume 的 status_changed reason 共用一套取值。 */
export type TaskQueuedReason = 'created' | 'resume_requested' | 'recovered_after_process_exit'

/**
 * `task.environment` 的载荷：本段 run 启动时实际生效的运行指纹。
 *
 * 同一任务续跑（审批后恢复 / `--resume`）会重新记一条，反映当时的提示词、工具集、
 * 技能、规则与模型配置。两次运行的 `configFingerprint` 不同就说明配置有变，
 * 「哪次 Prompt / 配置改动导致行为变化」才有归因锚点。只含元数据与指纹，不含正文。
 */
export interface TaskEnvironmentPayload {
  /** 汇总指纹：下面除 `promptChars` 外全部字段的稳定序列化 sha256 前 16 位。 */
  configFingerprint: string
  /** 静态系统提示词的 sha256 前 16 位；改系统提示词 / 输出风格 / 技能索引都会变。 */
  promptVersion: string
  /** 工具集指纹：下发工具规格（名称 / 描述 / inputSchema）与延迟工具名单的 sha256 前 16 位。 */
  toolsetFingerprint: string
  /** 策略版本（`AgentRuntime.policyVersion()`）：权限规则或 permissionMode 变化时会变。 */
  policyVersion: string
  /** mod-agent 版本（构建期注入；未注入环境回落到 `0.0.0-dev`）。 */
  agentVersion: string
  model: string
  provider: string
  mode: TaskMode
  permissionMode: PermissionMode
  outputStyle: OutputStyle
  /** 本次是否真的会走流式（`gateway.capabilities.streaming === true`）。 */
  streaming: boolean
  /** 沙箱后端 id（`restricted-subprocess` / `docker` / `tiered-light-isolated`）。 */
  sandbox: string
  /** 下发给模型的工具名（按名称排序）。 */
  tools: string[]
  /** 未激活的延迟工具名（排序）。 */
  deferredTools: string[]
  /** 已加载的项目技能与正文指纹（按名称、指纹排序）。 */
  skills: { name: string; fingerprint: string }[]
  /** 本任务注入的规则文件与内容 sha256（路径相对工作区根，按路径排序）。 */
  rules: { path: string; sha256: string }[]
  /** `.mod/MEMORY.md` 的内容 sha256（没有该文件时省略）。 */
  projectMemorySha256?: string
  /** 已连接的 MCP server 名（排序）。 */
  mcpServers: string[]
  /** 本任务生效的验证检查 id（排序）。 */
  checks: string[]
  /** 静态系统提示词字符数（诊断用，不参与指纹计算）。 */
  promptChars: number
}

/** 一次被策略或审批拦下的工具调用：交付摘要、终态事件与循环状态共用同一形状。 */
export interface PermissionDenial {
  toolName: string
  reason: string
}

export interface TaskEventPayloads {
  'task.status_changed': {
    from?: TaskStatus | null
    to: TaskStatus
    subtype?: string
    reason?: string
    openCalls?: number
    unknownOutcomes?: string[]
  }
  'task.created': { title: string; mode: TaskMode; workspaceRoot: string }
  'task.queued': { reason: TaskQueuedReason }
  'task.started': { from: TaskStatus }
  'task.environment': TaskEnvironmentPayload
  'task.paused': { from: TaskStatus }
  'task.plan_ready': PlanEventPayload
  'task.plan_updated': PlanEventPayload
  'tool.started': {
    callId: string
    tool: string
    risk: ToolRisk
    detail?: string
    /**
     * 入参的短指纹（`sha256(stableStringify(args))` 前 16 位）。
     * 只用于事后检测「相同参数重复调用」，不回显参数原文；旧事件流没有该字段。
     */
    argsHash?: string
  }
  'tool.progress': CommandOutputChunk & { callId: string; tool: string }
  'tool.completed': {
    callId: string
    tool: string
    status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
    durationMs: number
    errorCode?: string
    /** 给终端看的人话失败原因（脱敏、截断）；不回灌模型，模型走 tool_result。 */
    errorMessage?: string
    /** 调用摘要（路径、命令或搜索词），与 tool.started 的 detail 一致，供看板聚合与结果展示。 */
    detail?: string
    /** 命令类工具实际执行的命令（含自动发现的 test.run 命令），供终端显示 `$ ...`。 */
    command?: string
    /** 命令成功时的简短结果摘要（如 `42 tests passed`），不包含完整输出。 */
    resultSummary?: string
    truncated: boolean
  }
  'agent.message_delta': { turn: number; text: string }
  'model.requested': {
    turn: number
    model: string
    messages: number
    tools: number
    streaming: boolean
  }
  'model.responded': {
    turn: number
    model: string
    durationMs: number
    inputTokens: number
    outputTokens: number
    toolCalls: number
    stopReason: string
    streamed: boolean
  }
  'approval.required': {
    approvalId: string
    tool: string
    parameterHash: string
    reason: string
    /** 调用摘要（路径、命令或搜索词），让审批人先看清要操作什么。 */
    detail?: string
    /** 审批超时时刻（ISO 8601）；跨端展示倒计时与判过期，与 approvals.expires_at 一致。 */
    expiresAt: string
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
    /** 新增 / 删除行数，由 `patch/diff.ts` 统计；缺失表示发送端没算（旧记录）。 */
    additions?: number
    deletions?: number
    /**
     * 有界的 unified diff 文本，供终端渲染。
     *
     * 不放完整 diff，事件表不是日志仓库。主循环按行数和字符数上限截断后写入
     * （见 `formatUnifiedDiffBounded`），完整改动在检查点和磁盘上。
     */
    diff?: string
  }
  'validation.started': { checks: string[] }
  'validation.completed': {
    status: ValidationReport['status']
    checks: number
    /** 各状态计数，给终端显示更具体的原因（不是契约必填，旧事件仍可只有 status/checks）。 */
    passed?: number
    failed?: number
    blocked?: number
    skipped?: number
    /** 被策略拦住、无法自我授权的检查 id。 */
    blockedChecks?: string[]
  }
  'checkpoint.created': { checkpointId: string; version: number }
  'task.warning': TaskWarningPayload
  'task.completed': {
    subtype: string
    summary?: string
    validationStatus: ValidationReport['status'] | 'not_run'
    changedFiles: string[]
    turns: number
    permissionDenials: PermissionDenial[]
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
  /** 命中的规则原文，便于审计和回归测试。 */
  matchedRule?: string
  /** 命中 bypass-immune 时为 true，bypassPermissions 也拦。 */
  bypassImmune?: boolean
  timeoutMs: number
  networkProfile: NetworkProfile
  /** 需要审批时与参数绑定，防止批准后改参数。 */
  parameterHash?: string
}

/* ------------------------------------------------------------------ *
 * 计划与验证（verification-and-multiagent.md §1）
 * ------------------------------------------------------------------ */

/**
 * 计划步骤。
 *
 * `status` 让计划成为可持续更新的执行状态：模型推进时把步骤标成 done / blocked，
 * 下一次提交即为修订。状态由模型像 todo 清单一样显式维护，不按改动文件推断完成度，
 * 推断出错会让计划显示全部完成而任务其实没做完。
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
  /** 卡住或完成的原因，给下一轮和交付报告看，不参与校验。 */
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
   * 修订号：由 runtime 计算并回写，模型传什么都会被覆盖。
   * 放在计划体内是为了随检查点持久化，`--resume` 后接着数，不会回到 v1。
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
  /** 主循环轮数 */
  maxRounds: z.number().int().positive().default(30),
  /** 工具调用次数 */
  maxToolCalls: z.number().int().positive().default(200),
  /** 按模型画像单价估算的费用 */
  maxCostUsd: z.number().nonnegative().default(2),
  maxWallClockMs: z
    .number()
    .int()
    .positive()
    .default(30 * 60_000),
  /** 累计输入 token */
  maxInputTokens: z.number().int().nonnegative().default(2_000_000),
  /** 校验修复轮 */
  maxRepairRounds: z.number().int().nonnegative().default(3),
  /** 连续无进展轮次上限，超过即停。 */
  maxNoProgressRounds: z.number().int().nonnegative().default(3),
})
export type Budget = z.infer<typeof BudgetSchema>

/**
 * 预算默认值，从 schema 解析空对象得到，不另抄一份常量，
 * 这样配置层和运行期的默认值始终是同一份。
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
 * 预算用量零值。放在契约层，因为 store（L5）读回任务行时也要造这个零值，
 * 放在 runtime（L3）会形成 store 对 runtime 的反向依赖。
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
