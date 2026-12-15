/**
 * 模型端点的**传输层**参数：鉴权风格、附加请求头、附加 query。
 *
 * 为什么独立成一层：协议（Messages / Chat Completions）决定"请求体长什么样"，
 * 传输决定"请求怎么到达、谁证明我是我"。二者正交 —— Azure、Cloudflare AI Gateway、
 * 企业内网网关都用 Chat Completions 的请求体，却各自要求不同的头与版本参数。
 * 把传输硬编码进适配器，等于每接一家就改一次协议代码。
 *
 * 三条硬约束（security.md §5 的延伸）：
 * - **凭证只来自环境变量或 `~/.mod/credentials`**，所以头/query 的取值只允许
 *   字面量（非密）或 `${ENV_VAR}` 占位；落盘时用 `looksLikeSecret` 拦住"把 key
 *   直接写进 models.json"这条路。
 * - **baseUrl 仍然禁止 query/fragment**：需要版本参数请写 `extraQuery`，
 *   这样"URL 里混进 token"这种事故在 schema 层就不可能发生。
 * - **受管头不可覆盖**：`authorization` / `x-api-key` / `api-key` / `content-type`
 *   由适配器负责，用户想换鉴权头请改 `authStyle`，避免两个来源同时写同一个头。
 *
 * 放在 shared/ 而不是 model/：config 的 settings 与 model 的 profiles 都要用同一套
 * 校验，挂到 model 下会让 config 反向依赖 model（architecture-layers.md §4）。
 */

import { z } from 'zod'
import { AppError } from './errors'

/** 鉴权头风格。`none` 只对本地 vLLM/Ollama 这类匿名端点有意义。 */
export const ModelAuthStyleSchema = z.enum(['bearer', 'x-api-key', 'api-key', 'none'])
export type ModelAuthStyle = z.infer<typeof ModelAuthStyleSchema>

/** `${VAR}` 占位：只认整值占位，不做字符串插值（防止把 key 拼进 URL 片段）。 */
const ENV_PLACEHOLDER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/

/** RFC 7230 token 字符集。 */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const QUERY_NAME = /^[A-Za-z0-9._~[\]-]+$/

/** 由适配器负责、不允许通过 `extraHeaders` 覆盖的头。 */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'content-type',
  'content-length',
  'host',
  'anthropic-version',
])

/**
 * "这串东西看起来像凭证"的启发式。
 *
 * 目的不是识别所有 key，而是拦住最容易被顺手贴进配置文件的几类：厂商前缀
 * （`sk-`、`ghp_`、`xoxb-`、`AIza`、`AKIA`）、JWT，以及任何 32 位以上的
 * 高熵串（base64/hex 形态的 key 基本都长这样）。
 */
const SECRET_PREFIXES: readonly RegExp[] = [
  /^sk[-_]/i,
  /^pk[-_]/i,
  /^ak[-_]/i,
  /^rk[-_]/i,
  /^gh[pousr]_/i,
  /^github_pat_/i,
  /^xox[abposr]-/i,
  /^Xox[abposr]-/,
  /^AIza[0-9A-Za-z_-]{10,}$/,
  /^AKIA[0-9A-Z]{12,}$/,
  /^ey[A-Za-z0-9_-]{10,}\./,
]

export function looksLikeSecret(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  if (SECRET_PREFIXES.some((pattern) => pattern.test(trimmed))) return true
  // 32 位以上的纯 token 形态（base64 / hex / 字母数字混排）
  return /^[A-Za-z0-9+/=_-]{32,}$/.test(trimmed) && !/\s/.test(trimmed)
}

const TransportValueSchema = z
  .string()
  .min(1)
  .max(2048)
  .superRefine((value, ctx) => {
    if (ENV_PLACEHOLDER.test(value)) return
    if (looksLikeSecret(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '疑似凭证：配置里只允许写 ${ENV_VAR} 占位，凭证请放环境变量或 ~/.mod/credentials',
      })
    }
  })

/**
 * 三个字段单独导出：profiles 与 settings 都是 `.strict()` 对象，
 * 用展开复用同一份定义，避免"一处加了校验、另一处没加"的漂移。
 */
