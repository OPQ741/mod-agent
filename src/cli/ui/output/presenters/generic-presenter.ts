/**
 * 契约外未知事件的兜底文案——过渡期导出。
 *
 * P2 起投影层统一产出 `generic` 项（`[type] payload`），这里只保留旧签名；
 * P7 删除。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import { presentSingleEventText } from './line'

export function presentGenericEvent(event: TaskEvent): string {
  return presentSingleEventText(event) ?? ''
}
