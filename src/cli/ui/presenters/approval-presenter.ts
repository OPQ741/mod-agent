/**
 * 审批域事件的人读文本（text 格式）。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { payloadOf } from '../event-view'
import { formatApprovalReason } from '../formatters/error'

export function presentApprovalRequired(event: TaskEvent): string {
  const p = payloadOf(event, 'approval.required')
  const target = p.detail ? ` ${p.detail}` : ''
  return `[审批] ${p.tool}${target} 需要批准：${formatApprovalReason(p.reason)}`
}

export function presentApprovalDecided(event: TaskEvent): string {
  const p = payloadOf(event, 'approval.decided')
  return `[审批] ${p.decision} · ${p.tool} · by ${p.by}`
}

export function presentApprovalExpired(event: TaskEvent): string {
  const p = payloadOf(event, 'approval.expired')
  return `[审批] 已过期 · ${p.tool} · 截止 ${p.expiresAt}`
}
