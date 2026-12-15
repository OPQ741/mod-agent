import type { Command } from 'commander'
import { EXIT_ERROR } from '../runtime/driver'
import { isRecord, stringField } from '../shared/guards'
import {
  ModelProfileSchema,
  loadModelProfiles,
  profileToSettingsPatch,
  saveModelProfiles,
  type ModelProfile,
} from '../model/profiles'
import { MODEL_PRESETS, findModelPreset, presetIds, type ModelPreset } from '../model/presets'
import { saveUserSettings } from '../config/settings'
import { loadCredentials, saveProfileCredential } from './credentials'
import type { CliIo } from './io'
import { normalizeProviderId } from './provider'
import { getMcpHttp, postMcpHttp } from '../mcp/http-security'
import {
  ModelAuthStyleSchema,
  appendQuery,
  buildAuthHeader,
  resolveTransport,
  type ModelAuthStyle,
  type ResolvedTransport,
} from '../shared/transport'

/**
 * 根命令的 `--provider` 与子命令共用同一套别名（`openai` / `claude` / `compat`）。
 * 不归一化会让 `mod --provider openai models add` 直接撞上 Zod 枚举，
 * 报成"档案无效"而不是"provider 非法"——所以这里统一收口一次。
 */
function requireProvider(raw: string): 'anthropic' | 'openai-compat' {
  const provider = normalizeProviderId(raw)
  if (!provider) throw new Error(`--provider 非法：${raw}（可选 anthropic | openai-compat）`)
  return provider
}

export interface ModelCommandContext {
  io: CliIo
  env: NodeJS.ProcessEnv
  homeDir?: string
  setExitCode: (code: number) => void
}

/** commander 的可重复选项收集器（`--header A=1 --header B=2`）。 */
function collectPair(value: string, previous: string[]): string[] {
  return [...previous, value]
}

/**
 * `name=value` → 记录。
 *
 * 以**第一个** `=` 切分：base64 / JWT 形态的值自身可能带 `=`，从第一个切
 * 才能保住它们（不切会让 `X-Foo=abc==` 变成键 `abc` 的垃圾）。
 */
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

/** `--preset` 拼错时别只报"找不到"，直接把可选值摆在眼前。 */
function requirePreset(raw: string): ModelPreset {
  const preset = findModelPreset(raw)
  if (!preset) throw new Error(`未知预设：${raw}（可选 ${presetIds()}）`)
  return preset
}

/**
 * 没显式写 `--auth` 时该不该要求 Key。
 *
 * 顺序是"预设优先、再按 provider 兜底"：anhtropic 原生端点没有匿名模式，
 * 而 openai-compat 涵盖本机 Ollama 这类匿名端点 —— 一刀切成 required 会让
 * 本地模型全线报缺 Key。预设能给出更准的答案（比如 Ollama 预设就是 false）。
 */
function defaultAuthMode(
  preset: ModelPreset | undefined,
  provider: ModelProfile['provider'],
): string {
  if (preset) return preset.authRequired ? 'required' : 'optional'
  return provider === 'anthropic' ? 'required' : 'optional'
}

function profileSummary(profile: ModelProfile): string {
  return [
    profile.id.padEnd(18),
    profile.provider.padEnd(15),
    profile.model,
    (profile.credentialRef ?? profile.id).padEnd(18),
    profile.baseUrl,
  ].join('  ')
}

function modelListEndpoint(profile: ModelProfile): string {
  const url = new URL(profile.baseUrl)
  const pathname = url.pathname.replace(/\/+$/, '')
  url.pathname = pathname.endsWith('/v1') ? `${pathname}/models` : `${pathname}/v1/models`
  url.search = ''
  url.hash = ''
  return url.toString()
}

