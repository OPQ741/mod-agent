/**
 * 从命令输出里提取可定位的失败摘要（verification-and-multiagent.md §4 第 2 步）。
 *
 * 超长日志不直接放进上下文，只保留与失败相关的行。
 *
 * 放在 `shared`：产出方是命令工具，消费方是 `validation/runner` 与交付报告，
 * 放在 tools 下会让 validation 依赖 tools 的实现（architecture-layers.md §4）。
 */

import { EMPTY_OUTPUT_NOTICE, withEmptyNotice } from './output-notice'

const FAILURE_LINE_PATTERN =
  /(✕|×|✗|FAILED|FAIL|Error:|error TS\d+|AssertionError|Expected|Received|at .+\.(ts|tsx|js|jsx):\d+)/i

export function extractFailureSummary(stdout: string, stderr: string): string {
  const combined = `${stdout}\n${stderr}`
  const lines = combined.split('\n')
  const interesting = lines.filter((line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return false
    return FAILURE_LINE_PATTERN.test(trimmed)
  })
  const head = interesting.slice(0, 30).join('\n')
  if (head.trim().length === 0) {
    return withEmptyNotice(
      stdout.trim().length === 0 && stderr.trim().length === 0
        ? EMPTY_OUTPUT_NOTICE
        : combined.slice(0, 2_000),
    )
  }
  return head.length > 8_000 ? `${head.slice(0, 4_000)}\n…\n${head.slice(-4_000)}` : head
}
