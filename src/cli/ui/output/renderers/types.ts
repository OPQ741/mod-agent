/**
 * 输出格式渲染器的契约。
 *
 * 渲染器只消费事实（事件流 / 终态结果）并决定写到哪条流、用什么格式；
 * 不感知 runtime 内部，也不反向影响事件产生。
 */

import type { TaskEvent, TransientUiEvent } from '../../../../shared/contracts'
import type { DriveResult } from '../../../../runtime/driver'

export type OutputFormat = 'text' | 'json' | 'stream-json'

export interface OutputRenderer {
  /** 一条已落库（或 TUI 事件通道）的任务事件。 */
  onEvent(event: TaskEvent): void
  /** 仅内存的流式正文增量；只有 text 格式需要，json 系不接。 */
  onTransient?(event: TransientUiEvent): void
  /** 任务终态：json 系输出 result 对象，text 输出人读摘要或交给 TUI 排版。 */
  final(taskId: string, result: DriveResult): void
  /**
   * 等本任务的显示队列排空（底层流背压解除或已降级）后再返回（OUT-PIPE-4、OUT-FLOW-6）。
   * 事件回调本身不得 await；json 系不需要 flush。
   */
  flush?(): Promise<void>
}
