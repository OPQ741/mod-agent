/**
 * 事件 → 人读文本的纯分发入口（text 格式）。
 *
 * P2 起文案由投影层（`project.ts`）产出显示项、再经行式视图（`line.ts`）排版；
 * 本文件只保留 `presentTextEvent` 这一旧签名（OUT-PIPE-4、P7 收敛）。
 * 事件类型分支只出现在 `project.ts` 的穷尽 switch 里。
 */

import type { TaskEvent } from '../../../../shared/contracts'
import { presentSingleEventText } from './line'

export function presentTextEvent(event: TaskEvent): string | undefined {
  return presentSingleEventText(event)
}
