/**
 * text 格式渲染器：事件走 stderr 人读行，终态摘要与流式正文走 stdout。
 *
 * 若注入的 io 自带 `event` 通道（全屏 TUI / scrollback TUI），
 * 事件与流式增量转交它维护消息 / 工具生命周期，终态交给它的 `final` 排版；
 * 否则退回行式输出：`presentTextEvent` 一行一事件，`renderFinalText` 收尾。
 */

import type { TaskEvent, TransientUiEvent } from '../../../shared/contracts'
import type { DriveResult } from '../../../runtime/driver'
import type { CliIo } from '../../io'
import { presentTextEvent } from '../presenters/index'
import { renderFinalText } from '../presenters/result-presenter'
import type { TuiIo } from '../tui'
import type { OutputRenderer } from './types'

export function createTextRenderer(io: CliIo): OutputRenderer {
  /** 本次任务已流式写到 stdout 的正文；终态据此决定是否复读 summary。 */
  let streamedText = ''
  /** 临时 UI 事件的内存序号，只用于 TUI 事件键去重，不写库。 */
  let transientSeq = 0

  const onTransient = (event: TransientUiEvent): void => {
    if (event.type !== 'agent.message_delta') return
    const text = event.payload.text
    if (text.length === 0) return
    if (io.event) {
      transientSeq += 1
      io.event({
        eventId: `${event.taskId}:transient:${transientSeq}`,
        taskId: event.taskId,
        seq: 0,
        type: event.type,
        timestamp: event.timestamp,
        payload: event.payload,
        parentCallId: null,
      })
      return
    }
    streamedText += text
    io.out(text)
  }

  return {
    onEvent(event: TaskEvent) {
      // 正文增量已经通过内存临时通道实时送出；落库的检查点事件只用于审计/恢复，不再重放给 UI。
      if (event.type === 'agent.message_delta') return
      // 全屏 TUI 消费结构化事件并维护稳定的 message / tool-call 生命周期；
      // 行式 CLI 没有 event 通道，继续使用人读文本渲染。
      if (io.event) {
        io.event(event)
        return
      }
      const line = presentTextEvent(event)
      if (line !== undefined) io.err(`${line}\n`)
    },
    onTransient,
    final(_taskId: string, result: DriveResult) {
      // 交互 TUI 已通过事件流打印了失败/完成信息；收尾交给 TUI 排版，避免再重复一遍错误原因。
      const tuiSink = io as Partial<TuiIo>
      if (io.event && typeof tuiSink.final === 'function') {
        tuiSink.final({
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {}),
          ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
        })
        return
      }
      // 流式正文没以换行结尾时先补一个，避免摘要与正文粘成一行
      if (streamedText.length > 0) io.out('\n')
      const text = renderFinalText({
        ...(result.outcome ? { outcome: result.outcome } : {}),
        durationMs: result.durationMs,
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
        // 正文已流式输出，末尾不再重复 summary
        omitSummary: streamedText.length > 0,
      })
      if (text.length > 0) io.out(`${text}\n`)
    },
  }
}
