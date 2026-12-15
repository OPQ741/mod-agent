/**
 * 模型 Provider 装配。
 *
 * 一条硬规矩（security.md §5）：**凭证只从配置或环境变量读，绝不做命令行参数** ——
 * 否则密钥会直接出现在进程列表和 shell history 里。所以这里没有 `--api-key` 这种东西，
 * `doctor` 也只报告"有 / 没有"，从不回显内容。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import { createModelAdapter } from '../model/adapter-registry'
import { type ModelAuthStyle, resolveTransport } from '../shared/transport'
import { ScriptedProvider } from '../model/scripted'
import type { ModelProvider } from '../model/types'
import type { ScriptStep } from '../model/scripted'
import type { Settings } from '../config/settings'
import { resolveModelProfile } from '../model/catalog'
import { DecisionSchema } from '../shared/contracts'
import {
  credentialsFilePath,
  displayCredentialsPath,
  loadCredentials,
  type StoredCredentials,
} from './credentials'

export type ProviderId = 'anthropic' | 'openai-compat' | 'scripted'

export type CredentialSource = 'env' | 'profile' | 'file' | 'none'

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
  /** 本次实际使用的端点（不含凭证），用于诊断与 `/model` 展示。 */
  baseUrl?: string
  /**
   * 传输层摘要（诊断用）：只带鉴权风格、附加头**名字**与 query 键值。
   *
   * 附加头的**值永远不进这里** —— 它们可能来自 `${ENV}` 展开，回显等于把凭证
   * 打进 `doctor` 输出与日志。query 值可以展示：schema 已保证它不是凭证。
   */
  transport?: {
    authStyle: ModelAuthStyle
    headerNames: string[]
    query: Record<string, string>
  }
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
  anthropicKey: 'ANTHROPIC_API_KEY',
  anthropicBaseUrl: 'ANTHROPIC_BASE_URL',
  openaiKey: 'OPENAI_API_KEY',
  openaiBaseUrl: 'OPENAI_BASE_URL',
  providerOverride: 'MOD_AGENT_PROVIDER',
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
    notes.push('scripted provider: 回放固定决策，不联网')
    return {
      provider: new ScriptedProvider(options.script, {
        model: settings.model ?? 'scripted',
        // 回放也走流式：否则 CLI 的流式渲染路径只能用真实端点验证，离线测试覆盖不到
        streaming: true,
        pricing,
      }),
      id: 'scripted',
      credentialsPresent: true,
      authRequired: false,
      credentialSource: 'none',
      credentialsPath: stored.path,
      notes,
    }
  }

  const id = inferProviderId(settings, env, notes, saved?.provider)
  /**
   * 两份配置各存了 provider 时，settings / 环境变量永远赢。
   * 不解释的话，用户改了凭证文件里的 provider 会看起来"没生效"。
   */
  if (saved?.provider && id !== saved.provider) {
    notes.push(
      `provider 以 ${id} 为准（来源：${providerSource(settings, env)}），凭证文件里保存的是 ${saved.provider}`,
    )
  } else if (!settings.provider && !env[CREDENTIAL_ENV.providerOverride] && saved?.provider) {
    notes.push('provider 来自凭证文件里的废弃字段，下次启动会自动迁移到 ~/.mod/settings.json')
  }
  if (id === 'anthropic') {
    const envKey = env[CREDENTIAL_ENV.anthropicKey]
    const profileKey = settings.credentialRef
      ? saved?.profiles?.[settings.credentialRef]?.apiKey
      : undefined
    const fileKey = saved?.anthropic?.apiKey
    const apiKey = envKey ?? profileKey ?? fileKey
    const settingsBaseUrl = settings.baseUrl
    const envBaseUrl = env[CREDENTIAL_ENV.anthropicBaseUrl]
    const fileBaseUrl = saved?.anthropic?.baseUrl
    const baseUrl = settingsBaseUrl ?? envBaseUrl ?? fileBaseUrl
    /**
     * 传输层在同一次解析里完成 `${ENV}` 展开：缺变量要在这里就报错，
     * 而不是发出一个空 `x-api-key` 去换一个难归因的 401。
     */
    const transport = resolveTransport(
      {
        authStyle: settings.authStyle,
        extraHeaders: settings.extraHeaders,
        extraQuery: settings.extraQuery,
      },
      env,
      'anthropic',
    )
    if (settingsBaseUrl && fileBaseUrl && !sameUrl(settingsBaseUrl, fileBaseUrl)) {
      notes.push(`settings.baseUrl 覆盖凭证文件里的 anthropic 端点（凭证文件里是 ${fileBaseUrl}）`)
    } else if (!settingsBaseUrl && !envBaseUrl && fileBaseUrl) {
      notes.push('端点是凭证文件里的废弃字段，下次启动会自动迁移到 ~/.mod/settings.json')
    }
    const credentialSource: CredentialSource = envKey
      ? 'env'
      : profileKey
        ? 'profile'
        : fileKey
          ? 'file'
          : 'none'
    if (!apiKey && transport.authStyle !== 'none') {
      notes.push(
        `缺少模型凭证：设置 ${CREDENTIAL_ENV.anthropicKey}，或运行交互式首次配置写入 ${displayCredentialsPath()}`,
      )
    }
    return {
      provider: createModelAdapter('anthropic', {
        ...(apiKey ? { apiKey } : {}),
        pricing,
        ...(baseUrl ? { baseUrl } : {}),
        authStyle: transport.authStyle,
        ...(Object.keys(transport.headers).length > 0 ? { extraHeaders: transport.headers } : {}),
        ...(Object.keys(transport.query).length > 0 ? { query: transport.query } : {}),
      }),
      id,
      credentialsPresent: Boolean(apiKey),
      // `authStyle: 'none'` 明确表示"网关侧已鉴权"，此时缺 Key 不算未就绪
      authRequired: transport.authStyle !== 'none',
      credentialSource,
      credentialsPath: credentialsFilePath(homeDir),
      credentialEnv: CREDENTIAL_ENV.anthropicKey,
      baseUrlEnv: CREDENTIAL_ENV.anthropicBaseUrl,
      baseUrl: baseUrl ?? 'https://api.anthropic.com',
      transport: {
        authStyle: transport.authStyle,
        headerNames: Object.keys(transport.headers),
        query: transport.query,
      },
      notes,
    }
  }

  const envKey = env[CREDENTIAL_ENV.openaiKey]
  const profileKey = settings.credentialRef
    ? saved?.profiles?.[settings.credentialRef]?.apiKey
    : undefined
  const fileKey = saved?.openai?.apiKey
  const apiKey = envKey ?? profileKey ?? fileKey
  const settingsBaseUrl = settings.baseUrl
  const envBaseUrl = env[CREDENTIAL_ENV.openaiBaseUrl]
  const fileBaseUrl = saved?.openai?.baseUrl
  const baseUrl = settingsBaseUrl ?? envBaseUrl ?? fileBaseUrl ?? 'https://api.openai.com/v1'
  const transport = resolveTransport(
    {
      authStyle: settings.authStyle,
      extraHeaders: settings.extraHeaders,
      extraQuery: settings.extraQuery,
    },
    env,
    'openai-compat',
  )
  if (settingsBaseUrl && fileBaseUrl && !sameUrl(settingsBaseUrl, fileBaseUrl)) {
    notes.push(`settings.baseUrl 覆盖凭证文件里的 openai 端点（凭证文件里是 ${fileBaseUrl}）`)
  } else if (!settingsBaseUrl && !envBaseUrl && fileBaseUrl) {
    notes.push('端点是凭证文件里的废弃字段，下次启动会自动迁移到 ~/.mod/settings.json')
  }
  const credentialSource: CredentialSource = envKey
    ? 'env'
    : profileKey
      ? 'profile'
      : fileKey
        ? 'file'
        : 'none'
  const authNeeded = (settings.authRequired ?? false) && transport.authStyle !== 'none'
  if (!apiKey) {
    notes.push(
      authNeeded
        ? `缺少模型凭证：该端点要求设置 ${CREDENTIAL_ENV.openaiKey} 或 ~/.mod/credentials`
        : `未设置 ${CREDENTIAL_ENV.openaiKey}（当前兼容端点配置为允许匿名）`,
    )
  }
  return {
    provider: createModelAdapter('openai-compat', {
      baseUrl,
      pricing,
      ...(apiKey ? { apiKey } : {}),
      authStyle: transport.authStyle,
      ...(Object.keys(transport.headers).length > 0 ? { extraHeaders: transport.headers } : {}),
      ...(Object.keys(transport.query).length > 0 ? { query: transport.query } : {}),
    }),
    id,
    credentialsPresent: Boolean(apiKey),
    // 兼容端点默认允许匿名（Ollama/vLLM）；托管服务可在 Profile/settings 显式要求 Key。
    authRequired: authNeeded,
    credentialSource,
    credentialsPath: credentialsFilePath(homeDir),
    credentialEnv: CREDENTIAL_ENV.openaiKey,
    baseUrlEnv: CREDENTIAL_ENV.openaiBaseUrl,
    baseUrl,
    transport: {
      authStyle: transport.authStyle,
      headerNames: Object.keys(transport.headers),
      query: transport.query,
    },
    notes,
  }
}

