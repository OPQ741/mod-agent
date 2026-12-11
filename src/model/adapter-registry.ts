/**
 * Model protocol adapter registry.
 *
 * A provider brand/profile is configuration; an adapter is the wire protocol
 * implementation. Built-ins are registered here so the CLI/provider resolver
 * does not construct protocol clients in multiple places.
 */
import { AnthropicProvider } from './anthropic'
import { OpenAICompatProvider } from './openai-compat'
import type { ModelPricing, ModelProvider } from './types'

export type ModelAdapterId = 'anthropic' | 'openai-compat'

export interface ModelAdapterConfig {
  apiKey?: string
  baseUrl?: string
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
    }),
})
