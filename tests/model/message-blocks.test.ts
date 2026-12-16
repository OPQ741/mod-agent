/**
 * `stringifyBlocks`：两个模型协议共用的内容块压平规则。
 *
 * 规则只有一条但很容易被改坏：只取可读文本，`thinking` / `tool_use` 必须为空。
 * 一旦把工具调用参数当正文拼进去，同一段历史发给 Anthropic 与 OpenAI 兼容端点，
 * 模型看到的东西就不一样了。
 */

import { describe, expect, it } from 'vitest'

import { stringifyBlocks } from '../../src/model/providers/message-blocks'

describe('stringifyBlocks', () => {
  it('text 与 tool_result 按原顺序用换行拼接', () => {
    expect(
      stringifyBlocks([
        { type: 'text', text: 'first' },
        { type: 'tool_result', content: 'tool output' },
        { type: 'text', text: 'last' },
      ]),
    ).toBe('first\ntool output\nlast')
  })

  it('thinking 与 tool_use 不进入正文，但保留空行占位', () => {
    expect(
      stringifyBlocks([
        { type: 'thinking' },
        { type: 'tool_use' },
        { type: 'text', text: 'visible' },
      ]),
    ).toBe('\n\nvisible')
  })

  it('空数组与空文本都返回空串，不做额外 trim', () => {
    expect(stringifyBlocks([])).toBe('')
    expect(stringifyBlocks([{ type: 'text', text: '' }])).toBe('')
    expect(stringifyBlocks([{ type: 'tool_result', content: '' }])).toBe('')
  })
})
