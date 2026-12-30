import { z } from 'zod'
import { HttpUrlSchema } from './url'
import { TransportFields, defaultAuthStyle, type ModelAuthStyle } from './transport'

export const ModelProtocolSchema = z.enum(['anthropic', 'openai-compat'])
export type ModelProtocol = z.infer<typeof ModelProtocolSchema>

export const MODEL_PROFILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export const ModelProfileIdSchema = z.string().trim().regex(MODEL_PROFILE_ID_PATTERN)

const ModelBaseUrlSchema = HttpUrlSchema.refine(
  (value) => {
    const url = new URL(value)
    return url.search === '' && url.hash === ''
  },
  { message: 'Base URL 不允许包含 query/fragment；凭证请使用 API Key' },
)

const PricingSchema = z
  .object({
    inputUsdPerMTok: z.number().nonnegative(),
    outputUsdPerMTok: z.number().nonnegative(),
    cacheReadUsdPerMTok: z.number().nonnegative().optional(),
    cacheWriteUsdPerMTok: z.number().nonnegative().optional(),
  })
  .strict()

/**
 * 可复用的模型连接档案。
 *
 * 档案存放在 `~/.mod/settings.json` 的 `profiles` 对象里，对象键就是档案 ID
 * （同时也是 `~/.mod/credentials.json` 里的凭证槽位），所以档案本身不再重复
 * 写 `id` / `credentialRef`。默认值（baseUrl、authRequired、allowPrivateNetwork、
 * authStyle）可以省略，由 `profileBaseUrl` / 激活逻辑按 provider 推导。
 */
export const ModelProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    provider: ModelProtocolSchema,
    model: z.string().trim().min(1).max(200),
    /** 省略时使用对应协议的官方默认地址。 */
    baseUrl: ModelBaseUrlSchema.optional(),
    /** 省略时 anthropic 视为必需，openai-compat 视为允许匿名。 */
    authRequired: z.boolean().optional(),
    /** Explicit opt-in for model discovery against loopback/private network endpoints. */
    allowPrivateNetwork: z.boolean().optional(),
    contextWindowTokens: z.number().int().positive().max(10_000_000).optional(),
    pricing: PricingSchema.optional(),
    /**
     * 传输层：鉴权风格、附加头、附加 query（Azure 的 api-version、企业网关的路由头）。
     * 与协议无关，详见 shared/transport.ts。
     */
    ...TransportFields,
  })
  .strict()

export const ModelProfilesSchema = z.record(ModelProfileIdSchema, ModelProfileSchema)

export type ModelProfile = z.infer<typeof ModelProfileSchema>
export type ModelProfileInput = z.input<typeof ModelProfileSchema>
export type ModelProfiles = z.infer<typeof ModelProfilesSchema>

/** 各协议的默认端点；档案省略 baseUrl 时使用。 */
export function defaultBaseUrl(provider: ModelProtocol): string {
  return provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'
}

/** 档案实际使用的端点（省略 baseUrl 时回退到协议默认地址）。 */
export function profileBaseUrl(profile: Pick<ModelProfile, 'provider' | 'baseUrl'>): string {
  return profile.baseUrl ?? defaultBaseUrl(profile.provider)
}

/** 档案实际要求的鉴权策略（anthropic 一律需要 Key，openai-compat 默认允许匿名）。 */
export function profileAuthRequired(
  profile: Pick<ModelProfile, 'provider' | 'authRequired'>,
): boolean {
  if (profile.provider === 'anthropic') return true
  return profile.authRequired ?? false
}

/** 档案实际使用的鉴权风格（省略时按 provider 推导）。 */
export function profileAuthStyle(
  profile: Pick<ModelProfile, 'provider' | 'authStyle'>,
): ModelAuthStyle {
  return profile.authStyle ?? defaultAuthStyle(profile.provider)
}
