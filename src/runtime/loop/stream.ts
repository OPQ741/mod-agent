/**
 * 流式增量与长命令进度的合并参数。取值影响落库量、首屏延迟和实时感，改动前
 * 看各常量的注释。合并逻辑见 `takeProgress`。
 */

import type { CommandOutputChunk } from '../../shared/contracts'
import { stripAnsi } from '../../shared/sanitize'

/** 单轮输出被截断时最多续写几次（超过就是"写不完"，要交给人）。 */
export const MAX_TRUNCATION_RECOVERIES = 3

/** 截断续写指令：明确说"接着写"，避免模型重新生成整段。 */
export const OUTPUT_TRUNCATED_CONTINUE =
  '[output-truncated] Your previous message was cut off by the output token limit ' +
  '(stop_reason: max_tokens). Continue from exactly where it stopped — do not restart ' +
  'the whole answer and do not summarize what you already wrote. ' +
  'If the remaining work does not fit in one response, reply with a tool call that splits it.'

/**
 * 落库检查点：逐 token 的视觉流走内存临时通道（`TransientUiEvent`），
 * 事件表只在整句、定时（1s）或单条上限（512 字符）时收到一条 `agent.message_delta`。
 * 这样 SQLite 事件量按句子/秒计，而不是按 token 计。
 */
export const DELTA_PERSIST_INTERVAL_MS = 1_000
export const DELTA_PERSIST_MAX_CHARS = 512
/** 整句边界：中英文句末标点、分号与换行。英文句点只在后跟空白/结尾时算。 */
export const DELTA_SENTENCE_BREAK = /[。！？!?；;\n]|\.(?=\s|$)/

/**
 * 断流恢复次数上限（每个任务）。一次用来保住已完成的工具调用，第二次仍断
 * 说明链路不可用，应失败并交给用户，避免持续抖动时反复重试烧钱。
 */
export const MAX_STREAM_RECOVERIES = 1

/**
 * 长命令增量输出的合并间隔。200ms 是实时感与落库量的折中：跑 30 秒的构建
 * 最多 150 条事件。
 */
const PROGRESS_TICK_MS = 200
/** 单条 `tool.progress` 的正文上限，超出的部分截断（完整输出仍在 `tool.completed`）。 */
const PROGRESS_CHUNK_CHARS = 4_000

/** 等一个 tick；命令结束时由 `Promise.race` 提前唤醒，不会真的等满。 */
export function progressTick(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PROGRESS_TICK_MS)
    // 定时器不应把进程吊着（测试结束时尤其明显）
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/**
 * 把缓冲里的片段按流合并、清洗、截断，转成可发的事件正文。stdout / stderr
 * 分开，免得读不出哪句是错误；`stripAnsi` 放在合并之后，逐块清洗会漏掉跨块
 * 的转义序列。
 */
export function takeProgress(
  queue: CommandOutputChunk[],
): Array<{ stream: 'stdout' | 'stderr'; text: string }> {
  if (queue.length === 0) return []
  const byStream = new Map<'stdout' | 'stderr', string>()
  for (const chunk of queue.splice(0, queue.length)) {
    byStream.set(chunk.stream, (byStream.get(chunk.stream) ?? '') + chunk.text)
  }
  const out: Array<{ stream: 'stdout' | 'stderr'; text: string }> = []
  for (const [stream, raw] of byStream) {
    // 只去掉行尾空白：行首缩进是输出格式的一部分（测试报告的缩进树、表格对齐）
    const text = stripAnsi(raw).replace(/\s+$/u, '')
    if (text.trim().length === 0) continue
    out.push({
      stream,
      text: text.length > PROGRESS_CHUNK_CHARS ? `${text.slice(0, PROGRESS_CHUNK_CHARS)}…` : text,
    })
  }
  return out
}
