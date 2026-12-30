/**
 * 审批域事件的人读文本（text 格式）——过渡期导出。
 *
 * P2 起委托投影 + 行式视图；P7 删除。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import { presentSingleEventText } from './line'

export function presentApprovalRequired(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentApprovalDecided(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentApprovalExpired(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}