/**
 * 把用户输入的 provider 名归一化成内置后端 id。
 *
 * 命令行 `--provider`、环境变量与 settings 都走这一处：三个入口各写一份前缀匹配，
 * 迟早出现 "anthropic" 能识别、"claude" 不能识别的分裂。
 */
export function normalizeProviderId(input: string): Exclude<ProviderId, 'scripted'> | undefined {
  const normalized = input.trim().toLowerCase()
  if (normalized.length === 0) return undefined
  if (normalized.startsWith('anthropic') || normalized === 'claude') return 'anthropic'
  if (normalized.startsWith('openai') || normalized === 'compat') return 'openai-compat'
  return undefined
}

/** 说明 provider 是谁定的，用于覆盖提示。 */
function providerSource(settings: Settings, env: NodeJS.ProcessEnv): string {
  if (settings.provider) return 'settings.provider'
  if (env[CREDENTIAL_ENV.providerOverride]) return CREDENTIAL_ENV.providerOverride
  if (env[CREDENTIAL_ENV.anthropicKey] || env[CREDENTIAL_ENV.openaiKey]) {
    return '环境变量里的 API Key'
  }
  return '模型名前缀'
}

/** 端点比较：只忽略首尾空格与尾部斜杠，不把等价地址报成冲突。 */
function sameUrl(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '')
}

