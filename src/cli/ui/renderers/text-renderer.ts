/**
 * text 格式渲染器：事件走 stderr 人读行，终态摘要与流式正文走 stdout。
 *
 * 若注入的 io 自带 `event` 通道（全屏 TUI / scrollback TUI），
 * 事件与流式增量原样转交它维护消息 / 工具生命周期，终态交给它的 `final` 排版；
 * 否则走行式输出控制器（`ui/output.ts`）：投影 → 行格式化 → 有序队列与背压。
 */

import type { TaskEvent, TaskMode, TransientUiEvent } from '../../../shared/contracts'
import type { DriveResult } from '../../../runtime/driver'
import type { CliIo } from '../../io'
import { createOutputController, type OutputController } from '../output'
import type { TuiIo } from '../tui'
import type { OutputRenderer } from './types'

export interface TextRendererOptions {
  mode?: TaskMode
  verbose?: boolean
}

export function createTextRenderer(io: CliIo, options: TextRendererOptions = {}): OutputRenderer {
  const forwardEvent = (event: TaskEvent): void => {
    io.event?.(event)
  }
  const hasEventChannel = typeof io.event === 'function'
  const tuiSink = io as Partial<TuiIo>
  const hasTuiFinal = typeof tuiSink.final === 'function'
  /** 临时 UI 事件的内存序号，只用于 TUI 事件键去重，不写库。 */
  let transientSeq = 0
  /** 行式控制器按需创建：走 TUI 事件通道时不挂输出流监听。 */
  let controller: OutputController | undefined
  const getController = (): OutputController => {
    controller ??= createOutputController(io, {
      context: { mode: options.mode ?? 'edit', verbose: options.verbose ?? false },
      // P2 保持改造前行为：delta 入队即写（同步）、心跳关闭；
      // P4 再切换到规范默认的 50ms 合并窗口与等待心跳。
      deltaFlushMs: 0,
      heartbeat: false,
    })
    return controller
  }

  const onTransient = (event: TransientUiEvent): void => {
    if (event.type !== 'agent.message_delta') return
    const text = event.payload.text
    if (text.length === 0) return
    if (hasEventChannel) {
      transientSeq += 1
      forwardEvent({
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
    getController().onTransient(event)
  }

  return {
    onEvent(event: TaskEvent) {
      // 落库的正文增量只用于审计 / 恢复；正文已通过内存临时通道实时送出，不再重放给 UI。
      if (event.type === 'agent.message_delta') return
      // 全屏 TUI 消费结构化事件并维护稳定的 message / tool-call 生命周期；
      // 行式 CLI 没有 event 通道，走投影 + 行式控制器。
      if (hasEventChannel) {
        forwardEvent(event)
        return
      }
      getController().onEvent(event)
    },
    onTransient,
    final(taskId: string, result: DriveResult) {
      // 交互 TUI 已通过事件流打印了失败/完成信息；收尾交给 TUI 排版，避免再重复一遍错误原因。
      if (hasEventChannel && hasTuiFinal) {
        tuiSink.final?.({
          taskId,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {}),
          ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
        })
        return
      }
      getController().final(taskId, result)
    },
    flush() {
      return controller ? controller.flush() : Promise.resolve()
    },
  }
}
