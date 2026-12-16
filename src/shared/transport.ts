/**
 * 模型端点的传输层参数：鉴权风格、附加请求头、附加 query。
 *
 * 协议（Messages / Chat Completions）决定请求体的形状，传输决定请求怎么到达、
 * 怎么鉴权，两者互不相干。Azure、Cloudflare AI Gateway、企业内网网关都用
 * Chat Completions 的请求体，但要求的头和版本参数各不相同，所以单独成层。
 *
 * 三条约束（security.md §5 的延伸）：
 * - 凭证只来自环境变量或 `~/.mod/credentials`，头和 query 的取值只允许字面量
 *   （非密）或 `${ENV_VAR}` 占位，`looksLikeSecret` 拦住把 key 直接写进 models.json。
 * - baseUrl 禁止带 query / fragment，版本参数写在 `extraQuery`，避免 token 混进 URL。
 * - `authorization` / `x-api-key` / `api-key` / `content-type` 由适配器管理，
 *   要换鉴权头改 `authStyle`，不允许两个来源写同一个头。
 *
 * 放在 shared/ 而不是 model/：config 的 settings 与 model 的 profiles 共用这套校验，
 * 放到 model 下会让 config 反向依赖 model（architecture-layers.md §4）。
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
 * 判断一个字符串是否像凭证的启发式。
 *
 * 不求识别所有 key，只拦最容易被贴进配置文件的几类：厂商前缀
 * （`sk-`、`ghp_`、`xoxb-`、`AIza`、`AKIA`）、JWT，以及 32 位以上的 base64 / hex 形态串。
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
 * 三个字段单独导出，profiles 与 settings 的 `.strict()` 对象展开复用，
 * 保证两处校验一致。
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
 * 环境变量缺失时直接报错，不发空值：空的 `Authorization: Bearer ` 换来的 401
 * 会被误读成 key 填错，不如启动时就说明缺哪个变量。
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
 * 用 `URL` 而不是字符串拼接，值里有 `&`、空格、中文时手拼会被上游拆成多个参数。
 */
export function appendQuery(url: string, query: Readonly<Record<string, string>>): string {
  const entries = Object.entries(query)
  if (entries.length === 0) return url
  let target: URL
  try {
    target = new URL(url)
  } catch {
    // 非法 URL 交给 fetch 报错
    return url
  }
  for (const [name, value] of entries) target.searchParams.set(name, value)
  return target.toString()
}
