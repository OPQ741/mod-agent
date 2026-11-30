/**
 * 本地模型凭证文件。
 *
 * 为什么单独一个文件而不是塞进 settings.json：
 * - settings 会被 `mod config show` 打印，凭证不能走这条路径；
 * - 凭证需要更严格的权限与更小的读写面，避免任何配置诊断顺手把它带出来。
 *
 * 文件位置固定为 `~/.mod/credentials`，不上命令行、不进仓库、不进日志。
 * 环境变量仍然优先：CI 用 env 覆盖，本地开发才落到这个文件。
 */

import { promises as fs } from "node:fs"
import path from "node:path"
import os from "node:os"
import { z } from "zod"
import { HttpUrlSchema } from "../config/settings.js"

export type StoredProviderId = "anthropic" | "openai-compat"

const StoredProviderSchema = z.object({
  apiKey: z.string().min(1).optional(),
  baseUrl: HttpUrlSchema.optional(),
})

export const StoredCredentialsSchema = z.object({
  version: z.literal(1).default(1),
  provider: z.enum(["anthropic", "openai-compat"]).optional(),
  anthropic: StoredProviderSchema.optional(),
  openai: StoredProviderSchema.optional(),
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
  return "~/.mod/credentials"
}

export function credentialsFilePath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".mod", "credentials")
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
    raw = await fs.readFile(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path: file }
    return { path: file, error: err instanceof Error ? err.message : String(err) }
  }

  try {
    const parsed = StoredCredentialsSchema.safeParse(JSON.parse(raw))
    if (!parsed.success)
      return { path: file, error: "格式不合法（需要 version/provider/API Key 字段）" }
    return { path: file, values: parsed.data }
  } catch {
    return { path: file, error: "不是合法的 JSON" }
  }
}

export interface SaveCredentialsInput {
  provider: StoredProviderId
  apiKey: string
  baseUrl?: string
}

/**
 * 写入 / 更新凭证文件。
 *
 * 原子写：先写同目录临时文件，再 rename 覆盖，避免进程中断留下半截 JSON。
 * 权限在 POSIX 上是 0600；Windows 的 mode 不是 ACL，最终仍依赖用户目录权限。
 */
export async function saveCredentials(
  input: SaveCredentialsInput,
  homeDir: string = os.homedir(),
): Promise<string> {
  const file = credentialsFilePath(homeDir)
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => {
    // Windows 上 chmod 对目录基本无效；不让权限设置挡住首次配置
  })

  const existing = await loadCredentials(homeDir)
  const next: StoredCredentials = {
    version: 1,
    ...(existing.values ?? {}),
    provider: input.provider,
  }
  if (input.provider === "anthropic") {
    next.anthropic = {
      ...(next.anthropic ?? {}),
      apiKey: input.apiKey,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    }
  } else {
    next.openai = {
      ...(next.openai ?? {}),
      apiKey: input.apiKey,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    }
  }

  const tmp = `${file}.${process.pid}.tmp`
  // 写入前用同一份 schema 校验：坏端点应当在落盘前被拒，而不是写进去后整份读不出来
  StoredCredentialsSchema.parse(next)
  try {
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    await fs.chmod(tmp, 0o600).catch(() => undefined)
    await fs.rename(tmp, file)
    await fs.chmod(file, 0o600).catch(() => undefined)
    return file
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
}