async function testProfile(
  profile: ModelProfile,
  context: ModelCommandContext,
  options?: { probe?: boolean },
): Promise<{ ok: boolean; message: string; models?: string[] }> {
  const stored = await loadCredentials(context.homeDir)
  if (stored.error) return { ok: false, message: `凭证文件读取失败：${stored.error}` }
  const profileKey = stored.values?.profiles?.[profile.credentialRef ?? profile.id]?.apiKey
  const key =
    profile.provider === 'anthropic'
      ? (context.env.ANTHROPIC_API_KEY ?? profileKey ?? stored.values?.anthropic?.apiKey)
      : (context.env.OPENAI_API_KEY ?? profileKey ?? stored.values?.openai?.apiKey)
  const authRequired = profile.provider === 'anthropic' || profile.authRequired
  const envName = profile.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'
  const credentialPath = profile.provider === 'anthropic' ? 'anthropic.apiKey' : 'openai.apiKey'
  /**
   * 传输层必须先解析：`authStyle: 'none'` 的匿名网关本来就不该有 key，
   * 而 Azure 这类端点没有 `api-version` 一定 400 —— 少了这一步，
   * `models test` 会把"配置问题"报成"鉴权失败"。
   */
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
        `该 Profile 要求认证，但未找到 ${envName}、Profile 凭证（mod models set-key ${profile.id}）` +
        `或 ~/.mod/credentials 中的 ${credentialPath}`,
    }
  }
  const headers: Record<string, string> = { accept: 'application/json', ...transport.headers }
  if (profile.provider === 'anthropic') headers['anthropic-version'] = '2023-06-01'
  Object.assign(headers, buildAuthHeader(transport.authStyle, key))

  const list = await checkModelList(profile, headers, transport)
  if (!options?.probe) return list
  /**
   * `/models` 通 ≠ 能干活。mod 的每一轮都依赖工具调用，一个只吐文本的后端
   * 会让 agent 静默退化成"聊天机器人"，症状出现得比配置错误晚得多 ——
   * 所以 Probe 专门验这一条：发一个只有工具、没有别的出口的最小请求。
   */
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

