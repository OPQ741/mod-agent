/**
 * 模型层统一契约（model-gateway.md §1）。
 *
 * 业务层只面对 `ModelRequest / ModelResponse`，厂商差异（system 的位置、
 * 工具调用的载体、工具结果回灌方式、结束原因命名）都在适配层处理。
 */

import type { ContentBlock, ModelMessage } from '../shared/message'
import type { ToolSpec } from '../shared/tool-spec'

/**
 * 消息契约与工具声明在 shared/，避免 store、tools 反向依赖 model（architecture-layers.md §4）。
 * 这里 re-export 以保持既有调用点不变。
 */
export type { ContentBlock, ModelMessage, ToolSpec }
export { ContentBlockSchema, ModelMessageSchema } from '../shared/message'

export interface ModelUsage {
  inputTokens: number
  outputTokens: number
  /** 命中前缀缓存的输入 token（仍占窗口，只是计费便宜）。 */
  cacheReadTokens?: number
  cacheCreationTokens?: number
  totalTokens: number
}

export type StopReason =
  'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'error' | 'unknown'

export interface ModelToolCall {
  id: string
  name: string
  /** 已解析为对象的入参。解析失败时 args 为空对象、argsParseError 给出原因。 */
  args: Record<string, unknown>
  argsParseError?: string
}

export interface ModelResponse {
  text: string
  toolCalls: ModelToolCall[]
  stopReason: StopReason
  usage: ModelUsage
  model: string
  requestId?: string
  /** 单请求成本（美元，按 list price 客户端估算，不是账单）。 */
  costUsd?: number
  /**
   * 显式信号：这段纯文本是提问，不是结论。
   * 没有它，主循环把无工具调用的纯文本一律当 final，`ask` 决策无法触发。
   * 只有后端/回放器能给出；给不出时按 final 处理。
   */
  decisionHint?: 'ask'
}

export interface ModelRequest {
  model: string
  /** 系统提示词：Anthropic 走独立参数，OpenAI 兼容走 messages 里的 system 角色。 */
  system?: string
  messages: ModelMessage[]
  tools: ToolSpec[]
  maxTokens?: number
  temperature?: number
  stopSequences?: string[]
  /** 思考预算（模型内部推理深度，与"快慢档"是两个正交轴）。 */
  effort?: 'low' | 'medium' | 'high'
  /**
   * 内置工具数量，即前缀缓存断点。
   *
   * `ToolRegistry.assemble()` 把内置工具按字母序排前、MCP 工具追加在后。
   * 断点打在最后一个内置工具上，MCP 工具落在缓存前缀之外，其抖动不会让整段工具 schema 缓存失效。
   *
   * 不传时视为全部工具可缓存。只对支持显式断点的后端（Anthropic）有效，OpenAI 兼容端点忽略。
   */
  cacheToolBreakpoint?: number
}

export interface ModelCapabilities {
  toolCalling: boolean
  streaming: boolean
  structuredOutput: boolean
  vision: boolean
}

/**
 * Provider 接口（model-gateway.md §1）。
 *
 * `capabilities` 让网关判断模型能否做某件事，避免把不支持工具调用的模型派去跑 Agent 任务，到运行时才出错。
 */
export interface ModelProvider {
  readonly id: string
  readonly capabilities: ModelCapabilities
  generate(input: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>
  /**
   * 可选流式方法。只有 `capabilities.streaming === true` 的 provider 才需要实现；
   * 没有它时网关退回 `generate()`，只是没有增量输出。
   *
   * 最后一个 chunk 必须是 `{ type: "end", response }`，且 response 与同一请求
   * 走 `generate()` 的结果逐字段一致。
   */
  generateStream?(input: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelStreamChunk>
}

/** 统一后的单个增量。 */
export type ModelDelta =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  /** 一个工具块开始。`index` 是后端给的块序号，用于并行调用时区分。 */
  | { type: 'tool_start'; index: number; id: string; name: string }
  /** 工具参数 JSON 的片段：按 `index` 累积到完整后再 `JSON.parse`。 */
  | { type: 'tool_args'; index: number; partialJson: string }
  | { type: 'tool_stop'; index: number }

/**
 * 流上的一个 chunk。
 *
 * `end` 必须最后出现且只出现一次。没收到 `end` 的流不完整，网关按错误处理。
 */
export type ModelStreamChunk = ModelDelta | { type: 'end'; response: ModelResponse }

export function isModelStreamEnd(
  chunk: ModelStreamChunk,
): chunk is { type: 'end'; response: ModelResponse } {
  return chunk.type === 'end'
}

/** 把模型消息压成纯文本（用于 token 估算、压缩与日志摘要）。 */
export function messageToText(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((block) => {
      switch (block.type) {
        case 'text':
          return block.text
        case 'thinking':
          return ''
        case 'tool_use':
          return `[tool_use ${block.name}] ${JSON.stringify(block.input)}`
        case 'tool_result':
          return `[tool_result ${block.toolUseId}] ${block.content}`
        default:
          return ''
      }
    })
    .join('\n')
}

export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((sum, m) => sum + messageToText(m).length, 0)
}

/** 按 list price 估算成本（每百万 token 单价）。 */
export interface ModelPricing {
  inputUsdPerMTok: number
  outputUsdPerMTok: number
  /** 缓存读写单价。允许 `undefined`，因为 Zod `.optional()` 解析出来就是 `number | undefined`。 */
  cacheReadUsdPerMTok?: number | undefined
  cacheWriteUsdPerMTok?: number | undefined
}

export function estimateCost(usage: ModelUsage, pricing: ModelPricing): number {
  const input = (usage.inputTokens / 1_000_000) * pricing.inputUsdPerMTok
  const output = (usage.outputTokens / 1_000_000) * pricing.outputUsdPerMTok
  const cacheRead = usage.cacheReadTokens
    ? (usage.cacheReadTokens / 1_000_000) *
      (pricing.cacheReadUsdPerMTok ?? pricing.inputUsdPerMTok * 0.1)
    : 0
  const cacheWrite = usage.cacheCreationTokens
    ? (usage.cacheCreationTokens / 1_000_000) *
      (pricing.cacheWriteUsdPerMTok ?? pricing.inputUsdPerMTok * 1.25)
    : 0
  return Number((input + output + cacheRead + cacheWrite).toFixed(6))
}

/** 内置价格表：只为估算，不准确时可用设置覆盖。 */
export const DEFAULT_PRICING: ModelPricing = {
  inputUsdPerMTok: 3,
  outputUsdPerMTok: 15,
  cacheReadUsdPerMTok: 0.3,
  cacheWriteUsdPerMTok: 3.75,
}
