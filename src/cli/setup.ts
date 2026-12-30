/**
 * 交互式首次运行引导。
 *
 * 只在真实 TTY、交互模式、且当前 provider 需要凭证但没拿到时触发。
 * 非交互 / CI 不弹问，沿用现有的错误提示。
 *
 * 写入分工：
 * - API Key → `~/.mod/credentials.json`（0600、不回显）；
 * - provider / baseUrl / model → `~/.mod/settings.json`。
 * settings 已有的字段不覆盖，显式配置优先于引导。
 */

import type { Settings } from '../config/settings'
import {
  applyScalarSettingsPatch,
  displaySettingsPath,
  saveUserSettings,
  type SettingsInput,
} from '../config/settings'
import type { TaskMode } from '../shared/contracts'
import type { CliIo } from './io'
import { displayCredentialsPath, saveCredentials, type StoredProviderId } from './credentials'
import { resolveProvider, type ProviderResolution } from './provider'
import { createPalette, detectColorSupport, type Palette } from './ui/shared/color'

interface FirstRunSetupOptions {
  io: CliIo
  homeDir?: string
  settings: Settings
  env: NodeJS.ProcessEnv
  mode: TaskMode
  /** 当前解析出来的后端，作为选择菜单的默认项。 */
  defaultProvider: StoredProviderId
}

interface FirstRunSetupResult {
  resolution: ProviderResolution
  /** 需要合并回本次运行配置的字段（文件已写入同一份）。 */
  patch: SettingsInput
}

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'

export async function runFirstRunSetup(
  options: FirstRunSetupOptions,
): Promise<FirstRunSetupResult | undefined> {
  const { io } = options
  const palette = createPalette(detectColorSupport(io))
  io.out(`\n${palette.accent('首次运行')}：未检测到模型凭证。\n`)

  const provider = await chooseProvider(io, options.defaultProvider, palette)
  if (!provider) return undefined

  if (!io.askSecret) {
    io.err(`${palette.error('终端不支持隐藏输入，请改用环境变量设置 API Key。')}\n`)
    return undefined
  }

  const secret = await io.askSecret(`? API Key（不回显，保存到 ${displayCredentialsPath()}） `)
  // 隐藏输入没有回显也就没有换行，补一行避免后面的输出接在提示符后
  io.out('\n')
  if (secret === null) {
    io.err(`${palette.warn('已取消首次配置。')}\n`)
    return undefined
  }
  const apiKey = secret.trim()
  if (apiKey.length === 0) {
    io.out(`${palette.dim('已跳过配置，可稍后用 /doctor 查看。')}\n`)
    return undefined
  }

  // provider / baseUrl / model 只写 settings，不覆盖已有值
  const patch: SettingsInput = {}
  if (!options.settings.provider) patch.provider = provider

  if (provider === 'openai-compat' && !options.settings.baseUrl) {
    const answer = await askOpenAiBaseUrl(io, palette)
    if (answer === null) {
      io.err(`${palette.warn('已取消首次配置。')}\n`)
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
    // 只报告失败原因与路径，不把 apiKey 拼进错误
    io.err(
      `${palette.error(`写入 ${displayCredentialsPath()} 失败`)}：${palette.error(err instanceof Error ? err.message : String(err))}\n`,
    )
    return undefined
  }

  if (Object.keys(patch).length > 0) {
    try {
      await saveUserSettings(patch, options.homeDir)
    } catch (err) {
      io.err(
        `${palette.error(`写入 ${displaySettingsPath()} 失败`)}：${palette.error(err instanceof Error ? err.message : String(err))}；` +
          `${palette.warn('Key 已保存，请手动补上 provider/baseUrl。')}\n`,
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
      `${palette.error(`Key 已保存，但当前后端 ${resolution.id} 仍读不到凭证`)}；` +
        `${palette.dim('检查 settings.provider / MOD_AGENT_PROVIDER，或运行 /doctor。')}\n`,
    )
    return undefined
  }

  const providerLabel =
    resolution.id === 'anthropic'
      ? 'Anthropic'
      : resolution.id === 'openai-compat'
        ? 'OpenAI 兼容'
        : resolution.id
  const effectiveModel = patch.model ?? options.settings.model
  io.out(
    `${palette.success('✓ 已就绪')}：${palette.accent(providerLabel)} · ${effectiveModel ?? '未指定模型（用 /model 或 --model 设置）'} · ${palette.warn(options.mode)}\n`,
  )
  io.out(
    palette.dim(`Key 保存在 ${displayCredentialsPath()}，其余配置在 ${displaySettingsPath()}。\n`),
  )
  return { resolution, patch }
}

async function chooseProvider(
  io: CliIo,
  defaultProvider: StoredProviderId,
  palette: Palette,
): Promise<StoredProviderId | undefined> {
  const anthropicLabel = defaultProvider === 'anthropic' ? 'Anthropic（默认）' : 'Anthropic'
  const openaiLabel = defaultProvider === 'openai-compat' ? 'OpenAI 兼容（默认）' : 'OpenAI 兼容'
  const question = `? 选择模型供应商  1) ${anthropicLabel}  2) ${openaiLabel}  0) 稍后配置 `

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = await io.ask(question)
    if (answer === null) return undefined
    const normalized = answer.trim().toLowerCase()
    if (normalized === '') return defaultProvider
    if (normalized === '1' || normalized === 'anthropic') {
      return 'anthropic'
    }
    if (normalized === '2' || normalized === 'openai' || normalized === 'openai-compat') {
      return 'openai-compat'
    }
    if (normalized === '0' || normalized === 'skip' || normalized === 's') {
      io.out(`${palette.dim('已跳过配置，可稍后用 /doctor 查看。')}\n`)
      return undefined
    }
    io.err(`${palette.warn('请输入 1、2 或 0。')}\n`)
  }
  io.err(`${palette.warn('输入无效，已跳过配置。')}\n`)
  return undefined
}

async function askOpenAiBaseUrl(io: CliIo, palette: Palette): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = await io.ask(`? Base URL（默认 ${DEFAULT_OPENAI_BASE_URL}） `)
    if (answer === null) return null
    const trimmed = answer.trim()
    if (trimmed.length === 0) return DEFAULT_OPENAI_BASE_URL
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        io.err(`${palette.error('Base URL 必须是 http(s) 地址。')}\n`)
        continue
      }
      if (parsed.username || parsed.password) {
        io.err(`${palette.error('Base URL 不能包含用户名或密码。')}\n`)
        continue
      }
      return trimmed.replace(/\/+$/, '')
    } catch {
      io.err(`${palette.error('Base URL 不是合法地址。')}\n`)
    }
  }
  io.err(`${palette.warn('Base URL 无效，已取消配置。')}\n`)
  return null
}

/** 模型 id 没法猜：留空则跳过，由后续任务预检提示补。 */
async function askModelId(io: CliIo): Promise<string | undefined> {
  const answer = await io.ask('? 模型 id（回车跳过） ')
  if (answer === null) return undefined
  const trimmed = answer.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
