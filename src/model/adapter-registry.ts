/**
 * Model protocol adapter registry.
 *
 * A provider brand/profile is configuration; an adapter is the wire protocol
 * implementation. Built-ins are registered here so the CLI/provider resolver
 * does not construct protocol clients in multiple places.
 *
 * 传输参数（鉴权风格 / 附加头 / query）在这里只是**透传**：它们属于配置，
 * 不属于协议。适配器只负责"把这个头放到请求上"，不解释它从哪来。
 */
import { AnthropicProvider } from './anthropic'
import { OpenAICompatProvider } from './openai-compat'
import type { ModelAuthStyle } from '../shared/transport'
import type { ModelPricing, ModelProvider } from './types'

export type ModelAdapterId = 'anthropic' | 'openai-compat'

export interface ModelAdapterConfig {
  apiKey?: string
  baseUrl?: string
  /** 鉴权头风格；省略时按协议取默认值。 */
  authStyle?: ModelAuthStyle
  /** 已展开 `${VAR}` 的附加请求头。 */
  extraHeaders?: Readonly<Record<string, string>>
  /** 已展开 `${VAR}` 的附加 query（Azure 的 api-version 等）。 */
  query?: Readonly<Record<string, string>>
  pricing: ModelPricing
}

export interface ModelAdapter {
  readonly id: ModelAdapterId
  readonly protocol: 'anthropic-messages' | 'openai-chat-completions'
  create(config: ModelAdapterConfig): ModelProvider
}

const adapters = new Map<ModelAdapterId, ModelAdapter>()

export function registerModelAdapter(adapter: ModelAdapter): void {
  if (adapters.has(adapter.id)) {
    throw new Error(`Model adapter "${adapter.id}" is already registered`)
  }
  adapters.set(adapter.id, adapter)
}

export function getModelAdapter(id: ModelAdapterId): ModelAdapter {
  const adapter = adapters.get(id)
  if (!adapter) throw new Error(`No model adapter registered for "${id}"`)
  return adapter
}

export function listModelAdapters(): readonly ModelAdapter[] {
  return [...adapters.values()]
}

export function createModelAdapter(id: ModelAdapterId, config: ModelAdapterConfig): ModelProvider {
  return getModelAdapter(id).create(config)
}

registerModelAdapter({
  id: 'anthropic',
  protocol: 'anthropic-messages',
  create: (config) =>
    new AnthropicProvider({
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      pricing: config.pricing,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.authStyle ? { authStyle: config.authStyle } : {}),
      ...(config.extraHeaders ? { extraHeaders: config.extraHeaders } : {}),
      ...(config.query ? { query: config.query } : {}),
    }),
})

registerModelAdapter({
  id: 'openai-compat',
  protocol: 'openai-chat-completions',
  create: (config) =>
    new OpenAICompatProvider({
      baseUrl: config.baseUrl ?? 'https://api.openai.com/v1',
      pricing: config.pricing,
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.authStyle ? { authStyle: config.authStyle } : {}),
      ...(config.extraHeaders ? { extraHeaders: config.extraHeaders } : {}),
      ...(config.query ? { query: config.query } : {}),
    }),
})
