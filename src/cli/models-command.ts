import type { Command } from 'commander'
import { EXIT_ERROR } from '../runtime/driver'
import { isRecord, stringField } from '../shared/guards'
import {
  ModelProfileIdSchema,
  ModelProfileSchema,
  defaultBaseUrl,
  profileAuthRequired,
  profileBaseUrl,
  type ModelProfile,
} from '../model/profiles'
import { MODEL_PRESETS, findModelPreset, presetIds, type ModelPreset } from '../model/presets'
import {
  activeProfileSettingsPatch,
  loadModelProfiles,
  saveModelProfiles,
  saveUserSettings,
} from '../config/settings'
import { loadCredentials, saveProfileCredential } from './credentials'
import type { CliIo } from './io'
import { createPalette, detectColorSupport } from './ui/shared/color'
import { normalizeProviderId } from './provider'
import { getMcpHttp, postMcpHttp } from '../mcp/http-security'
import {
  ModelAuthStyleSchema,
  appendQuery,
  buildAuthHeader,
  defaultAuthStyle,
  resolveTransport,
  type ModelAuthStyle,
  type ResolvedTransport,
} from '../shared/transport'

/** 根命令的 `--provider` 与子命令共用别名（`openai` / `claude` / `compat`），先归一化再校验。 */
function requireProvider(raw: string): 'anthropic' | 'openai-compat' {
  const provider = normalizeProviderId(raw)
  if (!provider) throw new Error(`--provider 非法：${raw}（可选 anthropic | openai-compat）`)
  return provider
}

interface ModelCommandContext {
  io: CliIo
  env: NodeJS.ProcessEnv
  homeDir?: string
  setExitCode: (code: number) => void
}

/** commander 的可重复选项收集器（`--header A=1 --header B=2`）。 */
function collectPair(value: string, previous: string[]): string[] {
  return [...previous, value]
}

/** `name=value` 转记录；以第一个 `=` 切分，值本身可能带 `=`（base64 / JWT）。 */
function parsePairs(entries: readonly string[], label: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of entries) {
    const at = entry.indexOf('=')
    if (at <= 0) throw new Error(`${label} 需要 name=value 形式：${entry}`)
    const name = entry.slice(0, at).trim()
    const value = entry.slice(at + 1).trim()
    if (!name || !value) throw new Error(`${label} 需要 name=value 形式：${entry}`)
    out[name] = value
  }
  return out
}

function requireAuthStyle(raw: string): ModelAuthStyle {
  const parsed = ModelAuthStyleSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(`--auth-style 非法：${raw}（可选 bearer | x-api-key | api-key | none）`)
  }
  return parsed.data
}

/** `--preset` 拼错时列出可选值。 */
function requirePreset(raw: string): ModelPreset {
  const preset = findModelPreset(raw)
  if (!preset) throw new Error(`未知预设：${raw}（可选 ${presetIds()}）`)
  return preset
}

/**
 * 没写 `--auth` 时是否要求 Key。预设优先，再按 provider 判断：
 * Anthropic 必须有 Key，openai-compat 可能是 Ollama 这类匿名端点。
 */
function defaultAuthMode(
  preset: ModelPreset | undefined,
  provider: ModelProfile['provider'],
): string {
  if (preset) return preset.authRequired ? 'required' : 'optional'
  return provider === 'anthropic' ? 'required' : 'optional'
}

function profileSummary(id: string, profile: ModelProfile): string {
  return [id.padEnd(18), profile.provider.padEnd(15), profile.model, profileBaseUrl(profile)].join(
    '  ',
  )
}

function modelListEndpoint(profile: ModelProfile): string {
  const url = new URL(profileBaseUrl(profile))
  const pathname = url.pathname.replace(/\/+$/, '')
  url.pathname = pathname.endsWith('/v1') ? `${pathname}/models` : `${pathname}/v1/models`
  url.search = ''
  url.hash = ''
  return url.toString()
}

