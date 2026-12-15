/**
 * 用户级模型 Profile 注册表。
 * API Key 不属于 Profile，只存放在 ~/.mod/credentials。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { HttpUrlSchema } from '../shared/url'
import { errnoCode } from '../shared/guards'
import { TransportFields, defaultAuthStyle } from '../shared/transport'

export const ModelProtocolSchema = z.enum(['anthropic', 'openai-compat'])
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
    id: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
    name: z.string().trim().min(1).max(100).optional(),
    /** Credential slot in ~/.mod/credentials; defaults to this profile id when activated. */
    credentialRef: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
      .optional(),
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
     *
     * 与协议正交 —— 同一份 Chat Completions 请求体，可以被 bearer、`api-key`、
     * 或带签名头的企业网关分别接受。详见 shared/transport.ts。
     */
    ...TransportFields,
  })
  .strict()

export const ModelProfilesFileSchema = z
  .object({
    version: z.literal(1),
    profiles: z.array(ModelProfileSchema).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>()
    for (const profile of value.profiles) {
      if (seen.has(profile.id))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['profiles'],
          message: `重复的 profile id：${profile.id}`,
        })
      seen.add(profile.id)
    }
  })

export type ModelProfile = z.infer<typeof ModelProfileSchema>
export type ModelProfilesFile = z.infer<typeof ModelProfilesFileSchema>
export type ModelProfilesFileInput = z.input<typeof ModelProfilesFileSchema>

export function modelProfilesPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.mod', 'models.json')
}

export async function loadModelProfiles(
  homeDir: string = os.homedir(),
): Promise<ModelProfilesFile> {
  const file = modelProfilesPath(homeDir)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { version: 1, profiles: [] }
    throw new Error(
      `无法读取模型配置 ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new Error(`模型配置 ${file} 不是合法 JSON；请备份后修复`)
  }
  const parsed = ModelProfilesFileSchema.safeParse(json)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new Error(`模型配置 ${file} 校验失败：${detail}`)
  }
  return parsed.data
}

export async function saveModelProfiles(
  profiles: ModelProfilesFileInput,
  homeDir: string = os.homedir(),
): Promise<string> {
  const checked = ModelProfilesFileSchema.parse(profiles)
  const file = modelProfilesPath(homeDir)
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => undefined)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.writeFile(tmp, `${JSON.stringify(checked, null, 2)}\n`, { mode: 0o600 })
    await fs.chmod(tmp, 0o600).catch(() => undefined)
    await fs.rename(tmp, file)
    await fs.chmod(file, 0o600).catch(() => undefined)
    return file
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
}

/**
 * 把画像翻译成"用户设置里该改哪几个字段"。
 *
 * **只做映射，不落盘。** 落盘是 cli 的事：模型层一旦自己写 `~/.mod/settings.json`，
 * 就同时知道了配置文件的路径、合并语义与写入失败怎么报——那属于 config，
 * 让它反向依赖 model 是明确的层间错误（architecture-layers.md §4）。
 *
 * 返回类型故意不写成 `SettingsInput`：那会把 config 的类型引回 model。
 * 结构兼容由调用点（cli）保证，那里同时看得见两边。
 */
export function profileToSettingsPatch(profile: ModelProfile) {
  return {
    model: profile.model,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    authRequired: profile.authRequired,
    credentialRef: profile.credentialRef ?? profile.id,
    /**
     * 传输层必须一起搬过去，而且要**显式归一化**。
     *
     * 只切 model/baseUrl 不切鉴权风格，是"看起来切了、请求还是 401"的经典来源：
     * 从 Azure 档案切回 Anthropic 时，残留的 `api-key` 风格会让请求发不出
     * `x-api-key`。所以 `authStyle` 永远写具体值；档案没声明的附加头/query
     * 用 `null` 显式清空（合并语义里 `null` = 删除键，`undefined` = 没提到）。
     */
    authStyle: profile.authStyle ?? defaultAuthStyle(profile.provider),
    extraHeaders: profile.extraHeaders ?? null,
    extraQuery: profile.extraQuery ?? null,
    ...(profile.contextWindowTokens
      ? { limits: { contextWindowTokens: profile.contextWindowTokens } }
      : {}),
    ...(profile.pricing ? { pricing: profile.pricing } : {}),
  }
}
