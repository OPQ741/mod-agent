/**
 * 任务域事件的人读文本（text 格式）。
 *
 * 纯函数：只读事件载荷、返回一行文本或 undefined，不碰终端。
 */

import type { TaskEvent, TaskWarningPayload } from '../../../shared/contracts'
import { payloadOf } from '../event-view'
import { safeJson } from '../formatters/json'

export function presentTaskStatusChanged(event: TaskEvent): string {
  const p = payloadOf(event, 'task.status_changed')
  const from = p.from ? `${p.from} → ` : ''
  const subtype = p.subtype ? ` (${p.subtype})` : ''
  return `[状态] ${from}${p.to}${subtype}`
}

export function presentPlanReady(event: TaskEvent): string {
  const p = payloadOf(event, 'task.plan_ready')
  const file = p.planFilePath ? ` · ${p.planFilePath}` : ''
  return `[计划] 已提交 ${p.steps} 个步骤${file}`
}

export function presentPlanUpdated(event: TaskEvent): string {
  const p = payloadOf(event, 'task.plan_updated')
  const file = p.planFilePath ? ` · ${p.planFilePath}` : ''
  return `[计划] v${p.revision} 已更新 · ${p.done}/${p.steps} 完成${file}`
}

export function presentTaskWarning(event: TaskEvent): string {
  return `[警告] ${describeWarning(payloadOf(event, 'task.warning'))}`
}

export function presentCheckpointCreated(event: TaskEvent): string {
  const p = payloadOf(event, 'checkpoint.created')
  return `[检查点] v${p.version}`
}

export function presentTaskFailed(event: TaskEvent): string {
  const p = payloadOf(event, 'task.failed')
  return `[失败] ${p.code}：${p.message}`
}

export function presentTaskCancelled(event: TaskEvent): string {
  const p = payloadOf(event, 'task.cancelled')
  return `[取消] ${p.reason || '已取消'}`
}

function describeWarning(payload: TaskWarningPayload): string {
  switch (payload.reason) {
    case 'context_compacted':
      return `上下文已压缩：${payload.beforeTokens} → ${payload.afterTokens} tokens（折叠 ${payload.folded} 条）`
    case 'no_progress':
    case 'no_progress_compressed':
      return '进度守卫触发：连续动作没有产生新进展'
    case 'clarification_required':
      return `模型提问：${payload.question}`
    case 'cancelled':
      return payload.message
    case 'pause_ignored':
    case 'cancel_ignored':
      return `控制请求被忽略（${payload.detail}）`
    case 'output_truncated':
      return `模型输出被截断（第 ${payload.attempt}/${payload.limit} 次续写）`
    case 'stream_interrupted':
      return `流式输出中断：${payload.message}（已恢复 ${payload.recoveredToolCalls} 个工具调用，剩余 ${payload.recoveriesLeft} 次）`
    case 'denial_limit_reached':
      return `审批拒绝次数达到上限（${payload.denials}）`
    case 'validation_failed':
      return `验证未通过（第 ${payload.attempt}/${payload.limit} 轮修复）`
    default:
      return safeJson(payload)
  }
}
