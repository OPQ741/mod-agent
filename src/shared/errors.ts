/**
 * 统一错误码。
 *
 * 设计约束（verification-and-multiagent.md §3）：错误必须**可分类**，因为不同分类的
 * 恢复策略完全不同 —— 测试失败进 Repair Loop；网络被挡不该让模型反复重写代码；
 * 权限被拒更不能让模型换一条命令绕过策略。
 *
 * 因此任何地方都禁止靠匹配报错的自然语言文案来判断分支。
 */

export const ERROR_CODES = [
  // 模型层
  'MODEL_TIMEOUT',
  'MODEL_RATE_LIMIT',
  'MODEL_INVALID_OUTPUT',
  'MODEL_AUTH_FAILED',
  'MODEL_NETWORK',
  'MODEL_BAD_REQUEST',
  'MODEL_EXHAUSTED',
  /**
   * 流在**已经吐出增量之后**断了（连接重置、代理超时、上游 chunked 传输中断）。
   *
   * 与 `MODEL_NETWORK` 分开的理由：后者可以重试（一个增量都还没吐出去），
   * 这里**不能重试**（重放会出现重复的半段文本）。它唯一有价值的处理方式是
   * "把断流前已经完整收到的工具调用交给主循环，补配对后让模型继续"，
   * 所以必须能被单独识别，不能被归到通用的网络错误里。
   */
  'MODEL_STREAM_INTERRUPTED',
  // 工具层
  'TOOL_TIMEOUT',
  'TOOL_PERMISSION_DENIED',
  'TOOL_SCHEMA_INVALID',
  'TOOL_NOT_FOUND',
  'TOOL_CANCELLED',
  'TOOL_FAILED',
  /**
   * 累计拒绝达到上限（`maxCumulativeDenials`）。
   *
   * 独立成一个错误码而不是复用 `TOOL_PERMISSION_DENIED`：前者是"这一次被拒，
   * 换个做法还能继续"，后者是"该停了"。混用会让主循环无法区分
   * "模型再试一次"与"必须终止任务"。
   */
  'DENIAL_LIMIT_REACHED',
  // 补丁 / 编辑
  'PATCH_CONFLICT',
  'PATCH_PARSE_ERROR',
  'PATH_POLICY_VIOLATION',
  'EDIT_NOT_UNIQUE',
  'EDIT_NOT_FOUND',
  'READ_BEFORE_EDIT',
  'MTIME_CHANGED',
  'FILE_TOO_LARGE',
  // 命令与网络
  'COMMAND_EXIT_NONZERO',
  'COMMAND_DENIED',
  'DEPENDENCY_INSTALL_FAILED',
  /**
   * 沙箱**真的**阻断了网络出口（Docker `--network none`，或未来的内核级隔离）。
   * 这不是代码的错，模型不该反复重写代码试图绕过。
   */
  'NETWORK_BLOCKED',
  /**
   * 受限子进程后端的**意图拦截**：命令看起来要联网，而后端没有网络隔离能力。
   * 与 `NETWORK_BLOCKED` 分开是为了不让人误以为"网络被强制切断了" ——
   * 这条只是"我们猜它要联网，所以先拒绝"，`node build.js` 这类间接联网照样能出去。
   */
  'NETWORK_INTENT_BLOCKED',
  'SANDBOX_FAILURE',
  'SANDBOX_UNAVAILABLE',
  'WORKSPACE_CONFLICT',
  // 验证
  'TYPECHECK_FAILED',
  'LINT_FAILED',
  'TEST_FAILED',
  'BUILD_FAILED',
  // 流程
  'BUDGET_EXCEEDED',
  'CHANGE_SCOPE_EXCEEDED',
  'SUBAGENT_DEPTH_EXCEEDED',
  'SUBAGENT_CONCURRENCY_LIMIT',
  'SYMBOL_INDEX_UNAVAILABLE',
  'NO_PROGRESS',
  'CANCELLED',
  'TASK_EXPIRED',
  'APPROVAL_REQUIRED',
  'APPROVAL_EXPIRED',
  'APPROVAL_DENIED',
  // MCP
  'MCP_NAME_TOO_LONG',
  'MCP_CONNECT_FAILED',
  'MCP_TIMEOUT',
  // 通用
  'INVALID_INPUT',
  'INTERNAL_ERROR',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

/** 可自动重试的错误：网络抖动、限流、过载。其余一律不自动重试。 */
export const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'MODEL_TIMEOUT',
  'MODEL_RATE_LIMIT',
  'MODEL_NETWORK',
  'TOOL_TIMEOUT',
  'MCP_TIMEOUT',
  'MCP_CONNECT_FAILED',
])

export function isRetryableCode(code: ErrorCode): boolean {
  return RETRYABLE.has(code)
}

const ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(ERROR_CODES)

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value)
}

/**
 * 应用错误。携带 code / retryable / 结构化 details，便于：
 * - 工具层把它转成 `is_error: true` 的 tool_result 回喂模型（agent-loop.md §2.3）；
 * - 事件流记录稳定 error_code 供审计与分类统计。
 */
export class AppError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean
  /**
   * 结构化细节（工具入参摘要、上游状态码…）。
   *
   * 显式写成 `| undefined` 而不是可选属性：`exactOptionalPropertyTypes` 下
   * 可选属性表示"键可以不存在"，而这里的语义是"键存在、值为空"。
   */
  readonly details: Record<string, unknown> | undefined

  constructor(
    code: ErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'AppError'
    this.code = code
    this.retryable = isRetryableCode(code)
    this.details = options?.details
  }

  toJSON(): {
    code: ErrorCode
    message: string
    retryable: boolean
    details?: Record<string, unknown>
  } {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    }
  }
}

export function toAppError(err: unknown, fallback: ErrorCode = 'INTERNAL_ERROR'): AppError {
  if (err instanceof AppError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new AppError(fallback, message, { cause: err })
}

/** 断言辅助：抛 INVALID_INPUT。 */
export function invalidInput(message: string, details?: Record<string, unknown>): AppError {
  return new AppError('INVALID_INPUT', message, details ? { details } : {})
}
