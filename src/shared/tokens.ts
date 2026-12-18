/**
 * Token 估算与裁剪。
 *
 * 按 token 而不是字符数裁剪（development-guide.md §6 第 4 条）：
 * 同样的阈值下，代码约三个字符一个 token，中文接近一个字符一个 token，
 * 按字符数会让英文仓库裁得过狠，中文仓库仍然超出窗口。
 */

import { messageToText, type ModelMessage } from './message'
import type { ToolSpec } from './tool-spec'

/** CJK / 全角字符大致一字一 token；其余按 ~3.6 字符一 token。 */
const CJK_RANGE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\u3000-\u303F\uAC00-\uD7AF]/

export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) {
    if (CJK_RANGE.test(ch)) cjk += 1
  }
  const rest = text.length - cjk
  return Math.ceil(cjk + rest / 3.6)
}

/**
 * 估算一组消息的 token 数。唯一口径：所有调用方（压缩、流式 usage 兜底、
 * 校准观测）都走这里，不要再按字符长度另算一份。
 */
export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(messageToText(message)), 0)
}

/** 本轮下发的工具 schema 同样进 prompt，压缩估算必须把它算进去。 */
export function estimateToolSpecsTokens(specs: readonly ToolSpec[]): number {
  if (specs.length === 0) return 0
  return estimateTokens(JSON.stringify(specs))
}

export interface TokenCalibratorOptions {
  /** 初始系数，默认 1（未观测前不校正）。 */
  initial?: number
  /** EWMA 平滑系数（新样本权重），默认 0.5。 */
  smoothing?: number
  /** 系数下限，默认 0.5。 */
  min?: number
  /** 系数上限，默认 2。 */
  max?: number
}

/**
 * 用供应商返回的 `usage` 校准启发式估算。
 *
 * `estimateTokens` 是纯函数，不持有状态；校正系数由调用方在决策点显式相乘。
 * 第一个样本直接采纳；之后按 EWMA 平滑；离谱样本（usage 缺失、口径不一致、
 * 比值不在 [0.25, 4] 内）直接丢弃，避免把门禁带偏。
 */
export interface TokenCalibrator {
  /** 当前系数：估算值 × 系数 ≈ 供应商口径，已限幅。 */
  factor: () => number
  /** 记录一次「估算 vs 实际」。无效样本静默忽略。 */
  observe: (estimated: number, actual: number) => void
}

export function createTokenCalibrator(options: TokenCalibratorOptions = {}): TokenCalibrator {
  const min = options.min ?? 0.5
  const max = options.max ?? 2
  const smoothing = options.smoothing ?? 0.5
  const clamp = (value: number): number => Math.min(max, Math.max(min, value))
  let factor = clamp(options.initial ?? 1)
  let samples = 0

  return {
    factor: () => factor,
    observe(estimated: number, actual: number): void {
      if (!Number.isFinite(estimated) || !Number.isFinite(actual)) return
      if (estimated <= 0 || actual <= 0) return
      const ratio = actual / estimated
      if (ratio < 0.25 || ratio > 4) return
      const clamped = clamp(ratio)
      factor = clamp(samples === 0 ? clamped : factor * (1 - smoothing) + clamped * smoothing)
      samples += 1
    },
  }
}

interface ClipResult {
  text: string
  truncated: boolean
  /** 被丢弃的字符数，让模型知道丢了多少。 */
  droppedChars: number
}

/**
 * 保留头尾的裁剪（development-guide.md §6 第 5 条）：
 * 文件开头是 import 与类定义，编译错误摘要在末尾，中间最该舍弃。
 *
 * `head` 与 `tail` 是占比，两者之和须 ≤ 1。
 */
export function clipByTokens(
  text: string,
  budgetTokens: number,
  options?: { head?: number; tail?: number; marker?: string },
): ClipResult {
  const head = options?.head ?? 0.6
  const tail = options?.tail ?? 0.4
  const marker = options?.marker ?? '\n…<truncated>…\n'

  const total = estimateTokens(text)
  if (total <= budgetTokens) {
    return { text, truncated: false, droppedChars: 0 }
  }
  if (budgetTokens <= 0) {
    return { text: '', truncated: true, droppedChars: text.length }
  }

  const markerTokens = estimateTokens(marker)
  const usable = Math.max(0, budgetTokens - markerTokens)
  const headTokens = Math.floor(usable * head)
  const tailTokens = Math.max(0, Math.floor(usable * tail))

  // 二分查找不超过预算的最长前缀 / 后缀。
  const headChars = charsForTokens(text, headTokens, 'head')
  const tailChars = charsForTokens(text, tailTokens, 'tail')

  const headPart = text.slice(0, headChars)
  const tailPart = tailChars > 0 ? text.slice(text.length - tailChars) : ''
  const out = tailPart ? `${headPart}${marker}${tailPart}` : headPart
  return {
    text: out,
    truncated: true,
    droppedChars: Math.max(0, text.length - headChars - tailChars),
  }
}

/** 在 token 预算内最多能取多少字符。 */
function charsForTokens(text: string, budget: number, side: 'head' | 'tail'): number {
  if (budget <= 0) return 0
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const sample = side === 'head' ? text.slice(0, mid) : text.slice(text.length - mid)
    if (estimateTokens(sample) <= budget) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * 按行裁剪并保留行号信息，用于 read_file 的分页输出。
 * 行号从 1 开始。
 */
export function clipLines(
  lines: readonly string[],
  offset: number,
  limit: number,
): {
  startLine: number
  endLine: number
  lines: string[]
  omittedBefore: number
  omittedAfter: number
} {
  const start = Math.max(0, offset)
  const end = Math.min(lines.length, start + limit)
  return {
    startLine: start + 1,
    endLine: end,
    lines: lines.slice(start, end),
    omittedBefore: start,
    omittedAfter: Math.max(0, lines.length - end),
  }
}
