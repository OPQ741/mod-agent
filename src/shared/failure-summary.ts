/**
 * 从命令输出里提取可定位的失败摘要（verification-and-multiagent.md §4 第 2 步）。
 *
 * 不把超长日志无过滤塞进上下文 —— 那只会挤掉推理所需的空间，而且模型在
 * 一万行 vitest 输出里找不出真正那一条断言。
 *
 * 放在 `shared` 而不是 `tools/builtin/command`：产出方是命令工具，但消费方
 * 是 `validation/runner` 与交付报告。挂在 tools 下会让 validation 反向依赖
 * tools 的具体实现（architecture-layers.md §4）。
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