async function testProfile(
  id: string,
  profile: ModelProfile,
  context: ModelCommandContext,
  options?: { probe?: boolean },
): Promise<{ ok: boolean; message: string; models?: string[] }> {
  const stored = await loadCredentials(context.homeDir)
  if (stored.error) return { ok: false, message: `凭证文件读取失败：${stored.error}` }
  const profileKey = stored.values?.[id]
  const providerKey = stored.values?.[profile.provider]
  const key =
    profile.provider === 'anthropic'
      ? (context.env.ANTHROPIC_API_KEY ?? profileKey ?? providerKey)
      : (context.env.OPENAI_API_KEY ?? profileKey ?? providerKey)
  const authRequired = profileAuthRequired(profile)
  const envName = profile.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'
  // 先解析传输层：`authStyle: 'none'` 的匿名网关不带 key，缺 Azure `api-version` 属配置问题，不报成鉴权失败。
  let transport
  try {
    transport = resolveTransport(
      {
        authStyle: profile.authStyle,
        extraHeaders: profile.extraHeaders,
        extraQuery: profile.extraQuery,
      },
      context.env,
      profile.provider,
    )
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  const authNeeded = authRequired && transport.authStyle !== 'none'
  if (authNeeded && !key) {
    return {
      ok: false,
      message:
        `该 Profile 要求认证，但未找到 ${envName}、Profile 凭证（mod models set-key ${id}）` +
        `或 ~/.mod/credentials.json 中的 ${id} / ${profile.provider}`,
    }
  }
  const headers: Record<string, string> = { accept: 'application/json', ...transport.headers }
  if (profile.provider === 'anthropic') headers['anthropic-version'] = '2023-06-01'
  Object.assign(headers, buildAuthHeader(transport.authStyle, key))

  const list = await checkModelList(profile, headers, transport)
  if (!options?.probe) return list
  // `/models` 通了不代表支持工具调用，所以再发一个只带工具的最小请求验证。
  const probe = await probeToolCall(profile, headers, transport)
  const models = list.models ? { models: list.models } : {}
  if (!probe.ok) {
    return {
      ok: false,
      message: `工具调用探测失败：${probe.message}（列表检查：${list.message}）`,
      ...models,
    }
  }
  return {
    ok: true,
    message: `工具调用探测通过：${probe.message}；列表检查：${list.message}`,
    ...models,
  }
}

/** `/models` 列表检查：只验证连通、鉴权和地址，不产生推理费用。 */
async function checkModelList(
  profile: ModelProfile,
  headers: Record<string, string>,
  transport: ResolvedTransport,
): Promise<{ ok: boolean; message: string; models?: string[] }> {
  const endpoint = appendQuery(modelListEndpoint(profile), transport.query)
  try {
    const response = await getMcpHttp(
      endpoint,
      headers,
      AbortSignal.timeout(10_000),
      profile.allowPrivateNetwork ?? false,
    )
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        return { ok: false, message: `HTTP ${response.status}：鉴权失败，请检查 Key 和账号权限` }
      if (response.status === 404 || response.status === 405)
        return {
          ok: false,
          message: `HTTP ${response.status}：端点未提供标准 /models 列表接口（不代表推理接口不可用）`,
        }
      return { ok: false, message: `HTTP ${response.status}：模型列表请求失败` }
    }
    let models: string[] | undefined
    try {
      const body: unknown = JSON.parse(response.text)
      // 先按 unknown 逐层判形状，避免 `in` 把 `body.data` 拓宽成 any。
      const data = isRecord(body) ? body['data'] : undefined
      if (Array.isArray(data)) {
        models = data.flatMap((item) => {
          const id = isRecord(item) ? stringField(item, 'id') : undefined
          return id === undefined ? [] : [id]
        })
      }
    } catch {
      // 列表无法解析，按没有列表处理。
    }
    if (models && !models.includes(profile.model)) {
      return {
        ok: true,
        message: `HTTP 连接成功，但列表中未发现模型 ${profile.model}（可能是服务商别名）`,
        models,
      }
    }
    return {
      ok: true,
      message: '模型列表接口连接成功；尚未验证实际推理、流式输出或工具调用',
      ...(models ? { models } : {}),
    }
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.name === 'TimeoutError'
          ? '连接超时（10 秒），检查网络、DNS、代理和服务端状态'
          : `连接失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * 推理端点：`/chat/completions` 或 `/v1/messages`。
 * Azure 地址形如 `.../openai/deployments/<部署名>`，直接接 `chat/completions`，补 `/v1` 会 404。
 */
function inferenceEndpoint(profile: ModelProfile): string {
  const url = new URL(profileBaseUrl(profile))
  const pathname = url.pathname.replace(/\/+$/, '')
  url.search = ''
  url.hash = ''
  const hasVersion = pathname.endsWith('/v1') || pathname.includes('/deployments/')
  if (profile.provider === 'anthropic') {
    url.pathname = hasVersion ? `${pathname}/messages` : `${pathname}/v1/messages`
  } else {
    url.pathname = hasVersion ? `${pathname}/chat/completions` : `${pathname}/v1/chat/completions`
  }
  return url.toString()
}

const PROBE_TOOL_PARAMETERS = {
  type: 'object',
  properties: { value: { type: 'string', description: '任意回显字符串' } },
  required: ['value'],
  additionalProperties: false,
} as const

const PROBE_PROMPT = '调用 ping 工具，把 value 设为 "ok"。不要用文字回答。'

/**
 * 最小工具调用探测。OpenAI 兼容请求不发 `max_tokens` / `temperature`：
 * 各家字段不统一（o 系列只认 `max_completion_tokens`，o1 拒收 `temperature`）。
 * Anthropic 的 `max_tokens` 必填，给 128。
 */
async function probeToolCall(
  profile: ModelProfile,
  headers: Record<string, string>,
  transport: ResolvedTransport,
): Promise<{ ok: boolean; message: string }> {
  const anthropic = profile.provider === 'anthropic'
  const body = anthropic
    ? {
        model: profile.model,
        max_tokens: 128,
        messages: [{ role: 'user', content: [{ type: 'text', text: PROBE_PROMPT }] }],
        tools: [
          {
            name: 'ping',
            description: '回显一个字符串，用于验证工具调用通道。',
            input_schema: PROBE_TOOL_PARAMETERS,
          },
        ],
      }
    : {
        model: profile.model,
        messages: [{ role: 'user', content: PROBE_PROMPT }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'ping',
              description: '回显一个字符串，用于验证工具调用通道。',
              parameters: PROBE_TOOL_PARAMETERS,
            },
          },
        ],
      }
  const endpoint = appendQuery(inferenceEndpoint(profile), transport.query)
  try {
    const response = await postMcpHttp(
      endpoint,
      { ...headers, 'content-type': 'application/json' },
      JSON.stringify(body),
      AbortSignal.timeout(30_000),
      profile.allowPrivateNetwork ?? false,
    )
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        return { ok: false, message: `HTTP ${response.status}：鉴权失败` }
      return { ok: false, message: `HTTP ${response.status}：${response.text.slice(0, 200)}` }
    }
    const parsed: unknown = JSON.parse(response.text)
    const names = anthropic ? anthropicToolUseNames(parsed) : openAIToolCallNames(parsed)
    if (names.length === 0)
      return {
        ok: false,
        message:
          '请求成功但模型没有发起工具调用 —— 该后端可能只能纯对话，mod 的文件/命令工具会全部失效',
      }
    return { ok: true, message: `模型正确调用了 ${names[0]} 工具` }
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.name === 'TimeoutError'
          ? '探测超时（30 秒）'
          : `探测请求失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function anthropicToolUseNames(body: unknown): string[] {
  const content = isRecord(body) ? body['content'] : undefined
  if (!Array.isArray(content)) return []
  return content.flatMap((block) => {
    if (!isRecord(block) || block['type'] !== 'tool_use') return []
    const name = stringField(block, 'name')
    return name === undefined ? [] : [name]
  })
}

function openAIToolCallNames(body: unknown): string[] {
  const choices = isRecord(body) ? body['choices'] : undefined
  if (!Array.isArray(choices)) return []
  return choices.flatMap((choice) => {
    const message = isRecord(choice) ? choice['message'] : undefined
    const calls = isRecord(message) ? message['tool_calls'] : undefined
    if (!Array.isArray(calls)) return []
    return calls.flatMap((call) => {
      const fn = isRecord(call) ? call['function'] : undefined
      const name = isRecord(fn) ? stringField(fn, 'name') : undefined
      return name === undefined ? [] : [name]
    })
  })
}

export function registerModelCommands(program: Command, context: ModelCommandContext): void {
  const palette = createPalette(detectColorSupport(context.io))
  const ok = (text: string): void => {
    context.io.out(`${palette.success('✓')} ${text}\n`)
  }
  const fail = (text: string): void => {
    context.io.err(`${palette.error('✗')} ${text}\n`)
  }
  const missingProfile = (id: string): void => {
    fail(`找不到模型档案：${palette.accent(id)}`)
  }

  const models = program
    .command('models')
    .description(
      '管理可复用的模型连接档案（存放在 ~/.mod/settings.json，API Key 在 ~/.mod/credentials.json）',
    )

  models
    .command('list')
    .description('列出已保存的模型档案')
    .action(async () => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const entries = Object.entries(file.profiles)
        if (entries.length === 0) {
          context.io.out(
            `${palette.dim('尚无模型档案。')}${palette.accent('使用 mod models add 创建一个。')}\n`,
          )
          return
        }
        context.io.out(`${palette.dim('ID                  PROVIDER         MODEL  BASE URL')}\n`)
        for (const [id, profile] of entries) {
          const summary = profileSummary(id, profile)
          context.io.out(
            `${palette.accent(summary.slice(0, 18))}${palette.dim(summary.slice(18))}\n`,
          )
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command('presets')
    .description('列出内置服务商预设（配合 models add --preset 使用）')
    .action(() => {
      context.io.out(
        `${palette.dim('PRESET        PROVIDER         MODEL                          BASE URL')}\n`,
      )
      for (const preset of MODEL_PRESETS) {
        context.io.out(
          palette.accent(preset.id.padEnd(14)) +
            palette.dim(preset.provider.padEnd(17)) +
            palette.accent(preset.model.padEnd(31)) +
            palette.path(preset.baseUrl) +
            '\n',
        )
        context.io.out(`              ${palette.dim(`说明  ${preset.note}`)}\n`)
      }
      context.io.out(
        `\n${palette.dim('用法：')}${palette.accent('mod models add --id <档案ID> --preset <PRESET>')} ${palette.dim('再')} ${palette.accent('mod models set-key <档案ID>')}\n`,
      )
    })

  models
    .command('add')
    .description('新增或更新模型档案（更新已有 ID 需要 --force）')
    .requiredOption('--id <id>', '档案唯一 ID')
    .option('--preset <id>', `套用内置预设，补齐 provider/model/base-url/鉴权：${presetIds()}`)
    .option('--provider <provider>', 'anthropic | openai-compat')
    .option('--model <model>', '上游模型 ID')
    .option('--base-url <url>', 'API Base URL')
    .option('--name <name>', '显示名称')
    .option('--auth <mode>', '认证策略：required | optional（不写则按 provider 或预设推断）')
    .option(
      '--auth-style <style>',
      '鉴权头：bearer | x-api-key | api-key | none（默认按 provider 推断）',
    )
    .option(
      '--header <name=value>',
      '附加请求头，可重复；值支持 ${ENV_VAR} 占位（不接受明文凭证）',
      collectPair,
      [],
    )
    .option(
      '--query <name=value>',
      '附加 query 参数，可重复（如 Azure 的 api-version）',
      collectPair,
      [],
    )
    .option('--allow-private-network', '允许 models test 访问本机/私网端点（仅对可信端点使用）')
    .option('--context-window <tokens>', '上下文窗口 token 数')
    .option('--input-price <usd>', '每百万输入 token 价格')
    .option('--output-price <usd>', '每百万输出 token 价格')
    .option('--force', '覆盖同 ID 档案')
    .action(
      async (
        options: {
          id: string
          preset?: string
          provider?: string
          model?: string
          baseUrl?: string
          name?: string
          contextWindow?: string
          inputPrice?: string
          outputPrice?: string
          auth?: string
          authStyle?: string
          header?: string[]
          query?: string[]
          allowPrivateNetwork?: boolean
          force?: boolean
        },
        command: Command,
      ) => {
        try {
          const globalOptions = command.optsWithGlobals<{
            provider?: string
            model?: string
            baseUrl?: string
          }>()
          const preset = options.preset ? requirePreset(options.preset) : undefined
          const rawProvider = options.provider ?? globalOptions.provider ?? preset?.provider
          const model = options.model ?? globalOptions.model ?? preset?.model
          const baseUrl = options.baseUrl ?? globalOptions.baseUrl ?? preset?.baseUrl
          if (!rawProvider || !model || !baseUrl)
            throw new Error(
              '必须提供 --provider、--model 和 --base-url（或加 --preset 套用内置服务商）',
            )
          const provider = requireProvider(rawProvider)
          const authMode = options.auth ?? defaultAuthMode(preset, provider)
          if (authMode !== 'required' && authMode !== 'optional')
            throw new Error('--auth 只能是 required 或 optional')
          if ((options.inputPrice === undefined) !== (options.outputPrice === undefined)) {
            throw new Error('--input-price 与 --output-price 必须同时提供；未知价格请不要伪填为 0')
          }
          const contextWindowTokens = options.contextWindow ?? preset?.contextWindowTokens
          const id = ModelProfileIdSchema.parse(options.id)
          const authStyle =
            options.authStyle !== undefined
              ? requireAuthStyle(options.authStyle)
              : preset?.authStyle
          const candidate = ModelProfileSchema.parse({
            provider,
            model,
            ...(baseUrl !== defaultBaseUrl(provider) ? { baseUrl } : {}),
            ...(authMode === 'required' && provider !== 'anthropic' ? { authRequired: true } : {}),
            ...((options.allowPrivateNetwork ?? preset?.allowPrivateNetwork)
              ? { allowPrivateNetwork: true }
              : {}),
            ...(authStyle !== undefined && authStyle !== defaultAuthStyle(provider)
              ? { authStyle }
              : {}),
            ...(options.header && options.header.length > 0
              ? { extraHeaders: parsePairs(options.header, '--header') }
              : {}),
            ...(options.query && options.query.length > 0
              ? { extraQuery: parsePairs(options.query, '--query') }
              : {}),
            ...((options.name ?? preset?.name) ? { name: options.name ?? preset?.name } : {}),
            ...(contextWindowTokens ? { contextWindowTokens: Number(contextWindowTokens) } : {}),
            ...(options.inputPrice !== undefined || options.outputPrice !== undefined
              ? {
                  pricing: {
                    inputUsdPerMTok: Number(options.inputPrice ?? 0),
                    outputUsdPerMTok: Number(options.outputPrice ?? 0),
                  },
                }
              : {}),
          })
          const file = await loadModelProfiles(context.homeDir)
          if (Object.hasOwn(file.profiles, id) && !options.force) {
            fail(`档案 ${palette.accent(id)} 已存在；更新请加 --force`)
            context.setExitCode(EXIT_ERROR)
            return
          }
          await saveModelProfiles({ ...file.profiles, [id]: candidate }, context.homeDir)
          ok(`已保存模型档案 ${palette.accent(id)}（凭证槽位 ${palette.accent(id)}）`)
          context.io.out(
            `  ${palette.dim('写入独立 API Key：')}${palette.accent(`mod models set-key ${id}`)}\n`,
          )
        } catch (error) {
          fail(`模型档案无效或保存失败：${error instanceof Error ? error.message : String(error)}`)
          context.setExitCode(EXIT_ERROR)
        }
      },
    )

  models
    .command('set-key <id>')
    .description('为指定模型档案安全写入独立 API Key（隐藏输入，不接受命令行明文）')
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles[id]
        if (!profile) {
          missingProfile(id)
          context.setExitCode(EXIT_ERROR)
          return
        }
        if (!context.io.isTty || !context.io.askSecret) {
          fail('当前终端不支持隐藏输入；请在交互式终端运行 mod models set-key。')
          context.setExitCode(EXIT_ERROR)
          return
        }
        const secret = await context.io.askSecret(`? 输入 ${id} 的 API Key（隐藏输入） `)
        context.io.out('\n')
        if (secret === null) {
          context.io.out(palette.dim('已取消，未修改凭证。') + '\n')
          return
        }
        const apiKey = secret.trim()
        if (!apiKey) {
          fail('Key 不能为空，未修改凭证。')
          context.setExitCode(EXIT_ERROR)
          return
        }
        await saveProfileCredential({ profileId: id, apiKey }, context.homeDir)
        ok(`已保存 ${palette.accent(id)} 的独立凭证（槽位 ${palette.accent(id)}）`)
      } catch (error) {
        fail(`写入模型凭证失败：${error instanceof Error ? error.message : String(error)}`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command('edit <id>')
    .description('编辑已有模型档案；未提供的字段保持不变')
    .option('--name <name>', '显示名称')
    .option('--provider <provider>', 'anthropic | openai-compat')
    .option('--model <model>', '上游模型 ID')
    .option('--base-url <url>', 'API Base URL')
    .option('--auth <mode>', 'required | optional')
    .option('--auth-style <style>', '鉴权头：bearer | x-api-key | api-key | none（不写则保持不变）')
    .option('--header <name=value>', '附加请求头，可重复（整体覆盖原有附加头）', collectPair, [])
    .option(
      '--query <name=value>',
      '附加 query 参数，可重复（整体覆盖原有 query）',
      collectPair,
      [],
    )
    .option('--allow-private-network', '允许 models test 访问本机/私网端点')
    .option('--public-only', '撤销私网端点访问许可')
    .option('--context-window <tokens>', '上下文窗口 token 数')
    .option('--input-price <usd>', '每百万输入 token 价格')
    .option('--output-price <usd>', '每百万输出 token 价格')
    .action(
      async (
        id: string,
        options: {
          name?: string
          provider?: string
          model?: string
          baseUrl?: string
          auth?: string
          authStyle?: string
          header?: string[]
          query?: string[]
          allowPrivateNetwork?: boolean
          publicOnly?: boolean
          contextWindow?: string
          inputPrice?: string
          outputPrice?: string
        },
        command: Command,
      ) => {
        try {
          const globalOptions = command.optsWithGlobals<{
            provider?: string
            model?: string
            baseUrl?: string
          }>()
          const rawProvider = options.provider ?? globalOptions.provider
          const provider = rawProvider === undefined ? undefined : requireProvider(rawProvider)
          const model = options.model ?? globalOptions.model
          const baseUrl = options.baseUrl ?? globalOptions.baseUrl
          const file = await loadModelProfiles(context.homeDir)
          const current = file.profiles[id]
          if (!current) {
            missingProfile(id)
            context.setExitCode(EXIT_ERROR)
            return
          }
          if (
            options.auth !== undefined &&
            options.auth !== 'required' &&
            options.auth !== 'optional'
          ) {
            throw new Error('--auth 只能是 required 或 optional')
          }
          if (
            (options.inputPrice === undefined) !== (options.outputPrice === undefined) &&
            current.pricing === undefined
          ) {
            throw new Error('当前档案没有完整价格信息；请同时提供 --input-price 和 --output-price')
          }
          const nextProvider = provider ?? current.provider
          const nextModel = model ?? current.model
          const nextBaseUrl = baseUrl ?? current.baseUrl
          const nextAuthRequired =
            nextProvider === 'anthropic'
              ? true
              : options.auth !== undefined
                ? options.auth === 'required'
                : (current.authRequired ?? false)
          const nextAllowPrivate =
            options.allowPrivateNetwork === true
              ? true
              : options.publicOnly === true
                ? false
                : (current.allowPrivateNetwork ?? false)
          const nextAuthStyle =
            options.authStyle !== undefined
              ? requireAuthStyle(options.authStyle)
              : current.authStyle
          const nextHeaders =
            options.header && options.header.length > 0
              ? parsePairs(options.header, '--header')
              : current.extraHeaders
          const nextQuery =
            options.query && options.query.length > 0
              ? parsePairs(options.query, '--query')
              : current.extraQuery
          const nextContextWindow =
            options.contextWindow !== undefined
              ? Number(options.contextWindow)
              : current.contextWindowTokens
          const nextPricing =
            options.inputPrice !== undefined || options.outputPrice !== undefined
              ? {
                  inputUsdPerMTok: Number(
                    options.inputPrice ?? current.pricing?.inputUsdPerMTok ?? 0,
                  ),
                  outputUsdPerMTok: Number(
                    options.outputPrice ?? current.pricing?.outputUsdPerMTok ?? 0,
                  ),
                }
              : current.pricing
          const updated = ModelProfileSchema.parse({
            ...(current.name !== undefined || options.name !== undefined
              ? { name: options.name ?? current.name }
              : {}),
            provider: nextProvider,
            model: nextModel,
            ...(nextBaseUrl !== undefined && nextBaseUrl !== defaultBaseUrl(nextProvider)
              ? { baseUrl: nextBaseUrl }
              : {}),
            ...(nextAuthRequired && nextProvider !== 'anthropic' ? { authRequired: true } : {}),
            ...(nextAllowPrivate ? { allowPrivateNetwork: true } : {}),
            ...(nextAuthStyle !== undefined && nextAuthStyle !== defaultAuthStyle(nextProvider)
              ? { authStyle: nextAuthStyle }
              : {}),
            ...(nextHeaders ? { extraHeaders: nextHeaders } : {}),
            ...(nextQuery ? { extraQuery: nextQuery } : {}),
            ...(nextContextWindow !== undefined ? { contextWindowTokens: nextContextWindow } : {}),
            ...(nextPricing ? { pricing: nextPricing } : {}),
          })
          await saveModelProfiles({ ...file.profiles, [id]: updated }, context.homeDir)
          ok(`已更新模型档案 ${palette.accent(id)}`)
        } catch (error) {
          fail('编辑模型档案失败：' + (error instanceof Error ? error.message : String(error)))
          context.setExitCode(EXIT_ERROR)
        }
      },
    )

  models
    .command('remove <id>')
    .description('删除模型档案')
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        if (!Object.hasOwn(file.profiles, id)) {
          missingProfile(id)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const next = { ...file.profiles }
        delete next[id]
        await saveUserSettings(
          {
            profiles: next,
            ...(file.activeProfile === id ? { activeProfile: null } : {}),
          },
          context.homeDir,
        )
        ok(`已删除模型档案 ${palette.accent(id)}。不会删除 API Key。`)
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command('use <id>')
    .description('将模型档案设为用户级默认配置')
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles[id]
        if (!profile) {
          missingProfile(id)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const filePath = await saveUserSettings(activeProfileSettingsPatch(id), context.homeDir)
        ok(`已启用 ${palette.accent(id)}：${profile.provider} / ${profile.model}`)
        context.io.out(`  ${palette.dim('用户配置已更新：')}${palette.path(filePath)}\n`)
      } catch (error) {
        fail(`启用模型失败：${error instanceof Error ? error.message : String(error)}`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command('test <id>')
    .alias('discover')
    .description('测试模型服务的标准 /models 连通性并发现可用模型（不产生推理费用）')
    .option('--probe', '额外发一次最小工具调用请求，验证真实推理与工具调用（会产生极少量费用）')
    .action(async (id: string, options: { probe?: boolean }) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles[id]
        if (!profile) {
          missingProfile(id)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const result = await testProfile(id, profile, context, { probe: Boolean(options.probe) })
        const statusIcon = result.ok ? palette.success('✓') : palette.error('✗')
        context.io.out(
          `${statusIcon} ${palette.dim('档案：')}${palette.accent(id)}\n` +
            `${palette.dim('端点：')}${palette.path(modelListEndpoint(profile))}\n` +
            `${palette.dim('结果：')}${result.ok ? palette.success(result.message) : palette.error(result.message)}\n`,
        )
        if (result.models)
          context.io.out(
            `${palette.dim('模型列表：')}\n${result.models.map((model) => `  ${palette.accent('-')} ${model}`).join('\n')}\n`,
          )
        if (!result.ok) context.setExitCode(EXIT_ERROR)
      } catch (error) {
        fail(`连接测试失败：${error instanceof Error ? error.message : String(error)}`)
        context.setExitCode(EXIT_ERROR)
      }
    })
}
