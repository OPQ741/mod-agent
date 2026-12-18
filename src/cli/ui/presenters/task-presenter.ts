/**
 * 任务域事件的人读文本（text 格式）。
 *
 * 纯函数：只读事件载荷、返回一行文本或 undefined，不碰终端。
 */

import type { TaskEvent, TaskQueuedReason } from '../../../shared/contracts'
import { isRecord } from '../../../shared/guards'
import { payloadOf } from '../event-view'
import { safeJson } from '../formatters/json'

const QUEUED_REASON_LABELS: Record<TaskQueuedReason, string> = {
  created: '新任务',
  resume_requested: '继续任务',
  recovered_after_process_exit: '进程退出后恢复',
}

export function presentTaskCreated(event: TaskEvent): string {
  const p = payloadOf(event, 'task.created')
  return `[任务] 已创建：${p.title} · 模式 ${p.mode}`
}

export function presentTaskQueued(event: TaskEvent): string {
  const p = payloadOf(event, 'task.queued')
  const label = QUEUED_REASON_LABELS[p.reason] ?? p.reason
  return `[任务] 已入队 · ${label}`
}

export function presentTaskStarted(event: TaskEvent): string {
  const p = payloadOf(event, 'task.started')
  return `[任务] 开始执行（来自 ${p.from}）`
}

export function presentTaskPaused(event: TaskEvent): string {
  const p = payloadOf(event, 'task.paused')
  return `[任务] 已暂停（来自 ${p.from}）`
}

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
  return `[警告] ${describeTaskWarning(payloadOf(event, 'task.warning'))}`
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

function warningText(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'string' ? value : value === undefined ? '' : safeJson(value)
}

function warningNumber(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '?'
}

/**
 * `task.warning` 的人话描述。
 *
 * 接收 `unknown` 并自行做运行时守卫：text presenter、TUI（事件载荷只保证是 Record）
 * 共用这一份文案，不再各自拼 `message ?? reason`。未知 reason 原样 JSON 兜底。
 */
export function describeTaskWarning(payload: unknown): string {
  const p: Record<string, unknown> = isRecord(payload) ? payload : {}
  switch (p['reason']) {
    case 'context_compacted':
      return `上下文已压缩：${warningNumber(p, 'beforeTokens')} → ${warningNumber(p, 'afterTokens')} tokens（折叠 ${warningNumber(p, 'folded')} 条）`
    case 'no_progress':
    case 'no_progress_compressed':
      return '进度守卫触发：连续动作没有产生新进展'
    case 'clarification_required':
      return `模型提问：${warningText(p, 'question')}`
    case 'cancelled':
      return warningText(p, 'message')
    case 'pause_ignored':
    case 'cancel_ignored':
      return `控制请求被忽略（${warningText(p, 'detail')}）`
    case 'output_truncated':
      return `模型输出被截断（第 ${warningNumber(p, 'attempt')}/${warningNumber(p, 'limit')} 次续写）`
    case 'stream_interrupted':
      return `流式输出中断：${warningText(p, 'message')}（已恢复 ${warningNumber(p, 'recoveredToolCalls')} 个工具调用，剩余 ${warningNumber(p, 'recoveriesLeft')} 次）`
    case 'denial_limit_reached':
      return `审批拒绝次数达到上限（${warningNumber(p, 'denials')}）`
    case 'validation_failed':
      return `验证未通过（第 ${warningNumber(p, 'attempt')}/${warningNumber(p, 'limit')} 轮修复）`
    default:
      return safeJson(payload)
  }
}
