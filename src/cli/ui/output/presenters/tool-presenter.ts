/**
 * 工具域事件的人读文本（text 格式）——过渡期导出。
 *
 * P2 起委托投影 + 行式视图；`tool.progress` 在行式仍不占一行。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import { presentSingleEventText } from './line'

export function presentToolStarted(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentToolCompleted(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}
