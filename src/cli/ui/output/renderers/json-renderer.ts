/**
 * json 格式渲染器：过程中不输出事件，任务结束时在 stdout 输出一个带缩进的 JSON 对象。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import type { DriveResult } from '../../../../runtime/driver'
import type { CliIo } from '../../../io'
import { buildJsonResult } from '../presenters/result-presenter'
import type { OutputRenderer } from './types'

export function createJsonRenderer(io: CliIo): OutputRenderer {
  return {
    onEvent(_event: TaskEvent) {
      // json 格式只在终态输出一个对象；事件不逐条落 stdout。
    },
    final(taskId: string, result: DriveResult) {
      const payload = buildJsonResult({
        taskId,
        ...(result.outcome ? { outcome: result.outcome } : {}),
        durationMs: result.durationMs,
        ...(result.usage ? { usage: result.usage } : {}),
        metrics: result.metrics,
        ...(result.pendingApproval ? { pendingApproval: result.pendingApproval } : {}),
      })
      io.out(`${JSON.stringify(payload, null, 2)}\n`)
    },
  }
}