/**
 * `/models` 列表检查：只证明"能连上、鉴权对、地址对"，不产生推理费用。
 */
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
      profile.allowPrivateNetwork,
    )
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        return { ok: false, message: `HTTP ${response.status}：鉴权失败，请检查 Key 和账号权限` }
      if (response.status === 404 || response.status === 405)
        return {
          ok: false,
          message: `HTTP ${response.status}：端点未提供标准 /models 列表接口；这不代表实际推理接口不可用`,
        }
      return { ok: false, message: `HTTP ${response.status}：模型列表请求失败` }
    }
    let models: string[] | undefined
    try {
      const body: unknown = JSON.parse(response.text)
      // 先落到 `unknown` 再逐层判形状，避免 `in` 把 `body.data` 拓宽成 `any`
      // 后顺着 flatMap 一路回流，让整段模型名校验失去类型约束。
      const data = isRecord(body) ? body['data'] : undefined
      if (Array.isArray(data)) {
        models = data.flatMap((item) => {
          const id = isRecord(item) ? stringField(item, 'id') : undefined
          return id === undefined ? [] : [id]
        })
      }
    } catch {
      // 连接成功但没有可解析列表也不等同于模型推理成功。
    }
    if (models && !models.includes(profile.model)) {
      return {
        ok: true,
        message: `HTTP 连接成功，但列表中未发现模型 ${profile.model}（可能是服务商自定义别名）`,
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
 * 推理端点：与 `/models` 不同，这里要的是 `/chat/completions` 或 `/v1/messages`。
 *
 * Azure 是个例外：它的地址形如 `.../openai/deployments/<部署名>`，
 * 部署名后面直接跟 `chat/completions`，多补一层 `/v1` 必然 404。
 */
function inferenceEndpoint(profile: ModelProfile): string {
  const url = new URL(profile.baseUrl)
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
 * 最小工具调用探测。
 *
 * 刻意**不发** `max_tokens` / `temperature`：这两个字段名在各家方言里不统一
 * （o 系列只认 `max_completion_tokens`，o1 拒收 `temperature`），探测的目的是
 * 验"能不能调工具"，不该被参数名问题误判成"这个后端不支持工具调用"。
 * Anthropic 侧另说：`max_tokens` 是必填字段，给它一个 128 的小值即可。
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
      profile.allowPrivateNetwork,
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
  const models = program
    .command('models')
    .description('管理可复用的模型连接档案（API Key 独立保存在 ~/.mod/credentials）')

  models
    .command('list')
    .description('列出已保存的模型档案')
    .action(async () => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        if (file.profiles.length === 0) {
          context.io.out('尚无模型档案。使用 mod models add 创建一个。\n')
          return
        }
        context.io.out('ID                  PROVIDER         MODEL  CREDENTIAL  BASE URL\n')
        for (const profile of file.profiles) context.io.out(profileSummary(profile) + '\n')
      } catch (error) {
        context.io.err(`${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command('presets')
    .description('列出内置服务商预设（配合 models add --preset 使用）')
    .action(() => {
      context.io.out('PRESET        PROVIDER         MODEL                          BASE URL\n')
      for (const preset of MODEL_PRESETS) {
        context.io.out(
          [
            preset.id.padEnd(14),
            preset.provider.padEnd(17),
            preset.model.padEnd(31),
            preset.baseUrl,
          ].join('') + '\n',
        )
        context.io.out(`              说明  ${preset.note}\n`)
      }
      context.io.out(
        '\n用法：mod models add --id <档案ID> --preset <PRESET>　再 mod models set-key <档案ID>\n',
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
    .option('--credential-ref <id>', '该 Profile 使用的凭证槽位（默认使用 Profile ID）')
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
          credentialRef?: string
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
          const candidate = ModelProfileSchema.parse({
            id: options.id,
            credentialRef: options.credentialRef ?? options.id,
            provider,
            model,
            baseUrl,
            authRequired: authMode === 'required',
            allowPrivateNetwork: Boolean(
              options.allowPrivateNetwork ?? preset?.allowPrivateNetwork,
            ),
            ...(options.authStyle !== undefined
              ? { authStyle: requireAuthStyle(options.authStyle) }
              : preset?.authStyle !== undefined
                ? { authStyle: preset.authStyle }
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
          const existing = file.profiles.findIndex((profile) => profile.id === candidate.id)
          if (existing >= 0 && !options.force) {
            context.io.err(`档案 ${candidate.id} 已存在；更新请加 --force\n`)
            context.setExitCode(EXIT_ERROR)
            return
          }
          const next = [...file.profiles]
          if (existing >= 0) next[existing] = candidate
          else next.push(candidate)
          await saveModelProfiles({ version: 1, profiles: next }, context.homeDir)
          context.io.out(
            `已保存模型档案 ${candidate.id}（凭证槽位 ${candidate.credentialRef ?? candidate.id}）。` +
              `使用 mod models set-key ${candidate.id} 安全写入独立 API Key。\n`,
          )
        } catch (error) {
          context.io.err(
            `模型档案无效或保存失败：${error instanceof Error ? error.message : String(error)}\n`,
          )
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
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        if (!context.io.isTty || !context.io.askSecret) {
          context.io.err('当前终端不支持隐藏输入；请在交互式终端运行 mod models set-key。\n')
          context.setExitCode(EXIT_ERROR)
          return
        }
        const credentialRef = profile.credentialRef ?? profile.id
        const secret = await context.io.askSecret(`? 输入 ${id} 的 API Key（隐藏输入） `)
        context.io.out('\n')
        if (secret === null) {
          context.io.out('已取消，未修改凭证。\n')
          return
        }
        const apiKey = secret.trim()
        if (!apiKey) {
          context.io.err('Key 不能为空，未修改凭证。\n')
          context.setExitCode(EXIT_ERROR)
          return
        }
        await saveProfileCredential({ credentialRef, apiKey }, context.homeDir)
        context.io.out(`✓ 已为模型档案 ${id} 保存独立凭证（槽位 ${credentialRef}）。\n`)
      } catch (error) {
        context.io.err(
          `写入模型凭证失败：${error instanceof Error ? error.message : String(error)}\n`,
        )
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
    .option('--credential-ref <id>', '该 Profile 使用的凭证槽位')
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
          credentialRef?: string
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
          const index = file.profiles.findIndex((profile) => profile.id === id)
          if (index < 0) {
            context.io.err('找不到模型档案：' + id + '\n')
            context.setExitCode(EXIT_ERROR)
            return
          }
          const current = file.profiles[index]
          if (!current) return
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
          const updated = ModelProfileSchema.parse({
            ...current,
            ...(options.name !== undefined ? { name: options.name } : {}),
            ...(provider !== undefined ? { provider } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(baseUrl !== undefined ? { baseUrl } : {}),
            ...(options.credentialRef !== undefined
              ? { credentialRef: options.credentialRef }
              : {}),
            authRequired:
              (provider ?? current.provider) === 'anthropic' ||
              (options.auth !== undefined ? options.auth === 'required' : current.authRequired),
            ...(options.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
            ...(options.publicOnly ? { allowPrivateNetwork: false } : {}),
            ...(options.authStyle !== undefined
              ? { authStyle: requireAuthStyle(options.authStyle) }
              : {}),
            ...(options.header && options.header.length > 0
              ? { extraHeaders: parsePairs(options.header, '--header') }
              : {}),
            ...(options.query && options.query.length > 0
              ? { extraQuery: parsePairs(options.query, '--query') }
              : {}),
            ...(options.contextWindow !== undefined
              ? { contextWindowTokens: Number(options.contextWindow) }
              : {}),
            ...(options.inputPrice !== undefined || options.outputPrice !== undefined
              ? {
                  pricing: {
                    inputUsdPerMTok: Number(
                      options.inputPrice ?? current.pricing?.inputUsdPerMTok ?? 0,
                    ),
                    outputUsdPerMTok: Number(
                      options.outputPrice ?? current.pricing?.outputUsdPerMTok ?? 0,
                    ),
                  },
                }
              : {}),
          })
          const next = [...file.profiles]
          next[index] = updated
          await saveModelProfiles({ version: 1, profiles: next }, context.homeDir)
          context.io.out('已更新模型档案 ' + id + '\n')
        } catch (error) {
          context.io.err(
            '编辑模型档案失败：' + (error instanceof Error ? error.message : String(error)) + '\n',
          )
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
        const next = file.profiles.filter((profile) => profile.id !== id)
        if (next.length === file.profiles.length) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        await saveModelProfiles({ version: 1, profiles: next }, context.homeDir)
        context.io.out(`已删除模型档案 ${id}。不会删除 API Key。\n`)
      } catch (error) {
        context.io.err(`${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command('use <id>')
    .description('将模型档案设为用户级默认配置')
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const filePath = await saveUserSettings(profileToSettingsPatch(profile), context.homeDir)
        context.io.out(
          `已启用 ${id}：${profile.provider} / ${profile.model}\n用户配置已更新：${filePath}\n`,
        )
      } catch (error) {
        context.io.err(`启用模型失败：${error instanceof Error ? error.message : String(error)}\n`)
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
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const result = await testProfile(profile, context, { probe: Boolean(options.probe) })
        context.io.out(
          `档案：${id}\n端点：${modelListEndpoint(profile)}\n结果：${result.message}\n`,
        )
        if (result.models)
          context.io.out(`模型列表：\n${result.models.map((model) => `  - ${model}`).join('\n')}\n`)
        if (!result.ok) context.setExitCode(EXIT_ERROR)
      } catch (error) {
        context.io.err(`连接测试失败：${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })
}