function inferProviderId(
  settings: Settings,
  env: NodeJS.ProcessEnv,
  notes: string[],
  savedProvider?: StoredCredentials['provider'],
): Exclude<ProviderId, 'scripted'> {
  const explicit = settings.provider ?? env[CREDENTIAL_ENV.providerOverride]
  if (explicit) {
    const normalized = normalizeProviderId(explicit)
    if (normalized) return normalized
    notes.push(`未知 provider "${explicit}"，按模型名推断`)
  }

  // 没有显式 provider 时，环境变量里只有一个 Key 就说明用户想用哪个后端。
  const hasAnthropicKey = Boolean(env[CREDENTIAL_ENV.anthropicKey])
  const hasOpenAIKey = Boolean(env[CREDENTIAL_ENV.openaiKey])
  if (hasAnthropicKey && !hasOpenAIKey) return 'anthropic'
  if (hasOpenAIKey && !hasAnthropicKey) return 'openai-compat'

  // 再次是首次配置保存的 provider，最后才按模型名前缀推断。
  if (savedProvider) return savedProvider
  const model = (settings.model ?? '').toLowerCase()
  if (
    model.startsWith('gpt') ||
    model.startsWith('o1') ||
    model.startsWith('o3') ||
    model.startsWith('deepseek')
  ) {
    return 'openai-compat'
  }
  return 'anthropic'
}

/**
 * 读取离线脚本文件（回放模式）。
 *
 * 文件内容是一串 `Decision`（tool_use / final / ask）。用它可以在完全不联网、
 * 不花一分钱的前提下把 CLI 与循环端到端跑一遍，CI 里尤其重要。
 */
export async function loadScriptFile(file: string): Promise<ScriptStep[]> {
  const raw = await fs.readFile(file, 'utf8')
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
  const envName = auth.credentialEnv ?? '对应后端的 API Key'
  const credentialsPath = displayCredentialsPath()
  return [
    '[未配置模型凭证]',
    `当前后端：${auth.id}`,
    `需要：环境变量 ${envName}，或本地文件 ${credentialsPath}`,
    '',
    '交互式运行会在首次启动时引导写入；非交互 / CI 用环境变量：',
    `  $env:${envName} = "..."`,
    '  npm run cli',
    '',
    '自检：/doctor（已启动会话内）或 mod doctor（新终端）',
    '说明：ask / plan / edit / autopilot 都需要模型凭证；/help、/doctor、/diff 等本地命令不需要。',
  ].join('\n')
}

/**
 * 未指定模型时给用户的可操作说明。
 *
 * 凭证文件只存 `apiKey` / `baseUrl`，没有模型字段（模型名不属于凭证）。漏配时
 * 主循环会退化成发 `"default"`，网关回一个 404 —— 看起来像"Key 或 Base URL 配错了"，
 * 实际原因完全不同。所以这里在创建任务前就拦下来，并把模型 id 的查询入口写清楚。
 *
 * 刻意不给默认模型：同一个 claude-sonnet 在直连、代理、自建端点上名字各不相同，
 * 猜一个只会在下一次请求里继续 404。
 */
export function formatMissingModel(auth?: ProviderAuth): string {
  const endpoint = auth?.baseUrl ?? '(后端默认端点)'
  return [
    '[未指定模型]',
    `当前后端：${auth?.id ?? 'unknown'} · 端点 ${endpoint}`,
    '请求里没有模型名可用（此前会退化成 "default"，多数网关直接回 404 model_not_found）。',
    '',
    '任选一种方式指定模型 id：',
    '  mod --model <模型 id>',
    `  在 ~/.mod/settings.json 里写 "model": "<模型 id>"（项目级用 .mod/settings.json）`,
    '  会话内 /model <模型 id>',
    '',
    '不知道模型 id：OpenAI 兼容端点通常可列，GET <baseUrl>/v1/models，带同一个 Key。',
    '自检：mod doctor 看“模型窗口”一行是否已是具体模型。',
  ].join('\n')
}
