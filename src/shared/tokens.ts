/**
 * Token 估算与裁剪。
 *
 * 按 token 而不是字符数裁剪（development-guide.md §6 第 4 条）：
 * 同样的阈值下，代码约三个字符一个 token，中文接近一个字符一个 token，
 * 按字符数会让英文仓库裁得过狠，中文仓库仍然超出窗口。
 *
 * `Tokenizer` 是分词能力的抽象：默认实现是启发式估算（无依赖、同步、确定性），
 * 后续接入 BPE 等精确分词器时只需实现该接口，调用方签名不变。
 */

import { messageToText, type ModelMessage } from './message'
import type { ToolSpec } from './tool-spec'

/** CJK / 全角字符大致一字一 token；其余按 ~3.6 字符一 token。 */
const CJK_RANGE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\u3000-\u303F\uAC00-\uD7AF]/

const DEFAULT_CLIP_MARKER = '\n…<truncated>…\n'

/**
 * 启发式权重换算成整数，避免浮点误差：3.6 = 18/5。
 * CJK 码点权重 18（1 token），其余 UTF-16 单元权重 5（1/3.6 token）。
 * `ceil(cjk + rest / 3.6) <= B` 等价于 `18*cjk + 5*rest <= 18*B`（B 为整数）。
 */
const WEIGHT_PER_TOKEN = 18
const CJK_WEIGHT = WEIGHT_PER_TOKEN
const NON_CJK_UNIT_WEIGHT = 5

export interface ClipOptions {
  /** 头部保留占比，默认 0.6。 */
  head?: number
  /** 尾部保留占比，默认 0.4。`head + tail` 须 ≤ 1。 */
  tail?: number
  /** 截断标记，默认 `\n…<truncated>…\n`。 */
  marker?: string
}

export interface ClipResult {
  text: string
  truncated: boolean
  /** 被丢弃的字符数，让模型知道丢了多少。 */
  droppedChars: number
}

/**
 * 分词器抽象。
 *
 * - `count` 必填：返回文本的 token 数（精确计数或估算）。
 * - `clip` 可选：按 token 预算保留头尾裁剪；不提供时走通用回退（按 `count` 二分）。
 *   自带高效实现的 tokenizer（如启发式线性扫描、BPE 按 token 下标切片）应自行实现。
 */
export interface Tokenizer {
  /** 实现标识，用于日志与诊断，如 `heuristic-v1`。 */
  readonly id: string
  count(text: string): number
  clip?(text: string, budgetTokens: number, options?: ClipOptions): ClipResult
}

/* ------------------------------------------------------------------ *
 * 启发式实现（默认）
 * ------------------------------------------------------------------ */

function heuristicCount(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) {
    if (CJK_RANGE.test(ch)) cjk += 1
  }
  const rest = text.length - cjk
  return Math.ceil(cjk + rest / 3.6)
}

/**
 * 启发式按预算裁剪：单趟线性扫描头/尾，O(n) 时间、O(1) 额外空间。
 *
 * 旧实现用字符二分反复 `slice + estimateTokens`（O(n log n) 且有大量临时串）。
 * 由于估算权重按码点可加、且全为正数，最长前缀/后缀可以一次线性累加得到；
 * 按码点推进也不会把代理对（emoji 等）从中间截断。
 */
function heuristicClip(text: string, budgetTokens: number, options: ClipOptions = {}): ClipResult {
  const head = options.head ?? 0.6
  const tail = options.tail ?? 0.4
  const marker = options.marker ?? DEFAULT_CLIP_MARKER

  const total = heuristicCount(text)
  if (total <= budgetTokens) {
    return { text, truncated: false, droppedChars: 0 }
  }
  if (budgetTokens <= 0) {
    return { text: '', truncated: true, droppedChars: text.length }
  }

  const markerTokens = heuristicCount(marker)
  const usable = Math.max(0, budgetTokens - markerTokens)
  const headTokens = Math.floor(usable * head)
  const tailTokens = Math.max(0, Math.floor(usable * tail))

  const headChars = headCharsWithinBudget(text, headTokens)
  const tailChars = tailCharsWithinBudget(text, tailTokens)

  const headPart = text.slice(0, headChars)
  const tailPart = tailChars > 0 ? text.slice(text.length - tailChars) : ''
  const out = tailPart ? `${headPart}${marker}${tailPart}` : headPart
  return {
    text: out,
    truncated: true,
    droppedChars: Math.max(0, text.length - headChars - tailChars),
  }
}

/** 单码点的 UTF-16 长度与权重。CJK_RANGE 只覆盖 BMP，代理对不可能是 CJK。 */
function codePointWeight(text: string, index: number, length: number): number {
  if (length !== 1) return NON_CJK_UNIT_WEIGHT * length
  return CJK_RANGE.test(text[index] ?? '') ? CJK_WEIGHT : NON_CJK_UNIT_WEIGHT
}

