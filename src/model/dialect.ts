/**
 * OpenAI 兼容端点的**参数方言**。
 *
 * 同一份 Chat Completions 请求体，各家接受度并不一样：
 * - o 系列 / gpt-5 拒绝 `max_tokens`，只认 `max_completion_tokens`；
 * - 推理模型拒绝 `temperature`（只接受默认值 1）；
 * - 部分网关不认 `stream_options.include_usage`；
 * - `reasoning_effort` 只有一部分实现认。
 *
 * 处理策略分两层，缺一不可：
 * 1. **按模型名预判**（`initialDialect`）：o 系列直接发 `max_completion_tokens`，
 *    省掉一次必然失败的往返；
 * 2. **按 400 报错降级**（`degrade`）：报错里必须同时出现参数名与否定词才降级，
 *    其它 400（模型名写错、上下文超限）原样抛出 —— 把它们当兼容问题重发，
 *    只会让真正的配置错误多绕一个来回，还把原因藏起来。
 *
 * 降级是有终点的：每个参数只会变得更保守一次，全部保守之后 `degrade` 返回
 * `undefined`，调用方据此把原始错误抛给用户。
 */

import { AppError } from '../shared/errors'

export type MaxTokensField = 'max_tokens' | 'max_completion_tokens' | 'none'

export type DegradableParam = 'stream_options' | 'max_tokens' | 'temperature' | 'reasoning_effort'

export interface OpenAIDialect {
  /** 是否发送 `stream_options: { include_usage: true }`。 */
  includeUsage: boolean
  /** `max_tokens` 字段名；`none` 表示上游两个都不认，干脆不发。 */
  maxTokens: MaxTokensField
  /** 是否发送 `temperature`。 */
  sendTemperature: boolean
  /** 是否发送 `reasoning_effort`（只在调用方显式给了 effort 时才用得上）。 */
  sendReasoningEffort: boolean
}

/**
 * 按模型名预判方言。
 *
 * 只认两个前缀：`o1/o3/o4`（OpenAI 推理系列）与 `gpt-5`。猜错的代价是一次
 * 降级往返，猜对省一次 —— 所以宁可少猜：不认识的模型一律按最通用的组合发。
 */
export function initialDialect(model: string): OpenAIDialect {
  const normalized = model.trim().toLowerCase()
  const reasoning = /^(o[1-9]|gpt-5)/.test(normalized)
  return {
    includeUsage: true,
    maxTokens: reasoning ? 'max_completion_tokens' : 'max_tokens',
    // 推理模型只接受默认 temperature；其它模型照常发，错了再降级
    sendTemperature: !reasoning,
    sendReasoningEffort: true,
  }
}

/** 参数名 → 报错里的识别模式。 */
const PARAM_PATTERNS: ReadonlyArray<[DegradableParam, RegExp]> = [
  ['stream_options', /stream_options|include_usage/i],
  ['max_tokens', /max_(?:completion_)?tokens/i],
  ['temperature', /\btemperature\b/i],
  ['reasoning_effort', /reasoning_effort/i],
]

/**
 * 报错是不是"这个参数不被支持"。
 *
 * 判据两条同时成立：出现参数名 + 出现否定词。少了否定词就会把
 * "max_tokens exceeds the model limit" 这类真实配置错误也降级掉。
 */
export function unsupportedParam(err: unknown): DegradableParam | undefined {
  if (!(err instanceof AppError) || err.code !== 'MODEL_BAD_REQUEST') return undefined
  const text = err.message
  if (
    !/(unsupported|not support|does not support|unrecognized|unknown (?:parameter|field)|invalid)/i.test(
      text,
    )
  ) {
    return undefined
  }
  for (const [param, pattern] of PARAM_PATTERNS) {
    if (pattern.test(text)) return param
  }
  return undefined
}

/**
 * 降一级；已经退无可退时返回 `undefined`（= 不要再重试）。
 *
 * `stream_options` 的降级按**端点**记忆（调用方存在 provider 实例上，不区分模型），
 * 因为它是网关能力而不是模型能力；其余三项都在模型这一层。
 */
export function degrade(state: OpenAIDialect, param: DegradableParam): OpenAIDialect | undefined {
  switch (param) {
    case 'stream_options':
      return state.includeUsage ? { ...state, includeUsage: false } : undefined
    case 'max_tokens':
      if (state.maxTokens === 'max_tokens') return { ...state, maxTokens: 'max_completion_tokens' }
      if (state.maxTokens === 'max_completion_tokens') return { ...state, maxTokens: 'none' }
      return undefined
    case 'temperature':
      return state.sendTemperature ? { ...state, sendTemperature: false } : undefined
    case 'reasoning_effort':
      return state.sendReasoningEffort ? { ...state, sendReasoningEffort: false } : undefined
  }
}
