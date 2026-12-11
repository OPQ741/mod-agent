/**
 * 本地模型凭证文件。
 *
 * 为什么单独一个文件而不是塞进 settings.json：
 * - settings 会被 `mod config show` 打印，凭证不能走这条路径；
 * - 凭证需要更严格的权限与更小的读写面，避免任何配置诊断顺手把它带出来。
 *
 * **这里只存 API Key**（按后端分槽）。`provider` / `baseUrl` 属于运行配置，
 * 唯一归属是 `~/.mod/settings.json`；旧版本曾写在这两个文件里，读取时仍兼容，
 * 由 `migrateLegacyCredentials()` 在下次启动搬走并从本文件删除。
 *
 * 文件位置固定为 `~/.mod/credentials`，不上命令行、不进仓库、不进日志。
 * 环境变量仍然优先：CI 用 env 覆盖，本地开发才落到这个文件。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { z } from 'zod'
import { HttpUrlSchema } from '../config/settings'
import { errnoCode } from '../shared/guards'

export type StoredProviderId = 'anthropic' | 'openai-compat'

/** 凭证文件里的槽位名（`openai` 槽服后 `openai-compat` 后端）。 */
export type CredentialSlot = 'anthropic' | 'openai'

const StoredProviderSchema = z.object({
  apiKey: z.string().min(1).optional(),
  /** @deprecated 端点已迁移到 settings.baseUrl；保留仅为读取旧文件。 */
  baseUrl: HttpUrlSchema.optional(),
})

const ProfileCredentialSchema = z
  .object({
    apiKey: z.string().trim().min(1).max(4_096),
  })
  .strict()

export const StoredCredentialsSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]).default(1),
  /** @deprecated provider 已迁移到 settings.provider；保留仅为读取旧文件。 */
  provider: z.enum(['anthropic', 'openai-compat']).optional(),
  anthropic: StoredProviderSchema.optional(),
  openai: StoredProviderSchema.optional(),
  /** 按 Model Profile 独立保存的凭证，避免多个 OpenAI-compatible 网关共用一个 Key。 */
  profiles: z
    .record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/), ProfileCredentialSchema)
    .optional(),
})

export type StoredCredentials = z.infer<typeof StoredCredentialsSchema>

export interface LoadedCredentials {
  /** 文件路径（不包含内容）。 */
  path: string
  /** 解析成功时的值；文件不存在或损坏时为 undefined。 */
  values?: StoredCredentials
  /** 文件存在但读不了 / 解析失败时的可读原因；不包含文件内容。 */
  error?: string
}

/** 展示给用户的固定路径，不暴露实际 HOME。 */
export function displayCredentialsPath(): string {
  return '~/.mod/credentials'
}

export function credentialsFilePath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.mod', 'credentials')
}

/**
 * 读取凭证文件。
 *
 * 这里刻意不 throw：凭证缺失/损坏不应该让 CLI 在启动阶段崩掉，
 * 调用方会把它当成“没有文件”并给出引导；损坏原因单独放进 `error`。
 */
export async function loadCredentials(homeDir: string = os.homedir()): Promise<LoadedCredentials> {
  const file = credentialsFilePath(homeDir)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { path: file }
    return { path: file, error: err instanceof Error ? err.message : String(err) }
  }

  try {
    const parsed = StoredCredentialsSchema.safeParse(JSON.parse(raw))
    if (!parsed.success)
      return { path: file, error: '格式不合法（需要 version/provider/API Key 字段）' }
    return { path: file, values: parsed.data }
  } catch {
    return { path: file, error: '不是合法的 JSON' }
  }
}

export interface SaveCredentialsInput {
  provider: StoredProviderId
  apiKey: string
}

export interface SaveProfileCredentialInput {
  credentialRef: string
  apiKey: string
}

