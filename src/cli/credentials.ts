/**
 * 本地模型凭证文件 `~/.mod/credentials.json`。
 *
 * 只存 API Key，按凭证槽位（credentialRef）组织：
 * - 首次引导 / `mod config set-key` 写入 provider 槽位（`anthropic` / `openai-compat`）；
 * - `mod models set-key <id>` 写入档案槽位（默认用档案 ID，可用 `credentialRef` 指定）。
 *
 * 非密配置（provider / baseUrl / model / 档案 / 工作区信任）统一放在 `~/.mod/settings.json`。
 * 文件不上命令行、不进仓库、不进日志。环境变量优先于本文件。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { z } from 'zod'
import { errnoCode } from '../shared/guards'

export type StoredProviderId = 'anthropic' | 'openai-compat'

const CredentialSlotSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)

export const StoredCredentialsSchema = z
  .object({
    keys: z.record(CredentialSlotSchema, z.string().trim().min(1).max(4_096)),
  })
  .strict()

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
  return '~/.mod/credentials.json'
}

export function credentialsFilePath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.mod', 'credentials.json')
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
    if (!parsed.success)
      return { path: file, error: '格式不合法（需要 keys: { "<槽位>": "<API Key>" }）' }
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

/** 保存一个槽位的 Key，保留文件里其它槽位的 Key。 */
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
  return saveKey(credentialRef, apiKey, homeDir)
}

/** 写入 provider 槽位（`anthropic` / `openai-compat`），保留其它 Key。 */
export async function saveCredentials(
  input: SaveCredentialsInput,
  homeDir: string = os.homedir(),
): Promise<string> {
  const apiKey = input.apiKey.trim()
  if (apiKey.length === 0 || apiKey.length > 4_096) {
    throw new Error('API Key 不能为空且不能超过 4096 个字符')
  }
  return saveKey(input.provider, apiKey, homeDir)
}

async function saveKey(slot: string, apiKey: string, homeDir: string): Promise<string> {
  const existing = await loadCredentials(homeDir)
  if (existing.error) {
    throw new Error(`凭证文件无法安全更新：${existing.error}`)
  }
  const keys = { ...(existing.values?.keys ?? {}), [slot]: apiKey }
  return writeCredentials({ keys }, homeDir)
}

/** 原子写：先写同目录临时文件，再 rename 覆盖，避免进程中断留下半截 JSON。 */
async function writeCredentials(values: StoredCredentials, homeDir: string): Promise<string> {
  const file = credentialsFilePath(homeDir)
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => {
    // Windows 上 chmod 对目录基本无效，不让它挡住首次配置
  })

  // 写入前用同一份 schema 校验，坏数据在落盘前拒绝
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
