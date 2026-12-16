/**
 * 统一错误码。
 *
 * 错误必须可分类（verification-and-multiagent.md §3），不同分类的恢复策略不同：
 * 测试失败进 Repair Loop；网络被挡不应让模型反复重写代码；
 * 权限被拒不能让模型换命令绕过策略。
 *
 * 判断分支一律用错误码，不匹配报错文案。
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
   * 流在已经吐出增量之后断开（连接重置、代理超时、上游 chunked 传输中断）。
   *
   * 与 `MODEL_NETWORK` 分开：后者发生在没有增量输出时，可以重试；
   * 这里重放会出现重复的半段文本，不能重试。断流前已完整收到的工具调用
   * 交给主循环补配对，再让模型继续。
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
   * 与 `TOOL_PERMISSION_DENIED` 分开：后者只是单次被拒，可以换做法继续；
   * 这个表示任务必须终止。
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
   * 沙箱实际阻断了网络出口（Docker `--network none`，或内核级隔离）。
   * 问题不在代码，模型不应反复重写代码去绕过。
   */
  'NETWORK_BLOCKED',
  /**
   * 受限子进程后端按意图拦截：命令看起来要联网，而后端没有网络隔离能力。
   * 与 `NETWORK_BLOCKED` 分开：这里只是按命令推测，`node build.js` 这类间接联网拦不住。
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
   * 结构化细节（工具入参摘要、上游状态码等）。
   * 写成 `| undefined`：`exactOptionalPropertyTypes` 下 `?:` 表示键可以不存在，这里键始终存在，值可能为空。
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
