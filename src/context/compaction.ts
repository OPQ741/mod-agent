/**
 * 分层压缩流水线（context-engineering.md §5.1）。
 *
 * 从最廉价到最重，只有必要时才动用最重的手段：
 *   第 0 层  执行时截断（保头尾）—— 已在工具层做掉
 *   第 0.5 层 大结果落盘 —— 已在执行器做掉
 *   第 1 层  去重
 *   第 2 层  折叠旧 observation（超过最近 5 轮的各折叠成一行）
 *   第 3 层  LLM 摘要（兜底档，可插拔）
 *
 * 两条约束：
 * 1. 只在 turn boundary 触发，中途压缩会让工具调用配对断裂。
 * 2. 不破坏 tool_use 与 tool_result 的配对。
 *
 * 裁剪历史会改变已缓存的前缀，所以触发阈值做成配置项，由调用方按缓存热度权衡（model-gateway.md §5.2）。
 */

import { estimateMessagesTokens, heuristicTokenizer, type Tokenizer } from '../shared/tokens'
import type { ContentBlock, ModelMessage } from '../shared/message'
import { messageToText } from '../shared/message'
import { buildContinuationPrompt } from './system-prompt'

export { estimateMessagesTokens } from '../shared/tokens'

interface CompactionOptions {
  contextWindowTokens: number
  /** 占用比例超过这个值即触发（默认 0.8）。 */
  threshold?: number
  /** 保留最近多少轮不折叠。 */
  keepRecentRounds?: number
  /**
   * 消息之外固定占用的 token（本轮下发的工具 schema 等）。
   * 不进消息数组，但同样占窗口，估算总占用时必须计入。
   */
  overheadTokens?: number
  /**
   * 估算校正系数（见 `createTokenCalibrator`），默认 1。
   * 用供应商返回的 usage 校准后，压缩判断按 `估算 × 系数` 比较窗口。
   */
  calibrationFactor?: number
  /** 分词器，默认启发式估算；接入精确 tokenizer 后可在此注入。 */
  tokenizer?: Tokenizer
  /** 兜底摘要器；不提供时只做规则式压缩，不调用模型。 */
  summarizer?: (messages: readonly ModelMessage[]) => Promise<string>
}

interface CompactionResult {
  messages: ModelMessage[]
  compacted: boolean
  /** 被折叠的 observation 数量。 */
  folded: number
  /** 被整体丢弃的轮次数。 */
  droppedRounds: number
  summary?: string
  /** 压缩前后的 token 估算，用于可观测性。 */
  beforeTokens: number
  afterTokens: number
}

const DEFAULT_KEEP_RECENT = 5

/** 本轮总占用估算：消息 + 固定开销（工具 schema），再乘校正系数。 */
function totalTokens(messages: readonly ModelMessage[], options: CompactionOptions): number {
  const tokenizer = options.tokenizer ?? heuristicTokenizer
  const raw = estimateMessagesTokens(messages, tokenizer) + (options.overheadTokens ?? 0)
  const factor = options.calibrationFactor ?? 1
  return Math.ceil(raw * factor)
}

/** 是否应该压缩。 */
export function shouldCompact(
  messages: readonly ModelMessage[],
  options: CompactionOptions,
): boolean {
  const threshold = options.threshold ?? 0.8
  return totalTokens(messages, options) > options.contextWindowTokens * threshold
}

/**
 * 执行规则式压缩。
 *
 * 保序不变量：
 * - 第 0 条（system）永远保留；
 * - 所有连续前置 user（环境块 + 用户请求 + 规则）永远保留，防止目标漂移；
 * - 末尾若干轮完整保留；
 * - 中间部分按轮折叠，tool_use 与它的 tool_result 成对处理。
 */
