/**
 * 任务域事件的人读文本（text 格式）——过渡期导出。
 *
 * P2 起实现全部委托投影 + 行式视图（`line.ts`）；保留这些函数名供未迁移调用方与既有测试使用，
 * P7 统一删除（规范 §10）。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import { presentSingleEventText } from './line'

export { describeTaskWarning } from './vocabulary'

export function presentTaskCreated(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskQueued(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskStarted(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskPaused(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskStatusChanged(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentPlanReady(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentPlanUpdated(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskWarning(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentCheckpointCreated(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskFailed(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}

export function presentTaskCancelled(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}
