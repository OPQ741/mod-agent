/**
 * 交互式首次运行引导。
 *
 * 只在真实 TTY、交互模式、且当前 provider 必须凭证但没拿到时触发。
 * 非交互 / CI 绝不弹问，直接沿用现有的可操作错误提示。
 *
 * 写入分工（与 settings/credentials 的归属一致）：
 * - API Key → `~/.mod/credentials`（0600、不回显、只在隐藏输入里收）；
 * - provider / baseUrl / model → `~/.mod/settings.json`（与手写配置同一处）。
 * settings 已有的字段不覆盖 —— 用户显式配置优先于引导。
 */

import type { Settings } from "../config/settings.js"
import {
  applyScalarSettingsPatch,
  displaySettingsPath,
  saveUserSettings,
  type SettingsInput,
} from "../config/settings.js"
import type { TaskMode } from "../shared/contracts.js"
import type { CliIo } from "./io.js"
import { displayCredentialsPath, saveCredentials, type StoredProviderId } from "./credentials.js"
import { resolveProvider, type ProviderResolution } from "./provider.js"

export interface FirstRunSetupOptions {
  io: CliIo
  homeDir?: string
  settings: Settings
  env: NodeJS.ProcessEnv
  mode: TaskMode
  /** 当前解析出来的后端，作为选择菜单的默认项。 */
  defaultProvider: StoredProviderId
}

export interface FirstRunSetupResult {
  resolution: ProviderResolution
  /** 需要合并回本次运行配置的字段（文件已写入同一份）。 */
  patch: SettingsInput
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"

export async function runFirstRunSetup(
  options: FirstRunSetupOptions,
): Promise<FirstRunSetupResult | undefined> {
  const { io } = options
  io.out("\n首次运行：未检测到模型凭证。\n")

  const provider = await chooseProvider(io, options.defaultProvider)
  if (!provider) return undefined

  if (!io.askSecret) {
    io.err("当前终端不支持隐藏输入，无法安全地粘贴 API Key；请改用环境变量。\n")
    return undefined
  }

  const secret = await io.askSecret(
    `? 粘贴 API Key（输入不回显，仅写入 ${displayCredentialsPath()}，不进命令行参数） `,
  )
  // 隐藏输入走的是 raw 模式，没有回显也就没有换行；这里补一行，
  // 否则后面的“已就绪”会接在提示符同一行。
  io.out("\n")
  if (secret === null) {
    io.err("已取消首次配置。\n")
    return undefined
  }
  const apiKey = secret.trim()
  if (apiKey.length === 0) {
    io.out("已跳过首次配置；稍后可用 /doctor 查看配置状态。\n")
    return undefined
  }

  /**
   * provider / baseUrl / model 只写 settings，且不覆盖已有值。
   * 凭证文件里存不下这些字段，正是为了让它们只有一个家。
   */
  const patch: SettingsInput = {}
  if (!options.settings.provider) patch.provider = provider

  if (provider === "openai-compat" && !options.settings.baseUrl) {
    const answer = await askOpenAiBaseUrl(io)
    if (answer === null) {
      io.err("已取消首次配置。\n")
      return undefined
    }
    patch.baseUrl = answer
  }

  if (!options.settings.model) {
    const model = await askModelId(io)
    if (model) patch.model = model
  }

  try {
    await saveCredentials({ provider, apiKey }, options.homeDir)
  } catch (err) {
    // 这里只报告失败原因与路径，绝不把 apiKey 拼进错误
    io.err(
      `写入 ${displayCredentialsPath()} 失败：${err instanceof Error ? err.message : String(err)}\n`,
    )
    return undefined
  }

  if (Object.keys(patch).length > 0) {
    try {
      await saveUserSettings(patch, options.homeDir)
    } catch (err) {
      io.err(
        `写入 ${displaySettingsPath()} 失败：${err instanceof Error ? err.message : String(err)}；` +
          "Key 已保存，provider/baseUrl 请手动补上。\n",
      )
    }
  }

  const resolution = await resolveProvider({
    settings: applyScalarSettingsPatch(options.settings, patch),
    env: options.env,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  })
  if (resolution.authRequired && !resolution.credentialsPresent) {
    io.err(
      `凭证已写入，但当前配置仍解析到 ${resolution.id}，没有读到它的 Key；请检查 settings.provider / MOD_AGENT_PROVIDER，或运行 /doctor。\n`,
    )
    return undefined
  }

  const providerLabel =
    resolution.id === "anthropic"
      ? "Anthropic"
      : resolution.id === "openai-compat"
        ? "OpenAI 兼容"
        : resolution.id
  const effectiveModel = patch.model ?? options.settings.model
  io.out(
    `✓ 已就绪，供应商 ${providerLabel} · 模型 ${effectiveModel ?? "未指定（用 /model 或 --model 补上）"} · 模式 ${options.mode}\n`,
  )
  io.out(
    `凭证只写入 ${displayCredentialsPath()}（权限 0600，Key 不回显）；` +
      `provider/baseUrl/model 写入 ${displaySettingsPath()}。\n`,
  )
  return { resolution, patch }
}

async function chooseProvider(
  io: CliIo,
  defaultProvider: StoredProviderId,
): Promise<StoredProviderId | undefined> {
  const anthropicLabel = defaultProvider === "anthropic" ? "Anthropic（默认）" : "Anthropic"
  const openaiLabel = defaultProvider === "openai-compat" ? "OpenAI 兼容（默认）" : "OpenAI 兼容"
  const question = `? 选择模型供应商  1) ${anthropicLabel}  2) ${openaiLabel}  0) 稍后配置 `

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = await io.ask(question)
    if (answer === null) return undefined
    const normalized = answer.trim().toLowerCase()
    if (normalized === "") return defaultProvider
    if (normalized === "1" || normalized === "anthropic") {
      return "anthropic"
    }
    if (normalized === "2" || normalized === "openai" || normalized === "openai-compat") {
      return "openai-compat"
    }
    if (normalized === "0" || normalized === "skip" || normalized === "s") {
      io.out("已跳过首次配置；稍后可用 /doctor 查看配置状态。\n")
      return undefined
    }
    io.err("请输入 1、2 或 0。\n")
  }
  io.err("连续三次输入无法识别，已跳过首次配置。\n")
  return undefined
}

async function askOpenAiBaseUrl(io: CliIo): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = await io.ask(`? Base URL（默认 ${DEFAULT_OPENAI_BASE_URL}） `)
    if (answer === null) return null
    const trimmed = answer.trim()
    if (trimmed.length === 0) return DEFAULT_OPENAI_BASE_URL
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        io.err("Base URL 必须是 http(s) 地址。\n")
        continue
      }
      if (parsed.username || parsed.password) {
        io.err("Base URL 不要内嵌用户名/密码；凭证只放环境变量或逐次输入。\n")
        continue
      }
      return trimmed.replace(/\/+$/, "")
    } catch {
      io.err("Base URL 不是合法地址。\n")
    }
  }
  io.err("Base URL 连续三次不合法，已取消首次配置。\n")
  return null
}

/** 模型 id 是唯一没法猜的配置：留空就明确跳过，由后续任务预检提示补。 */
async function askModelId(io: CliIo): Promise<string | undefined> {
  const answer = await io.ask("? 模型 id（回车跳过，可稍后用 /model 指定） ")
  if (answer === null) return undefined
  const trimmed = answer.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