export async function compact(
  messages: readonly ModelMessage[],
  options: CompactionOptions,
): Promise<CompactionResult> {
  const beforeTokens = totalTokens(messages, options)
  const keepRecent = options.keepRecentRounds ?? DEFAULT_KEEP_RECENT

  if (!shouldCompact(messages, options)) {
    return {
      messages: [...messages],
      compacted: false,
      folded: 0,
      droppedRounds: 0,
      beforeTokens,
      afterTokens: beforeTokens,
    }
  }

  const head = takeHead(messages)
  const tail = takeTail(messages, keepRecent)
  // 尾区起点不得早于头区：消息很短时两者会重叠，首条 user 会被重复。
  const tailStart = Math.max(head.count, messages.length - tail.count)
  const middle = messages.slice(head.count, tailStart)
  const tailMessages = messages.slice(tailStart)

  const toolCalls = collectToolCalls(messages)
  let folded = 0
  const foldedMiddle: ModelMessage[] = []
  for (const message of middle) {
    if (message.role === 'tool' || isToolResultUser(message)) {
      const observations = observationsOf(message)
      folded += Math.max(1, observations.length)
      const lines =
        observations.length > 0
          ? observations.map((observation) => {
              const meta = observation.toolUseId ? toolCalls.get(observation.toolUseId) : undefined
              const target = meta ? toolTarget(meta.input) : undefined
              return foldObservation(observation.text, {
                ...(meta ? { toolName: meta.name } : {}),
                ...(target !== undefined ? { target } : {}),
                isError: observation.isError,
              })
            })
          : [foldObservation(messageToText(message), {})]
      foldedMiddle.push({ role: 'user', content: lines.join('\n') })
      continue
    }
    if (message.role === 'assistant' && containsOnlyToolUse(message)) {
      // 与它的结果一起折叠，不留悬空的 tool_use
      folded += 1
      const blocks = Array.isArray(message.content) ? message.content : []
      const calls = blocks.filter(
        (block): block is Extract<ContentBlock, { type: 'tool_use' }> => block.type === 'tool_use',
      )
      const lines = calls.map((call) => foldToolCall(toolCalls.get(call.id) ?? { name: call.name }))
      foldedMiddle.push({
        role: 'assistant',
        content:
          lines.length > 0
            ? lines.join('\n')
            : `[folded tool call] ${oneLineDigest(messageToText(message))}`,
      })
      continue
    }
    foldedMiddle.push(message)
  }

  let compactedMessages: ModelMessage[] = [...head.messages, ...foldedMiddle, ...tailMessages]
  let afterTokens = totalTokens(compactedMessages, options)
  let summary: string | undefined
  let droppedRounds = 0

  // 规则式还不够时，调用兜底摘要器把中段压成一段。
  // 中段为空不调用；摘要器返回空串（失败被调用方吞掉）时回落规则折叠，不能只留空的 `<context-compacted>`。
  if (middle.length > 0 && options.summarizer && afterTokens > options.contextWindowTokens * 0.6) {
    const summaryText = (await options.summarizer(middle)).trim()
    if (summaryText.length > 0) {
      summary = summaryText
      compactedMessages = [
        ...head.messages,
        { role: 'user', content: buildContinuationPrompt(summary) },
        ...tailMessages,
      ]
      droppedRounds = middle.length
      afterTokens = totalTokens(compactedMessages, options)
    }
  }

  return {
    messages: compactedMessages,
    compacted: true,
    folded,
    droppedRounds,
    ...(summary ? { summary } : {}),
    beforeTokens,
    afterTokens,
  }
}

/* ------------------------------------------------------------------ *
 * 结构化折叠
 * ------------------------------------------------------------------ */

const MAX_FOLD_CHARS = 220
/** 工具失败统一渲染成 `Error [CODE]: message`（见 renderToolResultForModel）。 */
const ERROR_CODE_RE = /^Error \[([A-Z0-9_]+)\]/u
/** 大结果落盘后输出对象里带 `uri`，是回读入口。 */
const ARTIFACT_URI_RE = /"uri"\s*:\s*"([^"]+)"/u
const PERSISTED_TO_RE = /persisted to ([^\s."]+)/u

interface ToolCallMeta {
  name: string
  input?: Record<string, unknown>
}

/** 扫描历史里所有 tool_use，建立 id → 工具名/入参 的映射。 */
function collectToolCalls(messages: readonly ModelMessage[]): Map<string, ToolCallMeta> {
  const calls = new Map<string, ToolCallMeta>()
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_use') calls.set(block.id, { name: block.name, input: block.input })
    }
  }
  return calls
}

interface Observation {
  toolUseId?: string
  text: string
  isError: boolean
}

/** 一条 tool 消息（或 user 里的 tool_result 块）可能承载多个并行结果。 */
function observationsOf(message: ModelMessage): Observation[] {
  if (typeof message.content === 'string') {
    return [
      {
        ...(message.toolCallId ? { toolUseId: message.toolCallId } : {}),
        text: message.content,
        isError: false,
      },
    ]
  }
  const out: Observation[] = []
  for (const block of message.content) {
    if (block.type === 'tool_result') {
      out.push({ toolUseId: block.toolUseId, text: block.content, isError: block.isError })
    }
  }
  return out
}