export const TransportFields = {
  /** 鉴权头风格；省略时按协议取默认（anthropic → x-api-key，openai-compat → bearer）。 */
  authStyle: ModelAuthStyleSchema.optional(),
  /** 附加请求头。取值只能是字面量（非密）或 `${ENV_VAR}`。 */
  extraHeaders: z
    .record(z.string(), TransportValueSchema)
    .superRefine((headers, ctx) => {
      for (const name of Object.keys(headers)) {
        if (!HEADER_NAME.test(name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `非法的请求头名：${name}`,
          })
          continue
        }
        if (RESERVED_HEADERS.has(name.toLowerCase())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `${name} 由适配器管理；请改用 authStyle 切换鉴权头`,
          })
        }
      }
    })
    .optional(),
  /** 附加 query（如 Azure 的 api-version）。baseUrl 本身仍然禁止 query。 */
  extraQuery: z
    .record(z.string(), TransportValueSchema)
    .superRefine((query, ctx) => {
      for (const name of Object.keys(query)) {
        if (!QUERY_NAME.test(name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [name],
            message: `非法的 query 参数名：${name}`,
          })
        }
      }
    })
    .optional(),
} as const

export const TransportSchema = z.object(TransportFields).strict()
export type TransportFieldsInput = z.input<typeof TransportSchema>

export interface TransportSelection {
  authStyle?: ModelAuthStyle | undefined
  extraHeaders?: Readonly<Record<string, string>> | undefined
  extraQuery?: Readonly<Record<string, string>> | undefined
}

export interface ResolvedTransport {
  authStyle: ModelAuthStyle
  /** 已展开 `${VAR}` 的附加头（不含鉴权头）。 */
  headers: Record<string, string>
  /** 已展开 `${VAR}` 的附加 query。 */
  query: Record<string, string>
}

export function defaultAuthStyle(protocol: 'anthropic' | 'openai-compat'): ModelAuthStyle {
  return protocol === 'anthropic' ? 'x-api-key' : 'bearer'
}

/**
 * 把配置里的占位展开成真实请求参数。
 *
 * 缺环境变量时**直接报错**，而不是发一个空值：空 `Authorization: Bearer `
 * 换回的 401 会被读成"Key 填错了"，排查成本远高于在启动时说清楚缺哪个变量。
 */
export function resolveTransport(
  selection: TransportSelection,
  env: NodeJS.ProcessEnv,
  protocol: 'anthropic' | 'openai-compat',
): ResolvedTransport {
  return {
    authStyle: selection.authStyle ?? defaultAuthStyle(protocol),
    headers: expandMap(selection.extraHeaders, env, '请求头'),
    query: expandMap(selection.extraQuery, env, 'query 参数'),
  }
}

function expandMap(
  source: Readonly<Record<string, string>> | undefined,
  env: NodeJS.ProcessEnv,
  label: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!source) return out
  for (const [name, raw] of Object.entries(source)) {
    const placeholder = ENV_PLACEHOLDER.exec(raw)
    if (!placeholder) {
      out[name] = raw
      continue
    }
    const variable = placeholder[1] ?? ''
    const value = env[variable]
    if (value === undefined || value === '') {
      throw new AppError(
        'INVALID_INPUT',
        `${label} ${name} 引用的环境变量 ${variable} 未设置；先导出它，或在 ~/.mod/credentials 配置凭证`,
      )
    }
    out[name] = value
  }
  return out
}

/** 按风格生成鉴权头。没有 key 时不生成（匿名端点），由调用方决定是否要求 key。 */
export function buildAuthHeader(
  authStyle: ModelAuthStyle,
  apiKey: string | undefined,
): Record<string, string> {
  if (!apiKey || authStyle === 'none') return {}
  switch (authStyle) {
    case 'bearer':
      return { authorization: `Bearer ${apiKey}` }
    case 'x-api-key':
      return { 'x-api-key': apiKey }
    case 'api-key':
      return { 'api-key': apiKey }
  }
}

/**
 * 把 query 拼到 URL 上。
 *
 * 用 `URL` 而不是字符串拼接：值里出现 `&`、空格、中文时，手拼出来的 URL
 * 会被上游当成多个参数（Azure 的 api-version 一旦被截断就是 400）。
 */
export function appendQuery(url: string, query: Readonly<Record<string, string>>): string {
  const entries = Object.entries(query)
  if (entries.length === 0) return url
  let target: URL
  try {
    target = new URL(url)
  } catch {
    // 非法 URL 交给 fetch 自己报错，这一层不做二次判断
    return url
  }
  for (const [name, value] of entries) target.searchParams.set(name, value)
  return target.toString()
}
