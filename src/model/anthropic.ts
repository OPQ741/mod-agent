/**
 * Anthropic Messages API 适配（model-gateway.md §1.2）。
 *
 * 与 OpenAI 兼容侧的四个关键差异：
 * - 系统提示词是独立的 `system` 参数，不是 messages 里的一条 system 角色；
 * - 工具 schema 字段叫 `input_schema`，不包 `type:"function"` 外壳；
 * - 工具结果是 `role:"user"` 消息里的 `tool_result` block，靠 `tool_use_id` 配对；
 * - 结束原因叫 `stop_reason`，缓存命中在 `usage.cache_read_input_tokens`。
 */

import { asRecord, numberOr } from '../shared/casts'
import { AppError } from '../shared/errors'
import {
  DEFAULT_PRICING,
  estimateCost,
  type ContentBlock,
  type ModelCapabilities,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamChunk,
  type ModelToolCall,
  type ModelUsage,
  type ModelPricing,
  type StopReason,
} from './types'
import { parseArgsSafely } from './json-args'
import { stringifyBlocks } from './message-blocks'
import { postJson } from './provider-http'
import { buildAuthHeader, type ModelAuthStyle } from '../shared/transport'
import { parseSseJson, readSseEvents } from './streaming'
import { isRecord } from '../shared/guards'

export interface AnthropicOptions {
  baseUrl?: string
  apiKey?: string
  anthropicVersion?: string
  /**
   * 鉴权头风格：默认 `x-api-key`（Anthropic 原生）。
   *
   * 走企业网关 / 代理时常见两种变体：`bearer`（网关照自己的规则验 token，
   * 由它换成上游真 key）与 `none`（网关侧已鉴权）。注意 `authStyle: 'none'`
   * 同时意味着**不再要求 apiKey**，这是匿名网关唯一能用起来的形态。
   */
  authStyle?: ModelAuthStyle
  /** 附加请求头（已展开 `${VAR}`）；鉴权头由 `authStyle` 负责，不接受覆盖。 */
  extraHeaders?: Readonly<Record<string, string>>
  /** 附加 query（已展开 `${VAR}`）。 */
  query?: Readonly<Record<string, string>>
  fetchImpl?: typeof fetch
  /** 费用估算单价；不传则用内置默认价（见 `model/catalog.ts`）。 */
  pricing?: ModelPricing
  /**
   * 是否发送显式缓存断点（默认开）。
   *
   * 关掉是一种逃生阀：代理/网关如果不透传 `cache_control`，会以 400 拒绝整个请求，
   * 用户至少还有"关掉缓存、先跑起来"这一条路，而不是换后端。
   */
  promptCache?: boolean
}

export class AnthropicProvider implements ModelProvider {
  readonly id = 'anthropic'
  readonly capabilities: ModelCapabilities = {
    toolCalling: true,
    /**
     * SSE 流式已实现（`generateStream`），两条路径共用同一段响应解析，
     * 所以这里的 `true` 有实现支撑，不是"计划中"的声明。
     */
    streaming: true,
    structuredOutput: true,
    /**
     * 曾经这里是 `true` —— 但 `shared/message.ts` 的内容块里没有 image，
     * 上层也没有把图片发出去的任何路径。能力位必须与实现一致（types.ts），
     * 否则未来某个"按能力派活"的分支会把图片任务派给一个发不出图片的后端，
     * 症状是模型答非所问，而不是一个可归因的报错。真要做多模态：
     * 先加 image 块与映射，再回来把这个位置改回 true。
     */
    vision: false,
  }

  private readonly baseUrl: string
  private readonly apiKey: string | undefined
  private readonly version: string
  private readonly authStyle: ModelAuthStyle
  private readonly extraHeaders: Readonly<Record<string, string>>
  private readonly query: Readonly<Record<string, string>>
  private readonly doFetch: typeof fetch
  private readonly pricing: ModelPricing
  private readonly promptCache: boolean

  constructor(options: AnthropicOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.version = options.anthropicVersion ?? '2023-06-01'
    this.authStyle = options.authStyle ?? 'x-api-key'
    this.extraHeaders = options.extraHeaders ?? {}
    this.query = options.query ?? {}
    this.doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.pricing = options.pricing ?? DEFAULT_PRICING
    this.promptCache = options.promptCache ?? true
  }

  async generate(input: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const response = await this.post(buildAnthropicBody(input, false, this.promptCache), signal)
    const json: unknown = await response.json()
    return parseAnthropicResponse(json, input.model, this.pricing)
  }

