/**
 * 把内容块数组压成纯文本。
 *
 * 两个协议都需要这一步（工具结果既可能是字符串也可能是块数组），规则必须一致：
 * 只取可读文本，`thinking` 与 `tool_use` 不进文本 —— 否则同一段历史发给不同后端，
 * 模型看到的"工具返回了什么"会不一样。
 */

/** 能被文本化的最小块契约；`ContentBlock` 与 OpenAI 侧的本地块类型都满足。 */
type TextualBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_result'; content: string }
  | { type: 'thinking' }
  | { type: 'tool_use' }

export function stringifyBlocks(blocks: readonly TextualBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case 'text':
          return block.text
        case 'tool_result':
          return block.content
        // thinking / tool_use 不进文本：否则同一段历史发给不同后端，
        // 模型看到的"工具返回了什么"会不一致（见文件头注释）。
        case 'thinking':
        case 'tool_use':
          return ''
      }
    })
    .join('\n')
}