/** 从工具入参里挑最能标识"这次操作落在哪"的字段。 */
function toolTarget(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined
  for (const key of ['path', 'file_path', 'file', 'pattern', 'query', 'url']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  if (Array.isArray(input.command)) return input.command.map(String).join(' ')
  if (typeof input.executable === 'string') {
    const args = Array.isArray(input.args) ? input.args.map(String) : []
    return [input.executable, ...args].join(' ')
  }
  return typeof input.cwd === 'string' ? input.cwd : undefined
}

/**
 * 把一条 observation 折成结构化一行：工具名 / 目标 / 状态 / 诊断首段 / 落盘产物。
 *
 * 保留 `file:line`、错误码、artifact uri，模型事后才知道读过什么、哪里失败、完整输出在哪。
 */
function foldObservation(
  text: string,
  meta: { toolName?: string; target?: string; isError?: boolean } = {},
): string {
  const code = ERROR_CODE_RE.exec(text)?.[1]
  const artifact = ARTIFACT_URI_RE.exec(text)?.[1] ?? PERSISTED_TO_RE.exec(text)?.[1]
  const status = code ? `error[${code}]` : meta.isError ? 'failed' : 'ok'
  const parts: string[] = [meta.toolName ?? 'tool']
  if (meta.target) parts.push(oneLineDigest(meta.target))
  parts.push(status)
  const digest = oneLineDigest(text.replace(ERROR_CODE_RE, ''))
  if (digest.length > 0) parts.push(digest)
  if (artifact) parts.push(`artifact=${artifact}`)
  const line = `[folded observation] ${parts.join(' | ')}`
  return line.length > MAX_FOLD_CHARS ? `${line.slice(0, MAX_FOLD_CHARS)}…` : line
}

/** 被折叠的 tool_use：只留"调了什么、落在哪"，参数全丢。 */
function foldToolCall(meta: ToolCallMeta): string {
  const target = toolTarget(meta.input)
  return `[folded tool call] ${meta.name}${target ? `(${oneLineDigest(target)})` : ''}`
}

/* ------------------------------------------------------------------ *
 * 分段
 * ------------------------------------------------------------------ */

/** 头部：system + 所有连续前置 user（环境块、用户请求、项目规则所在）。 */
function takeHead(messages: readonly ModelMessage[]): { messages: ModelMessage[]; count: number } {
  const out: ModelMessage[] = []
  let count = 0
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'user') {
      out.push(message)
      count += 1
      continue
    }
    break
  }
  return { messages: out, count }
}

/**
 * 尾部：完整保留最近 N 个"轮次"。
 *
 * 一个轮次 = 一条 assistant（可能带 tool_use）+ 紧随其后的结果消息。
 * 从后往前扫，遇到 tool 结果就把对应的 assistant 一起纳入，保证配对完整。
 */
function takeTail(
  messages: readonly ModelMessage[],
  rounds: number,
): { messages: ModelMessage[]; count: number } {
  let index = messages.length - 1
  let countedRounds = 0

  while (index >= 0) {
    const message = messages[index]
    if (!message) break
    if (message.role === 'assistant') {
      countedRounds += 1
      if (countedRounds >= rounds) break
    }
    index -= 1
  }
  // 回退到发起该结果的 assistant 之前，不切断 tool_result
  let start = Math.max(0, index)
  for (let i = messages.length - 1; i > start; i -= 1) {
    const message = messages[i]
    if (message && (message.role === 'tool' || isToolResultUser(message))) {
      // 结果消息留在尾部时，start 前推到发起它的 assistant
      start = Math.min(start, findOwningAssistant(messages, i))
    }
  }
  return { messages: messages.slice(start), count: messages.length - start }
}

function findOwningAssistant(messages: readonly ModelMessage[], resultIndex: number): number {
  for (let i = resultIndex - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'assistant') return i
  }
  return 0
}

function isToolResultUser(message: ModelMessage): boolean {
  if (message.role !== 'user') return false
  return (
    Array.isArray(message.content) && message.content.some((block) => block.type === 'tool_result')
  )
}

function containsOnlyToolUse(message: ModelMessage): boolean {
  if (!Array.isArray(message.content)) return false
  return message.content.every((block) => block.type === 'tool_use' || block.type === 'thinking')
}

const MAX_DIGEST = 120

/** 把一段 observation 压成一行摘要。 */
function oneLineDigest(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= MAX_DIGEST) return flat
  return `${flat.slice(0, MAX_DIGEST)}…`
}

/**
 * 去重：连续完全相同的 user / tool 消息只留一条。
 */
export function dedupeMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = []
  let previousKey: string | undefined
  for (const message of messages) {
    const key = `${message.role}:${messageTextKey(message)}`
    if (key === previousKey && (message.role === 'tool' || message.role === 'user')) continue
    previousKey = key
    out.push(message)
  }
  return out
}

function messageTextKey(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((block: ContentBlock) =>
      block.type === 'text' ? block.text : block.type === 'tool_result' ? block.content : '',
    )
    .join('')
}
