import { describe, expect, it } from 'vitest'
import { createPalette } from '../../src/cli/ui/shared/color'
import { createMarkdownStream, renderMarkdown } from '../../src/cli/ui/tui/markdown'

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

  it('块级语法：引用、分割线、表格分隔行、三级标题与不同列表标记', () => {
    const palette = createPalette(false)
    const lines = renderMarkdown(
      [
        '### 三级标题 ###',
        '',
        '> 一段引用',
        '',
        '---',
        '',
        '  * 星号列表',
        '+ 加号列表',
        '2) 括号编号',
        '',
        '| --- | --- |',
      ].join('\n'),
      palette,
    )
    expect(lines).toContain('› 三级标题')
    expect(lines).toContain('│ 一段引用')
    expect(lines).toContain('─'.repeat(36))
    expect(lines).toContain('  • 星号列表')
    expect(lines).toContain('• 加号列表')
    expect(lines).toContain('2) 括号编号')
    expect(lines).toContain('| --- | --- |')
  })

  it('行内语法：斜体、下划线加粗、删除线与多段行内代码保留原文本', () => {
    const palette = createPalette(false)
    const lines = renderMarkdown(
      [
        '前缀 *斜体* 结束',
        '__下划线加粗__ 与 ~~删除~~',
        '`first` 和 `second` 与 `third`',
        '单独 * 星号原样保留',
        '未闭合 `code',
      ].join('\n'),
      palette,
    )
    expect(lines[0]).toBe('前缀 斜体 结束')
    expect(lines[1]).toBe('下划线加粗 与 删除')
    expect(lines[2]).toBe('first 和 second 与 third')
    expect(lines[3]).toBe('单独 * 星号原样保留')
    expect(lines[4]).toBe('未闭合 `code')
  })

  it('代码围栏支持 ~~~ 与无语言标签，块内空行仍按代码行渲染', () => {
    const palette = createPalette(false)
    const lines = renderMarkdown(
      ['~~~', 'line1', '', 'line2', '~~~', '', '尾部'].join('\n'),
      palette,
    )
    expect(lines).toContain('  ╭─ 代码')
    expect(lines).toContain('  │ line1')
    expect(lines).toContain('  │ ')
    expect(lines).toContain('  │ line2')
    expect(lines).toContain('  ╰─')
    expect(lines[lines.length - 1]).toBe('尾部')
  })

  it('流式：空 chunk 不产出、CRLF 归一、代码块内的 partial 带代码样式，flush 收尾未闭合围栏', () => {
    const palette = createPalette(false)
    const stream = createMarkdownStream(palette)
    expect(stream.push('')).toEqual([])
    expect(stream.partial()).toBe('')
    expect(stream.push('```ts\r\ncon')).toEqual(['  ╭─ ts'])
    expect(stream.partial()).toBe('  │ con')
    expect(stream.push('st')).toEqual([])
    expect(stream.partial()).toBe('  │ const')
    // 未闭合的代码块在 flush 时按代码行吐出，不吞内容
    expect(stream.flush()).toEqual(['  │ const'])
    expect(stream.flush()).toEqual([])
  })

  it('原始输入自带的 ANSI 控制序列会先剥掉，再套 Markdown 样式', () => {
    const palette = createPalette(false)
    const lines = renderMarkdown('\x1b[31m# 标题\x1b[0m\n**\x1b[32m重点\x1b[0m**\n', palette)
    expect(lines[0]).toBe('▍ 标题')
    expect(lines[1]).toBe('重点')
  })
})
