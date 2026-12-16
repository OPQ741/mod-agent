/**
 * OpenAI 兼容端点的参数方言。
 *
 * 各家对同一份 Chat Completions 请求体的接受度不同：
 * - o 系列 / gpt-5 只认 `max_completion_tokens`；
 * - 推理模型只接受默认 `temperature`；
 * - 部分网关不认 `stream_options.include_usage`；
 * - `reasoning_effort` 只有部分实现认。
 *
 * 处理分两层：
 * 1. `initialDialect` 按模型名预判，省一次必然失败的往返；
 * 2. `degrade` 按 400 报错降级。报错需同时含参数名与否定词才降级，
 *    其它 400（模型名错、上下文超限）原样抛出。
 *
 * 每个参数只会降级一次，全部降完后 `degrade` 返回 `undefined`，调用方抛出原始错误。
 */

import { AppError } from '../../shared/errors'

export type MaxTokensField = 'max_tokens' | 'max_completion_tokens' | 'none'

export type DegradableParam = 'stream_options' | 'max_tokens' | 'temperature' | 'reasoning_effort'

export interface OpenAIDialect {
  /** 是否发送 `stream_options: { include_usage: true }`。 */
  includeUsage: boolean
  /** `max_tokens` 字段名；`none` 表示上游两个都不认，不发。 */
  maxTokens: MaxTokensField
  /** 是否发送 `temperature`。 */
  sendTemperature: boolean
  /** 是否发送 `reasoning_effort`（调用方给了 effort 才会用到）。 */
  sendReasoningEffort: boolean
}

/**
 * 按模型名预判方言。
 *
 * 只认 `o1/o3/o4`（OpenAI 推理系列）与 `gpt-5` 两类前缀，其余按最通用的组合发。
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
 * 需同时出现参数名和否定词，避免把 "max_tokens exceeds the model limit" 这类配置错误当成兼容问题。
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
 * 降一级；无可再降时返回 `undefined`，表示不再重试。
 *
 * `stream_options` 属于网关能力，按端点记忆（存在 provider 实例上）；其余三项按模型。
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
