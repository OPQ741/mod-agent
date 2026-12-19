/**
 * 事件 → 人读文本的纯分发入口（text 格式）。
 *
 * 契约内的事件类型逐一显式路由到各域 presenter；新增事件类型时，
 * 这里的 `switch (type)` 是 `TaskEventType` 联合的穷尽 switch，
 * 漏掉分支会被类型检查 / `switch-exhaustiveness-check` 拦下。
 * 契约外的未知类型仍走 `[type] payload` 兜底，不吞事件。
 */

import { TASK_EVENT_TYPES, type TaskEvent, type TaskEventType } from '../../../shared/contracts'
import {
  presentApprovalDecided,
  presentApprovalExpired,
  presentApprovalRequired,
} from './approval-presenter'
import { presentGenericEvent } from './generic-presenter'
import { presentModelRequested, presentModelResponded, presentRetryApi } from './model-presenter'
import { presentFileChanged } from './result-presenter'
import {
  presentCheckpointCreated,
  presentPlanReady,
  presentPlanUpdated,
  presentTaskCancelled,
  presentTaskCreated,
  presentTaskFailed,
  presentTaskPaused,
  presentTaskQueued,
  presentTaskStarted,
  presentTaskStatusChanged,
  presentTaskWarning,
} from './task-presenter'
import { presentToolCompleted, presentToolStarted } from './tool-presenter'
import { presentValidationCompleted, presentValidationStarted } from './validation-presenter'

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(TASK_EVENT_TYPES)

function isTaskEventType(type: string): type is TaskEventType {
  return KNOWN_EVENT_TYPES.has(type)
}

/** 把一条事件渲染成一行人类可读文本；返回 undefined 表示这条不值得占用一行。 */
export function presentTextEvent(event: TaskEvent): string | undefined {
  if (!isTaskEventType(event.type)) return presentGenericEvent(event)
  return presentKnownEvent(event, event.type)
}

function presentKnownEvent(event: TaskEvent, type: TaskEventType): string | undefined {
  switch (type) {
    case 'task.status_changed':
      return presentTaskStatusChanged(event)
    case 'task.plan_ready':
      return presentPlanReady(event)
    case 'task.plan_updated':
      return presentPlanUpdated(event)
    case 'tool.started':
      return presentToolStarted(event)
    case 'tool.progress':
      // 长命令的增量输出不在 text 格式里逐行打印，只留给 stream-json 消费端。
      return undefined
    case 'tool.completed':
      return presentToolCompleted(event)
    case 'task.created':
      return presentTaskCreated(event)
    case 'task.queued':
      return presentTaskQueued(event)
    case 'task.started':
      return presentTaskStarted(event)
    case 'task.environment':
      // 运行指纹是给 trace / 排查用的元数据，不占状态行。
      return undefined
    case 'task.paused':
      return presentTaskPaused(event)
    case 'model.requested':
      return presentModelRequested(event)
    case 'model.responded':
      return presentModelResponded(event)
    case 'agent.message_delta':
      // 增量正文由 session 直接写到 stdout，不作为状态行。
      return undefined
    case 'approval.required':
      return presentApprovalRequired(event)
    case 'approval.decided':
      return presentApprovalDecided(event)
    case 'approval.expired':
      return presentApprovalExpired(event)
    case 'file.changed':
      return presentFileChanged(event)
    case 'validation.started':
      return presentValidationStarted(event)
    case 'validation.completed':
      return presentValidationCompleted(event)
    case 'checkpoint.created':
      return presentCheckpointCreated(event)
    case 'task.warning':
      return presentTaskWarning(event)
    case 'task.completed':
      // 完成标题、改动文件、验证证据与用量统一由终态摘要输出，不再单占一行。
      return undefined
    case 'task.failed':
      return presentTaskFailed(event)
    case 'task.cancelled':
      return presentTaskCancelled(event)
    case 'retry.api':
      return presentRetryApi(event)
    default: {
      // 穷尽性哨兵：TASK_EVENT_TYPES 新增类型而这里漏写分支时，编译会在此报错。
      const exhaustive: never = type
      return exhaustive
    }
  }
}