/** Save one profile-scoped key without replacing provider-wide or other profile credentials. */
export async function saveProfileCredential(
  input: SaveProfileCredentialInput,
  homeDir: string = os.homedir(),
): Promise<string> {
  const credentialRef = input.credentialRef.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(credentialRef)) {
    throw new Error('credentialRef 必须是 1-64 位字母、数字、点、下划线或连字符')
  }
  const apiKey = input.apiKey.trim()
  if (apiKey.length === 0 || apiKey.length > 4_096) {
    throw new Error('API Key 不能为空且不能超过 4096 个字符')
  }
  const existing = await loadCredentials(homeDir)
  if (existing.error) {
    throw new Error(`凭证文件无法安全更新：${existing.error}`)
  }
  const next = withoutLegacyFields(existing.values)
  next.version = 2
  next.profiles = { ...(next.profiles ?? {}), [credentialRef]: { apiKey } }
  return writeCredentials(next, homeDir)
}

/** 只保留 API Key 槽位：任何废弃字段（provider/baseUrl）都不再写回文件。 */
function withoutLegacyFields(values: StoredCredentials | undefined): StoredCredentials {
  const profiles = values?.profiles ? structuredClone(values.profiles) : undefined
  const next: StoredCredentials = { version: profiles ? 2 : 1 }
  if (values?.anthropic?.apiKey) next.anthropic = { apiKey: values.anthropic.apiKey }
  if (values?.openai?.apiKey) next.openai = { apiKey: values.openai.apiKey }
  if (profiles && Object.keys(profiles).length > 0) next.profiles = profiles
  return next
}

/** 原子写：先写同目录临时文件，再 rename 覆盖，避免进程中断留下半截 JSON。 */
async function writeCredentials(values: StoredCredentials, homeDir: string): Promise<string> {
  const file = credentialsFilePath(homeDir)
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => {
    // Windows 上 chmod 对目录基本无效；不让权限设置挡住首次配置
  })

  // 写入前用同一份 schema 校验：坏端点应当在落盘前被拒，而不是写进去后整份读不出来
  StoredCredentialsSchema.parse(values)

  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.writeFile(tmp, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 })
    await fs.chmod(tmp, 0o600).catch(() => undefined)
    await fs.rename(tmp, file)
    await fs.chmod(file, 0o600).catch(() => undefined)
    return file
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
}

/**
 * 写入 / 更新凭证文件。
 *
 * 只写 Key：provider 只用来决定写哪个槽位，不落盘。更新时保留另一个后端的
 * Key，但会顺手丢掉旧版本留下的 provider/baseUrl（它们已迁到 settings）。
 */
export async function saveCredentials(
  input: SaveCredentialsInput,
  homeDir: string = os.homedir(),
): Promise<string> {
  const existing = await loadCredentials(homeDir)
  if (existing.error) {
    throw new Error(`凭证文件无法安全更新：${existing.error}`)
  }
  const next = withoutLegacyFields(existing.values)
  if (input.provider === 'anthropic') next.anthropic = { apiKey: input.apiKey }
  else next.openai = { apiKey: input.apiKey }
  return writeCredentials(next, homeDir)
}

/**
 * 删除旧版本遗留在凭证文件里的 `provider` / `baseUrl`。
 *
 * 返回是否真的改过文件。只在迁移成功（或 settings 已有对应值）后调用：
 * 先搬后删，失败时保留旧字段，运行行为不会因为迁移而变。
 *
 * `keepBaseUrl` 里的后端端点会原样保留：settings 只有一个全局 `baseUrl`，
 * 装不下"另一个后端"的端点；直接删掉等于在用户切回该后端时静默丢失配置。
 */
export async function stripDeprecatedCredentialFields(
  homeDir: string = os.homedir(),
  keepBaseUrl: readonly CredentialSlot[] = [],
): Promise<boolean> {
  const loaded = await loadCredentials(homeDir)
  const values = loaded.values
  if (!values) return false
  const keep = new Set(keepBaseUrl)
  const hasLegacy =
    values.provider !== undefined ||
    (values.anthropic?.baseUrl !== undefined && !keep.has('anthropic')) ||
    (values.openai?.baseUrl !== undefined && !keep.has('openai'))
  if (!hasLegacy) return false
  const next = withoutLegacyFields(values)
  if (keep.has('anthropic') && values.anthropic?.baseUrl) {
    next.anthropic = { ...next.anthropic, baseUrl: values.anthropic.baseUrl }
  }
  if (keep.has('openai') && values.openai?.baseUrl) {
    next.openai = { ...next.openai, baseUrl: values.openai.baseUrl }
  }
  await writeCredentials(next, homeDir)
  return true
}
