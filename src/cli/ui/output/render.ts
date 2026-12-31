/**
 * CLI 渲染层的对外门面。
 *
 * 实际实现已按职责拆分：
 * - `formatters/`：错误、token、验证标签、JSON 兜底等纯格式化函数；
 * - `presenters/`：事件 → 显示项的纯投影（`project.ts`）、行式视图（`line.ts`）与终态结果视图；
 * - `renderers/`：三种输出格式（text / json / stream-json）的落流方式；
 * - `event-view.ts`：事件载荷的类型收窄读取。
 *
 * 本文件保留既有导出（`src/index.ts`、TUI、审批提示与测试都从这里取），
 * 不在这里新增格式分支。
 */

import type { TaskEvent } from '../../../shared/contracts'
import { presentSingleEventText } from './presenters/line'
import type { OutputFormat } from './renderers/types'

export { formatApprovalReason, formatTaskFailure, formatToolFailure } from './formatters/error'
export { formatTokenCount, formatUsageTokens } from './formatters/tokens'
export { validationCheckLabel, validationStatusLabel } from './formatters/validation'
export { buildJsonResult, renderFinalText } from './presenters/result-presenter'
export type { JsonResult } from './presenters/result-presenter'
export type { OutputFormat } from './renderers/types'

export function parseOutputFormat(value: string | undefined): OutputFormat {
  switch (value) {
    case 'json':
    case 'stream-json':
      return value
    case 'text':
    case undefined:
      return 'text'
    default:
      throw new Error(`Unsupported --output-format: ${value}. Expected text | json | stream-json.`)
  }
}

/** 把一条事件渲染成一行人类可读文本；返回 undefined 表示这条不值得占用一行。 */
export function renderEventText(event: TaskEvent): string | undefined {
  return presentSingleEventText(event)
}
