/**
 * 流式增量与长命令进度的合并参数（从 `loop.ts` 搬出，纯搬移、行为不变）。
 *
 * 这些常量的取值都不是随手定的，理由就在下面每条的注释里：改大改小会直接影响
 * 落库量、首屏延迟和"看起来是否实时"。合并逻辑本身也在这里，见 `takeProgress`。
 */

import type { CommandOutputChunk } from "../../shared/contracts.js"
import { stripAnsi } from "../../shared/sanitize.js"

/** 单轮输出被截断时最多续写几次（超过就是"写不完"，要交给人）。 */
export const MAX_TRUNCATION_RECOVERIES = 3

/** 截断续写指令：明确说"接着写"，避免模型重新生成整段。 */
export const OUTPUT_TRUNCATED_CONTINUE =
  "[output-truncated] Your previous message was cut off by the output token limit " +
  "(stop_reason: max_tokens). Continue from exactly where it stopped — do not restart " +
  "the whole answer and do not summarize what you already wrote. " +
  "If the remaining work does not fit in one response, reply with a tool call that splits it."

/**
 * 流式增量的合并阈值。
 *
 * 每个 token 发一条事件会让事件表按 token 数量膨胀（一轮回答上千行），
 * 而事件是**落库**的，不是只往终端打。所以按"字符数或 chunk 数"攒一攒再发：
 * 首屏延迟最多几十毫秒，落库量降到几十条。
 */
export const DELTA_FLUSH_CHARS = 160
export const DELTA_FLUSH_CHUNKS = 8

/**
 * 断流恢复次数上限（每个任务）。
 *
 * 恢复会重新向模型发一次请求；若网络持续抖动，"恢复 → 又断 → 再恢复"会变成
 * 一条烧钱又不出结果的死循环。一次足够：第一次用来保住已经完成的工具调用，
 * 第二次仍断说明链路真的不可用，应该失败并把原因交给用户，而不是继续重试。
 */
export const MAX_STREAM_RECOVERIES = 1

/**
 * 长命令增量输出的合并间隔。
 *
 * 200ms 是"看起来是实时"与"落库量可接受"之间的折中：一个跑 30 秒的构建
 * 最多 150 条事件，而不是几千条；用户仍然能在一秒内看到进度在动。
 */
export const PROGRESS_TICK_MS = 200
/** 单条 `tool.progress` 的正文上限，超出的部分截断（完整输出仍在 `tool.completed`）。 */
export const PROGRESS_CHUNK_CHARS = 4_000

/** 等一个 tick；命令结束时由 `Promise.race` 提前唤醒，不会真的等满。 */
export function progressTick(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PROGRESS_TICK_MS)
    // 定时器不应把进程吊着（测试结束时尤其明显）
    if (typeof timer.unref === "function") timer.unref()
  })
}

/**
 * 把缓冲里的片段按流合并、清洗、截断，转成可发的事件正文。
 *
 * 按流分开是因为 stdout / stderr 混在一起会让人读不出哪句是错误；
 * `stripAnsi` 在这里做（而不是沙箱逐块做）：逐块清洗会把跨块的半个转义
 * 序列当成正文发出去，合并后再清洗才认得完整序列。
 */
export function takeProgress(
  queue: CommandOutputChunk[],
): Array<{ stream: "stdout" | "stderr"; text: string }> {
  if (queue.length === 0) return []
  const byStream = new Map<"stdout" | "stderr", string>()
  for (const chunk of queue.splice(0, queue.length)) {
    byStream.set(chunk.stream, (byStream.get(chunk.stream) ?? "") + chunk.text)
  }
  const out: Array<{ stream: "stdout" | "stderr"; text: string }> = []
  for (const [stream, raw] of byStream) {
    // 只去掉行尾空白：行首缩进是输出格式的一部分（测试报告的缩进树、表格对齐）
    const text = stripAnsi(raw).replace(/\s+$/u, "")
    if (text.trim().length === 0) continue
    out.push({
      stream,
      text: text.length > PROGRESS_CHUNK_CHARS ? `${text.slice(0, PROGRESS_CHUNK_CHARS)}…` : text,
    })
  }
  return out
}
