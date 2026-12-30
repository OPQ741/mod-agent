/**
 * 包入口。
 *
 * 直接用内核：`AgentRuntime`。一次调用拿结果：`query()`（与 `mod --print` 同一内核，ADR-10）。
 * 嵌入 CLI：`runCli()`（可注入假 I/O，见 `createMemoryIo`）。
 */

/* 运行时内核 */
export { AgentRuntime } from './runtime/runtime'
export type { CreateTaskInput, DoctorReport, RunOptions, RuntimeOptions } from './runtime/runtime'
export { driveTask, exitCodeFor, EXIT_OK, EXIT_ERROR, EXIT_BLOCKED } from './runtime/driver'
export type {
  ApprovalResolution,
  ApprovalResolver,
  DriveOptions,
  DriveResult,
  PendingApproval,
} from './runtime/driver'
export { runTask } from './runtime/loop/index'
export type { LoopDeps, LoopOptions, LoopOutcome } from './runtime/loop/index'
export { ProgressGuard } from './runtime/progress'
export { checkBudget, assertWithinBudget, budgetPressure } from './runtime/budget'
export { canTransition, assertTransition, IllegalTransitionError } from './runtime/state-machine'

/* Agent SDK */
export { query } from './sdk/index'
export type { QueryOptions, QueryResult } from './sdk/index'

/* CLI（可复用、可测） */
export { runCli, CREDENTIAL_ENV } from './cli/index'
export type { CliContext } from './cli/index'
export { CliSession } from './cli/session'
export { createProcessIo, createMemoryIo } from './cli/io'
export type { CliIo } from './cli/io'
export { createInteractivePrompter, createDenyResolver } from './cli/approval'
export { parseOutputFormat, renderEventText, buildJsonResult } from './cli/ui/output/render'

/* 模型层 */
export { ModelGateway, backoffDelay } from './model/gateway'
export type { GatewayOptions, UsageTotals, ModelStreamEvent } from './model/gateway'
export { AnthropicProvider } from './model/providers/anthropic'
export { OpenAICompatProvider } from './model/providers/openai-compat'
export { ScriptedProvider, ScriptExhaustedError, toolUse, final, ask } from './model/scripted'
export type { ScriptStep } from './model/scripted'
export { estimateCost, DEFAULT_PRICING } from './model/types'
export {
  resolveModelProfile,
  resolveContextWindowTokens,
  DEFAULT_MODEL_PROFILE,
} from './model/catalog'
export type { ModelProfile } from './model/catalog'
export type {
  ModelProvider,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelDelta,
  ModelStreamChunk,
  ToolSpec,
} from './model/types'

/* 工具层 */
export { ToolRegistry, DuplicateToolError } from './tools/registry'
export { ToolExecutor } from './tools/executor'
export {
  createListFilesTool,
  createReadFileTool,
  createSearchTextTool,
  createGitStatusTool,
  createReadDiffTool,
  createGitStageTool,
} from './tools/builtin/repo'
export { createEditFileTool, createWriteFileTool } from './tools/builtin/edit'
export { createCommandRunTool, createTestRunTool, discoverChecks } from './tools/builtin/command'
export {
  createEnterPlanModeTool,
  createExitPlanModeTool,
  createToolSearchTool,
} from './tools/builtin/plan'

/* 安全与编辑 */
export { PolicyEngine } from './policy/engine'
export { PathGuard, CODE_LIKE_PATHS } from './policy/pathguard'
export {
  parseCommandLine,
  splitCommandLine,
  stripWrappers,
  isUnresolvableShape,
} from './policy/command'
export { EditEngine } from './patch/edit'
export { diffText, formatUnifiedDiff, summarize } from './patch/diff'
export { selectSandbox, RestrictedSubprocessBackend, DockerBackend } from './sandbox/index'
export { runProcess, killTree } from './sandbox/process-runner'

/* 上下文与验证 */
export {
  buildStaticSystemPrompt,
  buildDynamicContext,
  buildUserRequest,
} from './context/system-prompt'
export { bundleRules, collectRuleFiles, RULE_FILE_NAMES } from './context/rules'
export { compact, dedupeMessages, shouldCompact } from './context/compaction'
export { runChecks, mapAcceptance, summarizeReport } from './validation/runner'

/* 存储与可观测 */
export { createStore, SqliteStore } from './store/sqlite'
export { MemoryStore } from './store/memory'
export { VersionConflictError } from './store/types'
export type {
  Store,
  TaskState,
  Checkpoint,
  ApprovalRecord,
  ToolCallRecord,
  ArtifactRecord,
} from './store/types'
export { Logger, Metrics, noopLogger } from './observability/logger'

/* 配置与契约 */
export { DEFAULT_SETTINGS, loadSettings, mergeSettings, SettingsSchema } from './config/settings'
export type { Settings, SettingsLayer, LoadedSettings } from './config/settings'
export * from './shared/contracts'
export { AppError, ERROR_CODES, toAppError, RETRYABLE } from './shared/errors'
export { parameterHash, sha256, stableStringify } from './shared/hash'
export { stripInvisibleCharacters, redactSecrets, filterEnv } from './shared/sanitize'
export {
  estimateTokens,
  estimateMessagesTokens,
  estimateToolSpecsTokens,
  clipByTokens,
  createHeuristicTokenizer,
  heuristicTokenizer,
} from './shared/tokens'
export type { Tokenizer, ClipOptions, ClipResult } from './shared/tokens'
