/**
 * 内置模型画像（上下文窗口 + 参考价格）。
 *
 * 压缩阈值、成本门禁与 `doctor` 报告需要知道模型的上下文窗口和单价。
 *
 * - 只按模型名前缀匹配，不做精确版本表，新版本出得快，精确表容易过时。
 * - 价格没把握就标"未核实"：窗口填小只会提前压缩，价格填错会污染预算门禁，
 *   所以这类条目只给窗口，`pricingKnown = false`。
 * - 价格可被 `settings.pricing` 覆盖。门禁只要量级正确，对账以服务商账单为准。
 */

import { DEFAULT_PRICING, type ModelPricing } from './types'

export interface ModelProfile {
  /** 命中的画像键（诊断用）。 */
  id: string
  contextWindowTokens: number
  /** 每百万 token 的参考价格。 */
  pricing: ModelPricing
  /** 价格是否已核实。`false` 时 `pricing` 只是默认估算值，`doctor` 要如实标"未核实"。 */
  pricingKnown: boolean
}

/** 没命中任何画像时的保守默认值。 */
export const DEFAULT_MODEL_PROFILE: ModelProfile = {
  id: 'default',
  contextWindowTokens: 200_000,
  pricing: DEFAULT_PRICING,
  pricingKnown: false,
}

interface CatalogEntry {
  /** 画像键，同时是小写匹配前缀；按数组顺序匹配，越具体越靠前。 */
  id: string
  contextWindowTokens: number
  /** 未核实价格的条目省略此字段，由 `DEFAULT_PRICING` 兜底。 */
  pricing?: ModelPricing
}

const CATALOG: readonly CatalogEntry[] = [
  {
    id: 'claude-sonnet-4',
    contextWindowTokens: 200_000,
    pricing: {
      inputUsdPerMTok: 3,
      outputUsdPerMTok: 15,
      cacheReadUsdPerMTok: 0.3,
      cacheWriteUsdPerMTok: 3.75,
    },
  },
  {
    id: 'claude-opus-4',
    contextWindowTokens: 200_000,
    pricing: {
      inputUsdPerMTok: 15,
      outputUsdPerMTok: 75,
      cacheReadUsdPerMTok: 1.5,
      cacheWriteUsdPerMTok: 18.75,
    },
  },
  {
    id: 'claude-3-5-sonnet',
    contextWindowTokens: 200_000,
    pricing: {
      inputUsdPerMTok: 3,
      outputUsdPerMTok: 15,
      cacheReadUsdPerMTok: 0.3,
      cacheWriteUsdPerMTok: 3.75,
    },
  },
  {
    id: 'gpt-4o-mini',
    contextWindowTokens: 128_000,
    pricing: { inputUsdPerMTok: 0.15, outputUsdPerMTok: 0.6 },
  },
  {
    id: 'gpt-4o',
    contextWindowTokens: 128_000,
    pricing: { inputUsdPerMTok: 2.5, outputUsdPerMTok: 10 },
  },
  {
    id: 'gpt-4.1',
    contextWindowTokens: 1_000_000,
    pricing: { inputUsdPerMTok: 2, outputUsdPerMTok: 8 },
  },
  // 以下只给窗口、不给价：这些家族的定价随版本与促销变动频繁
  { id: 'gpt-5', contextWindowTokens: 400_000 },
  { id: 'o4', contextWindowTokens: 200_000 },
  { id: 'o3', contextWindowTokens: 200_000 },
  { id: 'o1', contextWindowTokens: 200_000 },
  { id: 'deepseek', contextWindowTokens: 128_000 },
  { id: 'qwen3-coder', contextWindowTokens: 256_000 },
  { id: 'qwen', contextWindowTokens: 128_000 },
  { id: 'kimi', contextWindowTokens: 256_000 },
  { id: 'moonshot', contextWindowTokens: 128_000 },
  { id: 'glm', contextWindowTokens: 128_000 },
  { id: 'gemini', contextWindowTokens: 1_000_000 },
]

/**
 * 按模型名解析画像。
 *
 * 空名或未命中返回 `DEFAULT_MODEL_PROFILE`，不报错，因为本地 vLLM / Ollama 的模型名不固定。
 */
export function resolveModelProfile(model: string | undefined): ModelProfile {
  const normalized = (model ?? '').trim().toLowerCase()
  if (normalized.length > 0) {
    for (const item of CATALOG) {
      if (normalized.startsWith(item.id)) {
        return {
          id: item.id,
          contextWindowTokens: item.contextWindowTokens,
          pricing: item.pricing ?? DEFAULT_PRICING,
          pricingKnown: item.pricing !== undefined,
        }
      }
    }
  }
  return DEFAULT_MODEL_PROFILE
}

/**
 * 压缩阈值用的上下文窗口。
 *
 * 显式配置优先（例如代理可能截短上下文），没配置时回落到模型画像。
 */
export function resolveContextWindowTokens(
  configured: number | undefined,
  model: string | undefined,
): number {
  return configured ?? resolveModelProfile(model).contextWindowTokens
}
