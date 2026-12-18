/**
 * 工具域事件的人读文本（text 格式）。
 *
 * `tool.progress` 不在这里占一行：长命令的增量输出只留给 stream-json 与 TUI 看板。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { payloadOf } from '../event-view'
import { formatToolFailure } from '../formatters/error'

export function presentToolStarted(event: TaskEvent): string {
  const p = payloadOf(event, 'tool.started')
  const detail = p.detail ? ` ${p.detail}` : ''
  return `[工具] ${p.tool}${detail} 开始`
}

export function presentToolCompleted(event: TaskEvent): string {
  const p = payloadOf(event, 'tool.completed')
  const ms = p.durationMs ? ` · ${p.durationMs}ms` : ''
  const truncated = p.truncated ? ' · 已截断' : ''
  const err = p.errorCode ? ` · ${p.errorCode}` : ''
  const why = p.errorMessage ? `（${formatToolFailure(p.errorCode, p.errorMessage)}）` : ''
  return `[工具] ${p.tool} ${p.status}${ms}${truncated}${err}${why}`
}