  /**
   * 真流式（SSE）。
   *
   * 关键点：这里**不重写**响应映射。增量被拼成与非流式完全同形状的原始响应，
   * 最后交给同一个 `parseAnthropicResponse` —— 两条路径的字段永远对得上，
   * 不会出现"流式少了 requestId / usage 口径不同"这类漂移。
   */
  async *generateStream(
    input: ModelRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<ModelStreamChunk, void, void> {
    const response = await this.post(buildAnthropicBody(input, true, this.promptCache), signal)
    if (!response.body) {
      throw new AppError(
        'MODEL_INVALID_OUTPUT',
        'Anthropic returned a streaming response without a body',
      )
    }
    yield* parseAnthropicStream(response.body, input.model, this.pricing)
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    /**
     * `authStyle: 'none'` 表示"网关侧已完成鉴权"，此时没有 Key 也允许发请求；
     * 其余风格缺 Key 仍然在入口拦下，而不是发一个空头去换一个难解释的 401。
     */
    if (!this.apiKey && this.authStyle !== 'none') {
      throw new AppError('MODEL_AUTH_FAILED', 'Anthropic provider requires an apiKey')
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': this.version,
      ...this.extraHeaders,
    }
    Object.assign(headers, buildAuthHeader(this.authStyle, this.apiKey))

    // 网络、取消、非 2xx 的错误翻译统一在 provider-http 里，两个适配器共用一套
    return postJson({
      url: `${this.baseUrl}/v1/messages`,
      headers,
      body,
      query: this.query,
      fetchImpl: this.doFetch,
      ...(signal ? { signal } : {}),
    })
  }
}

/** 请求体：非流式与流式只差一个 `stream` 开关，其余字段必须完全一致。 */
function buildAnthropicBody(
  input: ModelRequest,
  stream: boolean,
  promptCache: boolean,
): Record<string, unknown> {
  const messages = input.messages
    .filter((m) => m.role !== 'system')
    .map((m) => toAnthropicMessage(m))

  /**
   * 缓存断点按 Anthropic 的前缀层级（`tools` → `system` → `messages`）打两处：
   *
   * 1. **内置工具的最后一条**：前缀里 tools 在最前，打在这里等于把
   *    tools + system 一起缓存；MCP 追加工具落在断点之后，不影响命中。
   * 2. **最后一条消息的最后一个可缓存块**：把不断增长的会话历史也纳入缓存，
   *    否则每一轮都要为整段历史按全价重付一次输入。
   *
   * system 保持字符串形态：它已经落在第 1 个断点覆盖的前缀里，不需要单独
   * 改成 block 数组（少一处形状变更，也少一处和既有断言的摩擦）。
   */
  if (promptCache) markMessageCacheTail(messages)

  const body: Record<string, unknown> = {
    model: input.model,
    messages,
    max_tokens: input.maxTokens ?? 8192,
    ...(input.system ? { system: input.system } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.stopSequences ? { stop_sequences: input.stopSequences } : {}),
    ...(stream ? { stream: true } : {}),
  }
  if (input.tools.length > 0) {
    const tools: Array<Record<string, unknown>> = input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }))
    if (promptCache) applyToolCacheBreakpoint(tools, input.cacheToolBreakpoint)
    body.tools = tools
  }
  return body
}

/** Anthropic 显式断点标记；TTL 由服务端决定（默认 5 分钟）。 */
const EPHEMERAL_CACHE = { type: 'ephemeral' } as const

/**
 * 在工具列表的断点位置写 `cache_control`。
 *
 * 不传断点时按"全部工具都可缓存"处理：没有 MCP 追加的调用点（压缩、子任务）
 * 都是这种形状，把断点落在最后一条才不浪费。
 */
function applyToolCacheBreakpoint(
  tools: Array<Record<string, unknown>>,
  breakpoint: number | undefined,
): void {
  const requested = breakpoint !== undefined && breakpoint > 0 ? breakpoint : tools.length
  const index = Math.min(Math.max(requested, 1), tools.length) - 1
  const target = tools[index]
  if (!target) return
  tools[index] = { ...target, cache_control: { ...EPHEMERAL_CACHE } }
}

/**
 * 给最后一条消息打缓存断点。
 *
 * 只认 `text` / `tool_result`：`thinking` 块对 `cache_control` 的支持在不同版本上
 * 不一致，打在它上面可能换回一个 400，而收益只是"最后一段思考也进缓存" ——
 * 不值得用请求合法性去换。
 */