/** 不超过预算的最长前缀（UTF-16 下标）。 */
function headCharsWithinBudget(text: string, budget: number): number {
  const capacity = Math.floor(budget) * WEIGHT_PER_TOKEN
  if (!(capacity > 0)) return 0
  let used = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index)
    const length = code !== undefined && code > 0xffff ? 2 : 1
    const weight = codePointWeight(text, index, length)
    if (used + weight > capacity) break
    used += weight
    index += length
  }
  return index
}

/** 不超过预算的最长后缀长度（字符数），按码点从后往前累加，不劈开代理对。 */
function tailCharsWithinBudget(text: string, budget: number): number {
  const capacity = Math.floor(budget) * WEIGHT_PER_TOKEN
  if (!(capacity > 0)) return 0
  let used = 0
  let index = text.length
  while (index > 0) {
    let start = index - 1
    const low = text.charCodeAt(start)
    if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1)
      if (high >= 0xd800 && high <= 0xdbff) start -= 1
    }
    const length = index - start
    const weight = codePointWeight(text, start, length)
    if (used + weight > capacity) break
    used += weight
    index = start
  }
  return text.length - index
}

/** 创建默认启发式分词器（无依赖、同步、确定性）。 */
export function createHeuristicTokenizer(): Tokenizer {
  return {
    id: 'heuristic-v1',
    count: heuristicCount,
    clip: heuristicClip,
  }
}

/** 默认分词器实例。 */
export const heuristicTokenizer: Tokenizer = createHeuristicTokenizer()

/* ------------------------------------------------------------------ *
 * TokenCalibrator：用供应商 usage 校准启发式估算
 * ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ *
 * 对外函数（默认走启发式，可注入自定义 Tokenizer）
 * ------------------------------------------------------------------ */

export function estimateTokens(text: string, tokenizer: Tokenizer = heuristicTokenizer): number {
  return tokenizer.count(text)
}

/**
 * 估算一组消息的 token 数。唯一口径：所有调用方（压缩、流式 usage 兜底、
 * 校准观测）都走这里，不要再按字符长度另算一份。
 */
export function estimateMessagesTokens(
  messages: readonly ModelMessage[],
  tokenizer: Tokenizer = heuristicTokenizer,
): number {
  return messages.reduce((sum, message) => sum + tokenizer.count(messageToText(message)), 0)
}

/** 本轮下发的工具 schema 同样进 prompt，压缩估算必须把它算进去。 */
export function estimateToolSpecsTokens(
  specs: readonly ToolSpec[],
  tokenizer: Tokenizer = heuristicTokenizer,
): number {
  if (specs.length === 0) return 0
  return tokenizer.count(JSON.stringify(specs))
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
  options: ClipOptions = {},
  tokenizer: Tokenizer = heuristicTokenizer,
): ClipResult {
  if (tokenizer.clip) return tokenizer.clip(text, budgetTokens, options)
  return clipByCount(tokenizer, text, budgetTokens, options)
}

/** 没有自带 `clip` 的 tokenizer 走通用回退：二分查找不超过预算的最长前后缀。 */
function clipByCount(
  tokenizer: Tokenizer,
  text: string,
  budgetTokens: number,
  options: ClipOptions,
): ClipResult {
  const head = options.head ?? 0.6
  const tail = options.tail ?? 0.4
  const marker = options.marker ?? DEFAULT_CLIP_MARKER

  const total = tokenizer.count(text)
  if (total <= budgetTokens) {
    return { text, truncated: false, droppedChars: 0 }
  }
  if (budgetTokens <= 0) {
    return { text: '', truncated: true, droppedChars: text.length }
  }

  const markerTokens = tokenizer.count(marker)
  const usable = Math.max(0, budgetTokens - markerTokens)
  const headTokens = Math.floor(usable * head)
  const tailTokens = Math.max(0, Math.floor(usable * tail))

  const headChars = charsForTokens(tokenizer, text, headTokens, 'head')
  const tailChars = charsForTokens(tokenizer, text, tailTokens, 'tail')

  const headPart = text.slice(0, headChars)
  const tailPart = tailChars > 0 ? text.slice(text.length - tailChars) : ''
  const out = tailPart ? `${headPart}${marker}${tailPart}` : headPart
  return {
    text: out,
    truncated: true,
    droppedChars: Math.max(0, text.length - headChars - tailChars),
  }
}

/** 在 token 预算内最多能取多少字符（通用回退用）。 */
function charsForTokens(
  tokenizer: Tokenizer,
  text: string,
  budget: number,
  side: 'head' | 'tail',
): number {
  if (budget <= 0) return 0
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const sample = side === 'head' ? text.slice(0, mid) : text.slice(text.length - mid)
    if (tokenizer.count(sample) <= budget) lo = mid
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
