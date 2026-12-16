/**
 * 本地模型凭证文件。
 *
 * 单独成文件而不放进 settings.json：
 * - settings 会被 `mod config show` 打印，凭证不能走这条路径；
 * - 凭证需要更严格的权限和更小的读写面。
 *
 * 这里只存 API Key（按后端分槽）。`provider` / `baseUrl` 属于运行配置，
 * 归属 `~/.mod/settings.json`。
 *
 * 文件位置固定为 `~/.mod/credentials`，不上命令行、不进仓库、不进日志。
 * 环境变量优先：CI 用 env 覆盖，本地开发才落到这个文件。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { z } from 'zod'
import { errnoCode } from '../shared/guards'

export type StoredProviderId = 'anthropic' | 'openai-compat'

const StoredProviderSchema = z.object({
  apiKey: z.string().min(1).optional(),
})

const ProfileCredentialSchema = z
  .object({
    apiKey: z.string().trim().min(1).max(4_096),
  })
  .strict()

export const StoredCredentialsSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]).default(1),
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
 * 不 throw：凭证缺失或损坏不应让 CLI 在启动阶段崩溃，
 * 调用方按没有文件处理并给出引导；损坏原因放进 `error`。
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
    if (!parsed.success) return { path: file, error: '格式不合法（需要 version / API Key 字段）' }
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
  const next = buildCredentials(existing.values)
  next.version = 2
  next.profiles = { ...(next.profiles ?? {}), [credentialRef]: { apiKey } }
  return writeCredentials(next, homeDir)
}

/** 从已有文件内容构造新的凭证对象：只保留 API Key 槽位。 */
function buildCredentials(values: StoredCredentials | undefined): StoredCredentials {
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
    // Windows 上 chmod 对目录基本无效，不让它挡住首次配置
  })

  // 写入前用同一份 schema 校验，坏端点在落盘前拒绝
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
 * 只写 Key：provider 只用来决定写哪个槽位，不落盘。更新时保留另一个后端的 Key。
 */
export async function saveCredentials(
  input: SaveCredentialsInput,
  homeDir: string = os.homedir(),
): Promise<string> {
  const existing = await loadCredentials(homeDir)
  if (existing.error) {
    throw new Error(`凭证文件无法安全更新：${existing.error}`)
  }
  const next = buildCredentials(existing.values)
  if (input.provider === 'anthropic') next.anthropic = { apiKey: input.apiKey }
  else next.openai = { apiKey: input.apiKey }
  return writeCredentials(next, homeDir)
}