function markMessageCacheTail(messages: Array<Record<string, unknown>>): void {
  const last = messages.at(-1)
  if (!last) return
  const content = last.content
  if (typeof content === 'string') {
    if (content.length === 0) return
    last.content = [{ type: 'text', text: content, cache_control: { ...EPHEMERAL_CACHE } }]
    return
  }
  if (!Array.isArray(content)) return
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index] as Record<string, unknown> | undefined
    if (!block) continue
    if (block.type !== 'text' && block.type !== 'tool_result') continue
    content[index] = { ...block, cache_control: { ...EPHEMERAL_CACHE } }
    return
  }
}

/**
 * 消息映射：把统一形状翻成 Anthropic 形状。
 *
 * 配对纪律（development-guide.md §4 "最容易写错三件事" 第 1 条）：
 * tool_result 必须放进 `role:"user"` 消息，且 `tool_use_id` 要能对上前一轮
 * assistant 消息里那个 tool_use block 的 id。
 */
export function toAnthropicMessage(message: ModelMessage): Record<string, unknown> {
  // 工具结果：即使 content 是纯字符串，也必须包成 tool_result block 并带上
  // `tool_use_id`。直接塞成一条 user 文本会丢掉配对关系 ——
  // 上一轮 assistant 的 tool_use 没有对应结果，API 侧要么报错、
  // 要么模型把结果误当成"用户又说了句话"，多轮工具调用从此断链。
  if (message.role === 'tool') {
    // 错误结果必须标 `is_error`，否则模型会把"工具报错"当成"工具给了个奇怪的返回值"
    const isError =
      message.name === 'error' ||
      (Array.isArray(message.content) &&
        message.content.some((block) => block.type === 'tool_result' && block.isError))
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: message.toolCallId ?? '',
          content:
            typeof message.content === 'string'
              ? message.content
              : stringifyBlocks(message.content),
          ...(isError ? { is_error: true } : {}),
        },
      ],
    }
  }

  if (typeof message.content === 'string') {
    return { role: message.role, content: message.content }
  }

  const blocks: Array<Record<string, unknown>> = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        blocks.push({ type: 'text', text: block.text })
        break
      case 'thinking':
        // 思考块原样回传以维持 API 契约，但不渲染、不落上下文分析
        blocks.push({ type: 'thinking', thinking: block.thinking })
        break
      case 'tool_use':
        blocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input })
        break
      case 'tool_result':
        blocks.push({
          type: 'tool_result',
          tool_use_id: block.toolUseId,
          content: block.content,
          ...(block.isError ? { is_error: true } : {}),
        })
        break
      default:
        break
    }
  }
  return { role: message.role, content: blocks }
}

export function parseAnthropicResponse(
  json: unknown,
  fallbackModel: string,
  pricing: ModelPricing = DEFAULT_PRICING,
): ModelResponse {
  const root = asRecord(json)
  const content = Array.isArray(root.content) ? root.content : []

  let text = ''
  const toolCalls: ModelToolCall[] = []
  const thinking: ContentBlock[] = []

  for (const raw of content) {
    const block = asRecord(raw)
    switch (block.type) {
      case 'text':
        text += typeof block.text === 'string' ? block.text : ''
        break
      case 'thinking':
        // 上游偶尔把 thinking 塞成对象（错误回显）；只接受字符串，
        // 否则 `String(obj)` 会得到 `[object Object]` 并原样回灌给模型。
        thinking.push({
          type: 'thinking',
          thinking: typeof block.thinking === 'string' ? block.thinking : '',
        })
        break
      case 'tool_use': {
        const input = block.input
        toolCalls.push({
          id: typeof block.id === 'string' ? block.id : `call_${toolCalls.length}`,
          name: typeof block.name === 'string' ? block.name : '',
          args: isRecord(input) ? input : {},
        })
        break
      }
      default:
        break
    }
  }

  const usageRaw = asRecord(root.usage)
  const inputTokens = numberOr(usageRaw.input_tokens, 0)
  const outputTokens = numberOr(usageRaw.output_tokens, 0)
  const cacheRead = numberOr(usageRaw.cache_read_input_tokens, 0)
  const cacheCreation = numberOr(usageRaw.cache_creation_input_tokens, 0)
  const usage: ModelUsage = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens + cacheRead + cacheCreation,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
  }

  return {
    text,
    toolCalls,
    stopReason: mapStopReason(typeof root.stop_reason === 'string' ? root.stop_reason : undefined),
    usage,
    model: typeof root.model === 'string' ? root.model : fallbackModel,
    ...(typeof root.id === 'string' ? { requestId: root.id } : {}),
    costUsd: estimateCost(usage, pricing),
  }
}

/* ------------------------------------------------------------------ *
 * 流式解析（SSE）→ 与非流式同形状的原始响应
 * ------------------------------------------------------------------ */

type StreamBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; thinking: string }
  | {
      kind: 'tool_use'
      id: string
      name: string
      json: string
      input: Record<string, unknown>
      /**
       * 参数是否已经**完整**收到（`content_block_stop` 到达且 JSON 能解析）。
       *
       * 断流恢复只认 `complete === true` 的块：半截参数的调用如果被当成
       * "已完成的工具调用"补进历史，模型会以为一个带着残缺参数的动作执行过了。
       */
      complete: boolean
    }

/**
 * 把 Anthropic 的 SSE 事件流拼成消息，最后复用 `parseAnthropicResponse`。
 *
 * 事件形状（官方文档）：
 * - `message_start`：id / model / usage（输入侧 token）
 * - `content_block_start`：每个内容块的开头（text / tool_use / thinking）
 * - `content_block_delta`：`text_delta` / `input_json_delta` / `thinking_delta` / `signature_delta`
 * - `content_block_stop`
 * - `message_delta`：`stop_reason` 与输出 token
 * - `message_stop`
 *
 * `input_json_delta` 必须**按块累积成完整字符串再解析**：逐片 `JSON.parse`
 * 只会得到"模型调了工具但参数永远是空对象"。
 */
async function* parseAnthropicStream(
  body: ReadableStream<Uint8Array>,
  fallbackModel: string,
  pricing: ModelPricing = DEFAULT_PRICING,
): AsyncGenerator<ModelStreamChunk, void, void> {
  let model = fallbackModel
  let requestId: string | undefined
  let stopReason: string | undefined
  const usage: Record<string, unknown> = {}
  const blocks: Array<StreamBlock | undefined> = []

  try {
    for await (const event of readSseEvents(body)) {
      if (event.event === 'error') {
        throw new AppError(
          'MODEL_NETWORK',
          `Anthropic stream reported an error: ${event.data.slice(0, 200)}`,
        )
      }

      const json = parseSseJson(event.data)
      if (!json) continue
      const type = typeof json.type === 'string' ? json.type : (event.event ?? '')

      switch (type) {
        case 'message_start': {
          const message = asRecord(json.message)
          if (typeof message.model === 'string') model = message.model
          if (typeof message.id === 'string') requestId = message.id
          mergeUsage(usage, asRecord(message.usage))
          break
        }
        case 'content_block_start': {
          const index = blockIndex(json, blocks.length)
          const block = asRecord(json.content_block)
          if (block.type === 'text') {
            const text = typeof block.text === 'string' ? block.text : ''
            blocks[index] = { kind: 'text', text }
            if (text.length > 0) yield { type: 'text', text }
          } else if (block.type === 'tool_use') {
            const id = typeof block.id === 'string' ? block.id : `tool_${index}`
            const name = typeof block.name === 'string' ? block.name : ''
            blocks[index] = { kind: 'tool_use', id, name, json: '', input: {}, complete: false }
            yield { type: 'tool_start', index, id, name }
          } else if (block.type === 'thinking') {
            const thinking = typeof block.thinking === 'string' ? block.thinking : ''
            blocks[index] = { kind: 'thinking', thinking }
            if (thinking.length > 0) yield { type: 'thinking', thinking }
          }
          break
        }
        case 'content_block_delta': {
          const index = blockIndex(json, 0)
          const delta = asRecord(json.delta)
          if (delta.type === 'text_delta') {
            const text = typeof delta.text === 'string' ? delta.text : ''
            const block = ensureTextBlock(blocks, index)
            block.text += text
            if (text.length > 0) yield { type: 'text', text }
          } else if (delta.type === 'input_json_delta') {
            const partialJson = typeof delta.partial_json === 'string' ? delta.partial_json : ''
            const block = blocks[index]
            if (block?.kind === 'tool_use') block.json += partialJson
            if (partialJson.length > 0) yield { type: 'tool_args', index, partialJson }
          } else if (delta.type === 'thinking_delta') {
            const thinking = typeof delta.thinking === 'string' ? delta.thinking : ''
            const block = blocks[index]
            if (block?.kind === 'thinking') block.thinking += thinking
            if (thinking.length > 0) yield { type: 'thinking', thinking }
          }
          // signature_delta 一类的块对业务无意义，直接忽略
          break
        }
        case 'content_block_stop': {
          const index = blockIndex(json, 0)
          finalizeToolBlock(blocks[index])
          if (blocks[index]?.kind === 'tool_use') yield { type: 'tool_stop', index }
          break
        }
        case 'message_delta': {
          const delta = asRecord(json.delta)
          if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason
          mergeUsage(usage, asRecord(json.usage))
          break
        }
        default:
          // message_stop / ping 没有业务信息
          break
      }
    }
  } catch (err) {
    /**
     * 流读取中断（连接重置、代理断开、上游在流中报 error 事件）。
     *
     * 这里**不**做末尾兜底解析：断流时最后一块的参数很可能只有半截 JSON，
     * 兜底会把"残缺参数"解析成 `{}` 或直接丢掉，两种都不诚实。
     * 只把 `complete === true` 的调用交出去，由主循环决定怎么续。
     */
    throw interruptedStreamError(err, blocks)
  }

  // 少数服务端不发 content_block_stop：结尾统一兜底解析，避免参数停在半截
  for (const block of blocks) finalizeToolBlock(block)

  const content = blocks
    .filter((block): block is StreamBlock => block !== undefined)
    .map((block) => {
      switch (block.kind) {
        case 'text':
          return { type: 'text', text: block.text }
        case 'thinking':
          return { type: 'thinking', thinking: block.thinking }
        case 'tool_use':
          return { type: 'tool_use', id: block.id, name: block.name, input: block.input }
      }
    })

  yield {
    type: 'end',
    response: parseAnthropicResponse(
      { id: requestId, model, content, stop_reason: stopReason, usage },
      fallbackModel,
      pricing,
    ),
  }
}

