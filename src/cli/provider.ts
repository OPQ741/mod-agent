/**
 * 模型 Provider 装配。
 *
 * 一条硬规矩（security.md §5）：**凭证只从配置或环境变量读，绝不做命令行参数** ——
 * 否则密钥会直接出现在进程列表和 shell history 里。所以这里没有 `--api-key` 这种东西，
 * `doctor` 也只报告"有 / 没有"，从不回显内容。
 */

import { promises as fs } from "node:fs"
import os from "node:os"
import { AnthropicProvider } from "../model/anthropic.js"
import { OpenAICompatProvider } from "../model/openai-compat.js"
import { ScriptedProvider } from "../model/scripted.js"
import type { ModelProvider } from "../model/types.js"
import type { ScriptStep } from "../model/scripted.js"
import type { Settings } from "../config/settings.js"
import { resolveModelProfile } from "../model/catalog.js"
import { DecisionSchema } from "../shared/contracts.js"
import {
  credentialsFilePath,
  displayCredentialsPath,
  loadCredentials,
  type StoredCredentials,
} from "./credentials.js"

export type ProviderId = "anthropic" | "openai-compat" | "scripted"

export type CredentialSource = "env" | "file" | "none"

export interface ProviderAuth {
  id: ProviderId
  /** 是否拿到了该后端需要的凭证（只报有无，不含内容）。 */
  credentialsPresent: boolean
  /** 该后端是否**必须**有凭证；OpenAI 兼容端点可能允许匿名。 */
  authRequired: boolean
  /** 凭证来自环境变量、本地文件还是完全没有。 */
  credentialSource?: CredentialSource
  /** 本地凭证文件路径，仅用于诊断；不包含内容。 */
  credentialsPath?: string
  /** 诊断信息：缺什么、为什么退回某个后端。 */
  notes: string[]
  /** 缺失时该设置哪个环境变量。 */
  credentialEnv?: string
  /** 代理 / 自建端点使用的 base URL 环境变量。 */
  baseUrlEnv?: string
}

export interface ProviderResolution extends ProviderAuth {
  provider: ModelProvider
}

export interface ResolveProviderOptions {
  settings: Settings
  env: NodeJS.ProcessEnv
  /** 离线脚本（回放用）：给了就优先走 scripted。 */
  script?: readonly ScriptStep[]
  /** 测试可注入；默认 `os.homedir()`。 */
  homeDir?: string
}

/** 环境变量里的凭证名，集中一处，避免散落到各命令里。 */
export const CREDENTIAL_ENV = {
  anthropicKey: "ANTHROPIC_API_KEY",
  anthropicBaseUrl: "ANTHROPIC_BASE_URL",
  openaiKey: "OPENAI_API_KEY",
  openaiBaseUrl: "OPENAI_BASE_URL",
  providerOverride: "MOD_AGENT_PROVIDER",
} as const

export async function resolveProvider(
  options: ResolveProviderOptions,
): Promise<ProviderResolution> {
  const { settings, env } = options
  const homeDir = options.homeDir ?? os.homedir()
  const notes: string[] = []
  const stored = await loadCredentials(homeDir)
  const saved = stored.values
  if (stored.error) {
    notes.push(`${displayCredentialsPath()} 无法读取：${stored.error}`)
  }
  /**
   * 费用单价：显式配置 > 模型画像参考价。
   *
   * 放在这里统一求值，而不是让每个 provider 自己查模型名 —— provider 只知道协议，
   * 不该知道"这个模型卖多少钱"。
   */
  const pricing = settings.pricing ?? resolveModelProfile(settings.model).pricing

  if (options.script && options.script.length > 0) {
    notes.push("scripted provider: 回放固定决策，不联网")
    return {
      provider: new ScriptedProvider(options.script, {
        model: settings.model ?? "scripted",
        // 回放也走流式：否则 CLI 的流式渲染路径只能用真实端点验证，离线测试覆盖不到
        streaming: true,
        pricing,
      }),
      id: "scripted",
      credentialsPresent: true,
      authRequired: false,
      credentialSource: "none",
      credentialsPath: stored.path,
      notes,
    }
  }

  const id = inferProviderId(settings, env, notes, saved?.provider)
  if (id === "anthropic") {
    const envKey = env[CREDENTIAL_ENV.anthropicKey]
    const fileKey = saved?.anthropic?.apiKey
    const apiKey = envKey ?? fileKey
    const baseUrl =
      settings.baseUrl ?? env[CREDENTIAL_ENV.anthropicBaseUrl] ?? saved?.anthropic?.baseUrl
    const credentialSource: CredentialSource = envKey ? "env" : fileKey ? "file" : "none"
    if (!apiKey) {
      notes.push(
        `缺少模型凭证：设置 ${CREDENTIAL_ENV.anthropicKey}，或运行交互式首次配置写入 ${displayCredentialsPath()}`,
      )
    }
    return {
      provider: new AnthropicProvider({ apiKey, pricing, ...(baseUrl ? { baseUrl } : {}) }),
      id,
      credentialsPresent: Boolean(apiKey),
      authRequired: true,
      credentialSource,
      credentialsPath: credentialsFilePath(homeDir),
      credentialEnv: CREDENTIAL_ENV.anthropicKey,
      baseUrlEnv: CREDENTIAL_ENV.anthropicBaseUrl,
      notes,
    }
  }

  const envKey = env[CREDENTIAL_ENV.openaiKey]
  const fileKey = saved?.openai?.apiKey
  const apiKey = envKey ?? fileKey
  const baseUrl =
    settings.baseUrl ??
    env[CREDENTIAL_ENV.openaiBaseUrl] ??
    saved?.openai?.baseUrl ??
    "https://api.openai.com/v1"
  const credentialSource: CredentialSource = envKey ? "env" : fileKey ? "file" : "none"
  if (!apiKey) notes.push(`未设置 ${CREDENTIAL_ENV.openaiKey}（部分兼容端点允许为空）`)
  return {
    provider: new OpenAICompatProvider({ baseUrl, pricing, ...(apiKey ? { apiKey } : {}) }),
    id,
    credentialsPresent: Boolean(apiKey),
    // 兼容端点（本地 Ollama / vLLM 等）可以无鉴权；不能在这里硬拦
    authRequired: false,
    credentialSource,
    credentialsPath: credentialsFilePath(homeDir),
    credentialEnv: CREDENTIAL_ENV.openaiKey,
    baseUrlEnv: CREDENTIAL_ENV.openaiBaseUrl,
    notes,
  }
}

