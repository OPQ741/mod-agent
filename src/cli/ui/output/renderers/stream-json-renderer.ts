/**
 * stream-json 格式渲染器：每个事件在 stdout 占一行 JSON，末尾补一行 `type:"result"`。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import type { DriveResult } from '../../../../runtime/driver'
import type { CliIo } from '../../../io'
import { buildJsonResult } from '../presenters/result-presenter'
import type { OutputRenderer } from './types'

export function createStreamJsonRenderer(io: CliIo): OutputRenderer {
  return {
    onEvent(event: TaskEvent) {
      io.out(`${JSON.stringify(event)}\n`)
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
      io.out(`${JSON.stringify(payload)}\n`)
    },
  }
}