function blockIndex(json: Record<string, unknown>, fallback: number): number {
  const value = json.index
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
}

function ensureTextBlock(
  blocks: Array<StreamBlock | undefined>,
  index: number,
): Extract<StreamBlock, { kind: 'text' }> {
  const existing = blocks[index]
  if (existing?.kind === 'text') return existing
  const created: StreamBlock = { kind: 'text', text: '' }
  blocks[index] = created
  return created
}

function finalizeToolBlock(block: StreamBlock | undefined): void {
  if (block?.kind !== 'tool_use') return
  // 无参数的工具调用（`json` 为空）也是完整的一次调用，`{}` 就是它的参数
  if (block.json.length === 0) {
    block.complete = true
    return
  }
  const parsed = parseArgsSafely(block.json)
  if (parsed.ok) {
    block.input = parsed.value
    block.complete = true
    block.json = ''
    return
  }
  /**
   * 参数解析失败说明这一块**没收到完整参数**（典型是流在这里断了）。
   * 保留 `complete: false`，既不拿去执行、也不冒充"已完成"参与断流恢复。
   */
  block.complete = false
}

/**
 * 流中断时抛出什么。
 *
 * 两条不同的处理路径，取决于"断之前有没有吐出过东西"：
 * - 一个增量都没吐（刚建连就断）：仍然是可重试的 `MODEL_NETWORK`，
 *   交给网关按原有退避重试，用户无感；
 * - 已经吐过增量：抛 `MODEL_STREAM_INTERRUPTED`（不可重试），并把
 *   **已完成**的工具调用挂到 `details.toolCalls` —— 主循环据此补配对、
 *   让模型在"已经看过自己说过什么"的基础上继续，而不是整段作废。
 */
function interruptedStreamError(
  err: unknown,
  blocks: ReadonlyArray<StreamBlock | undefined>,
): AppError {
  const original: AppError =
    err instanceof AppError
      ? err
      : new AppError('MODEL_NETWORK', `Model stream failed: ${String(err)}`, { cause: err })

  const progressed = blocks.some((block) => {
    if (!block) return false
    if (block.kind === 'text') return block.text.length > 0
    if (block.kind === 'thinking') return block.thinking.length > 0
    return block.json.length > 0 || block.complete
  })
  if (!progressed) return original

  const toolCalls = blocks
    .filter(
      (block): block is Extract<StreamBlock, { kind: 'tool_use' }> =>
        block?.kind === 'tool_use' && block.complete,
    )
    .map((block) => ({ id: block.id, name: block.name, input: block.input }))

  return new AppError(
    'MODEL_STREAM_INTERRUPTED',
    `Model stream interrupted mid-response: ${original.message}`,
    {
      cause: err,
      details: { toolCalls, upstreamCode: original.code },
    },
  )
}

function mergeUsage(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number' && Number.isFinite(value)) target[key] = value
  }
}

export function mapStopReason(reason: string | undefined): StopReason {
  if (!reason) return 'unknown'
  switch (reason) {
    case 'end_turn':
      return 'end_turn'
    case 'tool_use':
      return 'tool_use'
    case 'max_tokens':
      return 'max_tokens'
    case 'stop_sequence':
      return 'stop_sequence'
    default:
      return 'unknown'
  }
}
