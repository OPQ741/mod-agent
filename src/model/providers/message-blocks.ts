/**
 * 把内容块数组压成纯文本。
 *
 * 两个协议共用这一步，只取可读文本，`thinking` 与 `tool_use` 不进文本。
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
        case 'thinking':
        case 'tool_use':
          return ''
      }
    })
    .join('\n')
}