function inferProviderId(
  settings: Settings,
  env: NodeJS.ProcessEnv,
  notes: string[],
  savedProvider?: StoredCredentials["provider"],
): Exclude<ProviderId, "scripted"> {
  const explicit = settings.provider ?? env[CREDENTIAL_ENV.providerOverride]
  if (explicit) {
    const normalized = explicit.toLowerCase()
    if (normalized.startsWith("anthropic")) return "anthropic"
    if (normalized.startsWith("openai") || normalized.startsWith("openai-compat"))
      return "openai-compat"
    notes.push(`未知 provider "${explicit}"，按模型名推断`)
  }

  // 没有显式 provider 时，环境变量里只有一个 Key 就说明用户想用哪个后端。
  const hasAnthropicKey = Boolean(env[CREDENTIAL_ENV.anthropicKey])
  const hasOpenAIKey = Boolean(env[CREDENTIAL_ENV.openaiKey])
  if (hasAnthropicKey && !hasOpenAIKey) return "anthropic"
  if (hasOpenAIKey && !hasAnthropicKey) return "openai-compat"

  // 再次是首次配置保存的 provider，最后才按模型名前缀推断。
  if (savedProvider) return savedProvider
  const model = (settings.model ?? "").toLowerCase()
  if (
    model.startsWith("gpt") ||
    model.startsWith("o1") ||
    model.startsWith("o3") ||
    model.startsWith("deepseek")
  ) {
    return "openai-compat"
  }
  return "anthropic"
}

/**
 * 读取离线脚本文件（回放模式）。
 *
 * 文件内容是一串 `Decision`（tool_use / final / ask）。用它可以在完全不联网、
 * 不花一分钱的前提下把 CLI 与循环端到端跑一遍，CI 里尤其重要。
 */
export async function loadScriptFile(file: string): Promise<ScriptStep[]> {
  const raw = await fs.readFile(file, "utf8")
  const parsed: unknown = JSON.parse(raw)
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.map((item, index) => {
    const result = DecisionSchema.safeParse(item)
    if (!result.success) {
      throw new Error(`Invalid decision at index ${index} in ${file}: ${result.error.message}`)
    }
    return result.data
  })
}

/**
 * 凭证缺失时给用户的可操作说明。
 *
 * 放在这里而不是 provider 内部：provider 只负责协议，不该知道
 * "用户当前用的是 PowerShell 还是 bash"，也不该把环境变量名重复写一遍。
 */
export function formatMissingCredentials(auth: ProviderAuth): string {
  const envName = auth.credentialEnv ?? "对应后端的 API Key"
  const credentialsPath = displayCredentialsPath()
  return [
    "[未配置模型凭证]",
    `当前后端：${auth.id}`,
    `需要：环境变量 ${envName}，或本地文件 ${credentialsPath}`,
    "",
    "交互式运行会在首次启动时引导写入；非交互 / CI 用环境变量：",
    `  $env:${envName} = "..."`,
    "  npm run cli",
    "",
    "自检：/doctor（已启动会话内）或 mod doctor（新终端）",
    "说明：ask / plan / edit / autopilot 都需要模型凭证；/help、/doctor、/diff 等本地命令不需要。",
  ].join("\n")
}
