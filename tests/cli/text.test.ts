/**
 * 终端文本度量 / 裁剪工具的单测（`src/cli/ui/shared/text.ts`）。
 *
 * 覆盖 ANSI 清洗、CJK / emoji 显示宽度、按列宽截断补齐、带样式折行与路径缩写。
 */

import { describe, expect, it } from 'vitest'

import {
  displayWidth,
  fit,
  fitAnsi,
  formatWorkspacePath,
  stripAnsi,
  truncatePathTail,
  truncateToWidth,
  wrapAnsi,
  wrapPlain,
} from '../../src/cli/ui/shared/text'

describe('cli/ui/shared/text: truncatePathTail', () => {
  it('空间足够时原样返回，空间不足时保留尾部路径并补省略号', () => {
    expect(truncatePathTail('C:\\repo\\workspace', 30)).toBe('C:\\repo\\workspace')
    expect(truncatePathTail('C:\\repo\\workspace', 10)).toBe('…workspace')
    expect(displayWidth(truncatePathTail('C:\\仓库\\长路径\\workspace', 12))).toBeLessThanOrEqual(
      12,
    )
    expect(truncatePathTail('abc', 1)).toBe('…')
  })
})

describe('cli/ui/text: stripAnsi', () => {
  it('剥离 OSC / DCS / CSI / 两字节 ESC 与控制字符，并把 tab 变成空格', () => {
    expect(stripAnsi('\x1b]0;title\x07text')).toBe('text')
    expect(stripAnsi('\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\')).toBe('link')
    expect(stripAnsi('\u009d0;c1-title\u009ctext')).toBe('text')
    expect(stripAnsi('\x1bP1$r\x1b\\ok')).toBe('ok')
    expect(stripAnsi('\u0090payload\u009cok')).toBe('ok')
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red')
    expect(stripAnsi('\u009b32mgreen\u009b0m')).toBe('green')
    expect(stripAnsi('\x1bMsave\x1bNrestore')).toBe('saverestore')
    expect(stripAnsi('a\tb\u0000c\u007fd')).toBe('a bcd')
  })
})

describe('cli/ui/text: displayWidth', () => {
  it('CJK、全角、Hangul 与 emoji 占两列，ASCII 与控制字符占一列 / 零列', () => {
    expect(displayWidth('abc')).toBe(3)
    expect(displayWidth('中文')).toBe(4)
    expect(displayWidth('\u1100')).toBe(2) // Hangul Jamo 起始
    expect(displayWidth('\u115f')).toBe(2)
    expect(displayWidth('\u1160')).toBe(1) // 超出 0x1100–0x115f
    expect(displayWidth('\u2329')).toBe(2)
    expect(displayWidth('\u232a')).toBe(2)
    expect(displayWidth('\u2e80')).toBe(2)
    expect(displayWidth('가')).toBe(2) // 0xac00
    expect(displayWidth('\uf900')).toBe(2)
    expect(displayWidth('\ufe10')).toBe(2)
    expect(displayWidth('\ufe30')).toBe(2)
    expect(displayWidth('！')).toBe(2) // 0xff00
    expect(displayWidth('￠')).toBe(2) // 0xffe0
    expect(displayWidth('🌀')).toBe(2) // 0x1f300
    expect(displayWidth('🤠')).toBe(2) // 0x1f900
    expect(displayWidth('\u{1fa00}')).toBe(1) // 超出最后一个宽字符区间
    expect(displayWidth('\x1b[31m红\x1b[0m')).toBe(2)
  })
})

describe('cli/ui/text: fit / truncateToWidth', () => {
  it('fit 不足列宽时右侧补空格，超出时按列宽截断并补省略号', () => {
    expect(fit('ab', 5)).toBe('ab   ')
    expect(fit('abcdefghij', 6)).toBe('abcde…')
    expect(fit('中文中文', 5)).toBe('中文…')
    expect(fit('\x1b[31mred\x1b[0m', 3)).toBe('red')
    expect(displayWidth(fit('中文中文中文', 7))).toBe(7)
  })

  it('truncateToWidth 对非正宽度返回空串，超宽才截断并剥掉 ANSI', () => {
    expect(truncateToWidth('abc', 0)).toBe('')
    expect(truncateToWidth('abc', -3)).toBe('')
    expect(truncateToWidth('\x1b[32mabc\x1b[0m', 3)).toBe('abc')
    expect(truncateToWidth('abcdefghij', 6)).toBe('abcde…')
    expect(truncateToWidth('中文中文', 5)).toBe('中文…')
  })
})

describe('cli/ui/text: wrapAnsi / fitAnsi', () => {
  it('纯文本按列宽折行，空输入折成一行空串', () => {
    expect(wrapAnsi('abcdefgh', 3)).toEqual(['abc', 'def', 'gh'])
    expect(wrapAnsi('中文中文', 4)).toEqual(['中文', '中文'])
    expect(wrapAnsi('', 10)).toEqual([''])
  })

  it('SGR 样式跨行保留：每行末尾补 reset，下一行重新带上当前样式', () => {
    const lines = wrapAnsi('\x1b[31mabcdef\x1b[0m', 3)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe('\x1b[31mabc\x1b[0m')
    expect(lines[1]).toBe('\x1b[31mdef\x1b[0m')
  })

  it('关闭码（39/49/22-29）弹出一层样式，reset（0 或空参数）清空全部样式', () => {
    const colored = wrapAnsi('\x1b[1m\x1b[31mab\x1b[39mcd\x1b[0m', 10)
    expect(colored).toEqual(['\x1b[1m\x1b[31mab\x1b[39mcd\x1b[0m'])

    const popped = wrapAnsi('\x1b[31mabcd\x1b[39mef', 4)
    expect(popped[0]).toBe('\x1b[31mabcd\x1b[39m')
    expect(popped[1]).toBe('ef')

    const dimPopped = wrapAnsi('\x1b[1m\x1b[22mabc', 10)
    expect(dimPopped).toEqual(['\x1b[1m\x1b[22mabc'])

    const emptyParams = wrapAnsi('\x1b[31mabc\x1b[m', 10)
    expect(emptyParams).toEqual(['\x1b[31mabc\x1b[m'])

    const numericReset = wrapAnsi('\x1b[31mabc\x1b[0;1m', 10)
    expect(numericReset).toEqual(['\x1b[31mabc\x1b[0;1m'])
  })

  it('非 SGR 的 CSI 不做样式追踪，原样按字符计入行宽', () => {
    const lines = wrapAnsi('\x1b[2Jab', 10)
    expect(lines).toEqual(['\x1b[2Jab'])
  })

  it('嵌套样式折行只关闭对应样式组：39 不误伤加粗，22 不误伤前景色', () => {
    const closedFg = wrapAnsi('\x1b[31m\x1b[1mabcd\x1b[39mef', 4)
    expect(closedFg).toEqual(['\x1b[31m\x1b[1mabcd\x1b[39m\x1b[0m', '\x1b[1mef\x1b[0m'])
    const closedBold = wrapAnsi('\x1b[31m\x1b[1mabcdef\x1b[22mgh', 3)
    expect(closedBold).toEqual([
      '\x1b[31m\x1b[1mabc\x1b[0m',
      '\x1b[31m\x1b[1mdef\x1b[22m\x1b[0m',
      '\x1b[31mgh\x1b[0m',
    ])
  })

  it('fitAnsi 取折行首行并补齐到固定列宽；已满或超宽时原样返回', () => {
    expect(fitAnsi('ab', 5)).toBe('ab   ')
    expect(fitAnsi('abcdefgh', 3)).toBe('abc')
    expect(fitAnsi('中文', 5)).toBe('中文 ')
  })
})

describe('cli/ui/text: wrapPlain', () => {
  it('剥离 ANSI 后按列宽折行，空输入返回一个空行', () => {
    expect(wrapPlain('\x1b[31mabcdef\x1b[0m', 3)).toEqual(['abc', 'def'])
    expect(wrapPlain('中文中', 4)).toEqual(['中文', '中'])
    expect(wrapPlain('', 5)).toEqual([''])
    expect(wrapPlain('abc', 0)).toEqual(['a', 'b', 'c'])
  })
})

describe('cli/ui/text: formatWorkspacePath', () => {
  it('位于用户目录下时缩写为 ~，完全相同则只返回 ~', () => {
    expect(formatWorkspacePath('/home/me/proj', '/home/me')).toBe('~/proj')
    expect(formatWorkspacePath('/home/me/proj/', '/home/me/')).toBe('~/proj')
    expect(formatWorkspacePath('/home/me', '/home/me')).toBe('~')
    expect(formatWorkspacePath('C:\\Users\\Me\\proj', 'c:\\users\\me')).toBe('~/proj')
  })

  it('不在用户目录下或只是同前缀目录时原样返回', () => {
    expect(formatWorkspacePath('/opt/work', '/home/me')).toBe('/opt/work')
    expect(formatWorkspacePath('/home/me2/proj', '/home/me')).toBe('/home/me2/proj')
    expect(formatWorkspacePath('/anywhere', '')).toBe('/anywhere')
    expect(formatWorkspacePath('/anywhere', '/')).toBe('/anywhere')
  })

  it('homeDir 未提供时使用环境变量，环境变量也没有时原样返回', () => {
    const savedHome = process.env.HOME
    const savedProfile = process.env.USERPROFILE
    try {
      process.env.HOME = '/home/env'
      delete process.env.USERPROFILE
      expect(formatWorkspacePath('/home/env/proj', undefined)).toBe('~/proj')
      delete process.env.HOME
      expect(formatWorkspacePath('/home/env/proj', undefined)).toBe('/home/env/proj')
    } finally {
      if (savedHome === undefined) delete process.env.HOME
      else process.env.HOME = savedHome
      if (savedProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = savedProfile
    }
  })
})
