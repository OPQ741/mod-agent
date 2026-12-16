import { z } from 'zod'
import { HttpUrlSchema } from './url'
import { TransportFields, defaultAuthStyle } from './transport'

export const ModelProtocolSchema = z.enum(['anthropic', 'openai-compat'])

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

export const ModelProfileSchema = z
  .object({
    id: ModelProfileIdSchema,
    name: z.string().trim().min(1).max(100).optional(),
    /** Credential slot in ~/.mod/credentials.json; defaults to this profile id when activated. */
    credentialRef: ModelProfileIdSchema.optional(),
    provider: ModelProtocolSchema,
    model: z.string().trim().min(1).max(200),
    baseUrl: ModelBaseUrlSchema,
    authRequired: z.boolean().default(false),
    /** Explicit opt-in for model discovery against loopback/private network endpoints. */
    allowPrivateNetwork: z.boolean().default(false),
    contextWindowTokens: z.number().int().positive().max(10_000_000).optional(),
    pricing: PricingSchema.optional(),
    /**
     * 传输层：鉴权风格、附加头、附加 query（Azure 的 api-version、企业网关的路由头）。
     * 与协议无关，详见 shared/transport.ts。
     */
    ...TransportFields,
  })
  .strict()

export type ModelProfile = z.infer<typeof ModelProfileSchema>
export type ModelProfileInput = z.input<typeof ModelProfileSchema>

/**
 * 把画像翻译成用户 settings 里该改哪几个字段。
 *
 * 只做映射，不落盘。
 */
export function profileToSettingsPatch(profile: ModelProfile) {
  return {
    model: profile.model,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    authRequired: profile.authRequired,
    credentialRef: profile.credentialRef ?? profile.id,
    // 传输层要一起切换并显式归一化：只切 model/baseUrl 会残留旧的鉴权风格
    // （如 Azure 的 `api-key`）导致 401。`authStyle` 总是写具体值；
    // 未声明的附加头/query 用 `null` 清空（合并语义里 `null` 删除键，`undefined` 表示未提及）。
    authStyle: profile.authStyle ?? defaultAuthStyle(profile.provider),
    extraHeaders: profile.extraHeaders ?? null,
    extraQuery: profile.extraQuery ?? null,
    ...(profile.contextWindowTokens
      ? { limits: { contextWindowTokens: profile.contextWindowTokens } }
      : {}),
    ...(profile.pricing ? { pricing: profile.pricing } : {}),
  }
}
