import { describe, expect, it } from 'vitest'
import { createPalette } from '../../src/cli/ui/color'
import { createMarkdownStream, renderMarkdown } from '../../src/cli/ui/markdown'

describe('cli/ui/markdown', () => {
  it('渲染标题、列表、代码块与行内语法，去掉原始 Markdown 标记', () => {
    const palette = createPalette(false)
    const lines = renderMarkdown(
      [
        '## 当前状态',
        '',
        '- 使用 `repo.read_file` 读取',
        '- **计划模式** 只读',
        '1. [文档](https://example.com)',
        '',
        '```ts',
        'const answer = 42',
        '```',
      ].join('\n'),
      palette,
    )

    expect(lines).toContain('▍ 当前状态')
    expect(lines).toContain('• 使用 repo.read_file 读取')
    expect(lines).toContain('• 计划模式 只读')
    expect(lines).toContain('1. 文档 (https://example.com)')
    expect(lines).toContain('  ╭─ ts')
    expect(lines).toContain('  │ const answer = 42')
    expect(lines).toContain('  ╰─')
    expect(lines.join('\n')).not.toContain('**')
    expect(lines.join('\n')).not.toContain('`')
  })

  it('流式渲染只在完整行到达时输出，半行留到 flush', () => {
    const palette = createPalette(false)
    const stream = createMarkdownStream(palette)

    expect(stream.push('第一段**加')).toEqual([])
    expect(stream.partial()).toBe('第一段**加')
    expect(stream.push('粗**结束\n第二行\n')).toEqual(['第一段加粗结束', '第二行'])
    expect(stream.partial()).toBe('')
    expect(stream.push('末尾不带换行')).toEqual([])
    expect(stream.partial()).toBe('末尾不带换行')
    expect(stream.flush()).toEqual(['末尾不带换行'])
    expect(stream.flush()).toEqual([])
  })

  it('开启颜色时加粗、行内代码与标题带 SGR 样式', () => {
    const palette = createPalette(true)
    const lines = renderMarkdown('# 标题\n- **重点** 和 `code`\n', palette)
    expect(lines[0]).toContain('\u001b[')
    expect(lines[1]).toContain('\u001b[')
    expect(lines.join('\n')).not.toContain('**')
  })
})
