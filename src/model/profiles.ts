/**
 * 用户级模型 Profile 注册表。
 *
 * Profile 描述一次可复用的模型连接（协议、模型 ID、端点与可选画像元数据）；
 * API Key 仍只存放在 ~/.mod/credentials 的 provider 槽位中，绝不写入此文件。
 */
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { z } from "zod"
import { HttpUrlSchema, saveUserSettings } from "../config/settings.js"
import { loadCredentials } from "../cli/credentials.js"

export const ModelProtocolSchema = z.enum(["anthropic", "openai-compat"])

const PricingSchema = z.object({
  inputUsdPerMTok: z.number().nonnegative(),
  outputUsdPerMTok: z.number().nonnegative(),
  cacheReadUsdPerMTok: z.number().nonnegative().optional(),
  cacheWriteUsdPerMTok: z.number().nonnegative().optional(),
}).strict()

export const ModelProfileSchema = z.object({
  id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  name: z.string().trim().min(1).max(100).optional(),
  provider: ModelProtocolSchema,
  model: z.string().trim().min(1).max(200),
  baseUrl: HttpUrlSchema,
  contextWindowTokens: z.number().int().positive().max(10_000_000).optional(),
  pricing: PricingSchema.optional(),
}).strict()

export const ModelProfilesFileSchema = z.object({
  version: z.literal(1),
  profiles: z.array(ModelProfileSchema).max(100),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>()
  for (const profile of value.profiles) {
    if (seen.has(profile.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["profiles"],
        message: `重复的 profile id：${profile.id}`,
      })
    }
    seen.add(profile.id)
  }
})

export type ModelProfile = z.infer<typeof ModelProfileSchema>
export type ModelProfilesFile = z.infer<typeof ModelProfilesFileSchema>

export function modelProfilesPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".mod", "models.json")
}

export async function loadModelProfiles(homeDir: string = os.homedir()): Promise<ModelProfilesFile> {
  const file = modelProfilesPath(homeDir)
  let raw: string
  try {
    raw = await fs.readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, profiles: [] }
    throw new Error(`无法读取模型配置 ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new Error(`模型配置 ${file} 不是合法 JSON；请备份后修复或删除该文件`)
  }
  const parsed = ModelProfilesFileSchema.safeParse(json)
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")
    throw new Error(`模型配置 ${file} 校验失败：${detail}`)
  }
  return parsed.data
}

export async function saveModelProfiles(
  profiles: ModelProfilesFile,
  homeDir: string = os.homedir(),
): Promise<string> {
  const checked = ModelProfilesFileSchema.parse(profiles)
  const file = modelProfilesPath(homeDir)
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => undefined)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.writeFile(tmp, `${JSON.stringify(checked, null, 2)}\\n`, { mode: 0o600 })
    await fs.chmod(tmp, 0o600).catch(() => undefined)
    await fs.rename(tmp, file)
    await fs.chmod(file, 0o600).catch(() => undefined)
    return file
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
}

export async function useModelProfile(
  profile: ModelProfile,
  homeDir: string = os.homedir(),
): Promise<string> {
  return saveUserSettings({
    model: profile.model,
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    ...(profile.contextWindowTokens
      ? { limits: { contextWindowTokens: profile.contextWindowTokens } }
      : {}),
    ...(profile.pricing ? { pricing: profile.pricing } : {}),
  }, homeDir)
}

export interface ModelConnectionTest {
  ok: boolean
  status?: number
  endpoint: string
  message: string
  availableModels?: string[]
}

function modelsEndpoint(profile: ModelProfile): string {
  const url = new URL(profile.baseUrl)
  const basePath = url.pathname.replace(/\\/+$/, "")
  if (profile.provider === "anthropic") {
    url.pathname = basePath.endsWith("/v1") ? `${basePath}/models` : `${basePath}/v1/models`
  } else {
    url.pathname = basePath.endsWith("/v1") ? `${basePath}/models` : `${basePath}/v1/models`
  }
  url.search = ""
  url.hash = ""
  return url.toString()
}

/**
 * 只探测标准模型列表端点，不发送推理请求、不产生 token 费用。
 * 某些兼容服务不实现 /models；404/405 会明确提示“探测端点不支持”，
 * 不能据此判定 chat/completions 不可用。
 */
export async function testModelProfileConnection(
  profile: ModelProfile,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  fetcher: typeof fetch = fetch,
): Promise<ModelConnectionTest> {
  const stored = await loadCredentials(homeDir)
  if (stored.error) {
    return { ok: false, endpoint: modelsEndpoint(profile), message: `凭证文件读取失败：${stored.error}` }
  }
  const envKey = profile.provider === "anthropic" ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY
  const fileKey = profile.provider === "anthropic"
    ? stored.values?.anthropic?.apiKey
    : stored.values?.openai?.apiKey
  const apiKey = envKey ?? fileKey
  if (profile.provider === "anthropic" && !apiKey) {
    return { ok: false, endpoint: modelsEndpoint(profile), message: "缺少 ANTHROPIC_API_KEY 或 ~/.mod/credentials 中的 anthropic.apiKey" }
  }

  const endpoint = modelsEndpoint(profile)
  const headers: Record<string, string> = { accept: "application/json" }
  if (profile.provider === "anthropic") {
    headers["x-api-key"] = apiKey as string
    headers["anthropic-version"] = "2023-06-01"
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
  }

  try {
    const response = await fetcher(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) {
      const message = response.status === 401 || response.status === 403
        ? "鉴权失败：请检查 API Key、权限或服务商账号状态"
        : response.status === 404 || response.status === 405
          ? "服务未提供标准模型列表接口；这不代表 Chat Completions / Messages 接口不可用"
          : `模型列表接口返回 HTTP ${response.status}`
      return { ok: false, status: response.status, endpoint, message }
    }
    let availableModels: string[] | undefined
    try {
      const payload: unknown = await response.json()
      if (typeof payload === "object" && payload !== null && "data" in payload && Array.isArray(payload.data)) {
        availableModels = payload.data.flatMap((item) =>
          typeof item === "object" && item !== null && "id" in item && typeof item.id === "string"
            ? [item.id]
            : [],
        )
      }
    } catch {
      // 某些代理返回空 body；HTTP 成功仍代表连通性探测成功。
    }
    const modelFound = availableModels?.includes(profile.model)
    return {
      ok: true,
      status: response.status,
      endpoint,
      message: modelFound === false
        ? `连接成功，但模型列表中未发现 ${profile.model}；请确认模型 ID 是否为服务商自定义别名`
        : "连接成功；该探测只验证模型列表接口，不代表实际推理/工具调用能力已验证",
      ...(availableModels ? { availableModels } : {}),
    }
  } catch (error) {
    const message = error instanceof Error && error.name === "TimeoutError"
      ? "连接超时（10 秒）；请检查网络、DNS、代理和服务端状态"
      : `连接失败：${error instanceof Error ? error.message : String(error)}`
    return { ok: false, endpoint, message }
  }
}
