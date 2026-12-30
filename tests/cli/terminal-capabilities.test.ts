/**
 * 终端能力探测、符号集与主题 token 表的单元测试。
 *
 * 重点锁住三件事：
 * - 颜色 / 符号 / VT 的优先级与探测规则（环境显式注入，不依赖宿主终端）；
 * - 默认主题与默认符号集的输出逐字节保持历史行为；
 * - ASCII 回退符号全部是 7-bit ASCII，且能替换终态摘要里的展示符号。
 */

import { describe, expect, it } from 'vitest'
import { Chalk } from 'chalk'
import {
  chalkLevelForColor,
  detectTerminalCapabilities,
  type CapabilityInput,
} from '../../src/cli/ui/shared/capabilities'
import { createPalette, createPaletteFor } from '../../src/cli/ui/shared/color'
import {
  ASCII_SYMBOLS,
  UNICODE_SYMBOLS,
  localizeDisplaySymbols,
  selectSymbols,
} from '../../src/cli/ui/shared/symbols'
import { THEME_NAMES, resolveTheme } from '../../src/cli/ui/shared/theme'

const tty: CapabilityInput = { env: {}, platform: 'linux', isTty: true, isOutputTty: true }
const piped: CapabilityInput = { env: {}, platform: 'linux', isTty: false, isOutputTty: false }

describe('cli/ui/capabilities: detectTerminalCapabilities', () => {
  it('交互 TTY 默认 16 色 + Unicode + 可用 VT；非 TTY 全部降级', () => {
    expect(detectTerminalCapabilities(tty)).toEqual({
      color: 'ansi16',
      unicode: true,
      altScreen: true,
      hyperlinks: false,
    })
    expect(detectTerminalCapabilities(piped)).toEqual({
      color: 'none',
      unicode: true,
      altScreen: false,
      hyperlinks: false,
    })
  })

  it('颜色优先级：TTY › NO_COLOR › FORCE_COLOR › stdout TTY › TERM=dumb › 环境线索', () => {
    expect(detectTerminalCapabilities({ ...tty, isOutputTty: false }).color).toBe('none')
    expect(detectTerminalCapabilities({ ...tty, env: { NO_COLOR: '1' } }).color).toBe('none')
    expect(
      detectTerminalCapabilities({ ...tty, env: { NO_COLOR: '1', FORCE_COLOR: '3' } }).color,
    ).toBe('none')
    expect(detectTerminalCapabilities({ ...tty, env: { FORCE_COLOR: '0' } }).color).toBe('none')
    expect(detectTerminalCapabilities({ ...tty, env: { FORCE_COLOR: '1' } }).color).toBe('ansi16')
    expect(detectTerminalCapabilities({ ...tty, env: { FORCE_COLOR: '2' } }).color).toBe('ansi256')
    expect(detectTerminalCapabilities({ ...tty, env: { FORCE_COLOR: '3' } }).color).toBe(
      'truecolor',
    )
    expect(
      detectTerminalCapabilities({ ...tty, env: { FORCE_COLOR: '1' }, isOutputTty: false }).color,
    ).toBe('ansi16')
    expect(detectTerminalCapabilities({ ...tty, env: { TERM: 'dumb' } })).toEqual({
      color: 'none',
      unicode: false,
      altScreen: false,
      hyperlinks: false,
    })
    expect(detectTerminalCapabilities({ ...tty, env: { TERM: 'xterm-256color' } }).color).toBe(
      'ansi256',
    )
    expect(detectTerminalCapabilities({ ...tty, env: { COLORTERM: 'truecolor' } }).color).toBe(
      'truecolor',
    )
    expect(detectTerminalCapabilities({ ...tty, env: { COLORTERM: '24bit' } }).color).toBe(
      'truecolor',
    )
  })

  it('旧版 Windows 控制台回退 ASCII；Windows Terminal / VS Code 等现代终端保持 Unicode', () => {
    const legacy = detectTerminalCapabilities({ ...tty, platform: 'win32' })
    expect(legacy.unicode).toBe(false)
    expect(legacy.color).toBe('ansi16')
    expect(legacy.altScreen).toBe(true)

    const windowsTerminal = detectTerminalCapabilities({
      ...tty,
      platform: 'win32',
      env: { WT_SESSION: 'abc', TERM_PROGRAM: 'Windows_Terminal' },
    })
    expect(windowsTerminal.unicode).toBe(true)
    expect(windowsTerminal.hyperlinks).toBe(true)

    const vscode = detectTerminalCapabilities({
      ...tty,
      platform: 'darwin',
      env: { TERM_PROGRAM: 'vscode' },
    })
    expect(vscode.unicode).toBe(true)
    expect(vscode.hyperlinks).toBe(true)

    const conemu = detectTerminalCapabilities({
      ...tty,
      platform: 'win32',
      env: { ConEmuANSI: 'ON' },
    })
    expect(conemu.unicode).toBe(true)
  })

  it('旧控制台判定只在真实终端生效：stdout 非 TTY（重定向 / 测试）时默认符号保持 Unicode', () => {
    expect(
      detectTerminalCapabilities({ ...tty, platform: 'win32', isOutputTty: false }).unicode,
    ).toBe(true)
  })

  it('MOD_AGENT_TERM=ascii 只关 Unicode，plain 连颜色与 VT 一起关', () => {
    expect(detectTerminalCapabilities({ ...tty, env: { MOD_AGENT_TERM: 'ascii' } })).toEqual({
      color: 'ansi16',
      unicode: false,
      altScreen: true,
      hyperlinks: false,
    })
    expect(detectTerminalCapabilities({ ...tty, env: { MOD_AGENT_TERM: 'plain' } })).toEqual({
      color: 'none',
      unicode: false,
      altScreen: false,
      hyperlinks: false,
    })
  })

  it('能力档位映射到 Chalk level', () => {
    expect(chalkLevelForColor('none')).toBe(0)
    expect(chalkLevelForColor('ansi16')).toBe(1)
    expect(chalkLevelForColor('ansi256')).toBe(2)
    expect(chalkLevelForColor('truecolor')).toBe(3)
  })
})

describe('cli/ui/symbols', () => {
  it('按能力选符号集：unicode=true 用 Unicode，false 用 ASCII', () => {
    expect(selectSymbols({ unicode: true })).toBe(UNICODE_SYMBOLS)
    expect(selectSymbols({ unicode: false })).toBe(ASCII_SYMBOLS)
  })

  it('Unicode 符号集保持历史字形不变', () => {
    expect(UNICODE_SYMBOLS.brand).toBe('✳️')
    expect(UNICODE_SYMBOLS.model).toBe('🤖')
    expect(UNICODE_SYMBOLS.folder).toBe('📁')
    expect(UNICODE_SYMBOLS.assistant).toBe('●')
    expect(UNICODE_SYMBOLS.prompt).toBe('❯')
    expect(UNICODE_SYMBOLS.spinner[0]).toBe('⠋')
    expect(UNICODE_SYMBOLS.ok).toBe('✓')
    expect(UNICODE_SYMBOLS.fail).toBe('✗')
    expect(UNICODE_SYMBOLS.warn).toBe('⚠')
    expect(UNICODE_SYMBOLS.pending).toBe('○')
    expect(UNICODE_SYMBOLS.pointer).toBe('▸')
    expect(UNICODE_SYMBOLS.cause).toBe('↳')
    expect(UNICODE_SYMBOLS.rule).toBe('─')
    expect(UNICODE_SYMBOLS.plan).toBe('▤')
    expect(UNICODE_SYMBOLS.waiting).toBe('◷')
    expect(UNICODE_SYMBOLS.interrupt).toBe('■')
    expect(UNICODE_SYMBOLS.heading).toBe('▍')
    expect(UNICODE_SYMBOLS.subheading).toBe('›')
    expect(UNICODE_SYMBOLS.quotePrefix).toBe('│ ')
    expect(UNICODE_SYMBOLS.codePrefix).toBe('  │ ')
    expect(UNICODE_SYMBOLS.fenceOpen).toBe('  ╭─')
    expect(UNICODE_SYMBOLS.fenceClose).toBe('  ╰─')
    expect(UNICODE_SYMBOLS.bullet).toBe('•')
    expect(UNICODE_SYMBOLS.boxTopLeft).toBe('╭')
    expect(UNICODE_SYMBOLS.boxTopRight).toBe('╮')
    expect(UNICODE_SYMBOLS.boxBottomLeft).toBe('╰')
    expect(UNICODE_SYMBOLS.boxBottomRight).toBe('╯')
    expect(UNICODE_SYMBOLS.boxHorizontal).toBe('─')
    expect(UNICODE_SYMBOLS.boxVertical).toBe('│')
    expect(UNICODE_SYMBOLS.stats).toBe('📊')
    expect(UNICODE_SYMBOLS.files).toBe('📝')
    expect(UNICODE_SYMBOLS.cost).toBe('💰')
    expect(UNICODE_SYMBOLS.pinned).toBe('📌')
    expect(UNICODE_SYMBOLS.profiles).toBe('📦')
    expect(UNICODE_SYMBOLS.style).toBe('🎨')
    expect(UNICODE_SYMBOLS.queued).toBe('⏳')
    expect(UNICODE_SYMBOLS.active).toBe('●')
  })

  it('ASCII 符号集的每个字段都只含 7-bit ASCII 字符', () => {
    for (const [key, value] of Object.entries(ASCII_SYMBOLS)) {
      const values = Array.isArray(value) ? value : [value]
      for (const text of values as string[]) {
        expect(text.length, key).toBeGreaterThan(0)
        expect(/^[\x20-\x7e]*$/.test(text), `${key}=${JSON.stringify(text)}`).toBe(true)
      }
    }
  })

  it('localizeDisplaySymbols：Unicode 原样返回，ASCII 替换终态摘要里的展示符号', () => {
    expect(localizeDisplaySymbols('✓ 完成 · ⚠ 注意', UNICODE_SYMBOLS)).toBe('✓ 完成 · ⚠ 注意')
    expect(localizeDisplaySymbols('✓ 完成', ASCII_SYMBOLS)).toBe('+ 完成')
    expect(localizeDisplaySymbols('✗ 失败 · ⚠ 提示', ASCII_SYMBOLS)).toBe('x 失败 · ! 提示')
    expect(localizeDisplaySymbols('⏸ 等待审批 · ■ 取消', ASCII_SYMBOLS)).toBe(
      '|| 等待审批 · ! 取消',
    )
    expect(localizeDisplaySymbols('▤ 计划 · ✦ 新会话 → 继续', ASCII_SYMBOLS)).toBe(
      '# 计划 · * 新会话 -> 继续',
    )
  })
})

describe('cli/ui/theme: 主题 token 与调色板', () => {
  it('默认主题与直接使用 Chalk level 1 的输出逐字节一致', () => {
    const palette = createPalette(true)
    const chalk = new Chalk({ level: 1 })
    expect(palette.enabled).toBe(true)
    expect(palette.dim('x')).toBe(chalk.dim('x'))
    expect(palette.accent('x')).toBe(chalk.cyan('x'))
    expect(palette.bold('x')).toBe(chalk.bold('x'))
    expect(palette.italic('x')).toBe(chalk.italic('x'))
    expect(palette.code('x')).toBe(chalk.cyan('x'))
    expect(palette.success('x')).toBe(chalk.green('x'))
    expect(palette.warn('x')).toBe(chalk.yellow('x'))
    expect(palette.error('x')).toBe(chalk.red('x'))
    expect(palette.path('x')).toBe(chalk.cyanBright('x'))
    expect(palette.diffAdd('x')).toBe(chalk.green('x'))
    expect(palette.diffRemove('x')).toBe(chalk.red('x'))
    expect(palette.diffHunk('x')).toBe(chalk.cyan('x'))
    expect(palette.badge('x')).toBe(chalk.inverse('x'))
    expect(palette.brand('x')).toBe(chalk.bold.hex('#E07A5F')('x'))
    expect(palette.logo('x')).toBe(chalk.bold.hex('#7AA2F7')('x'))
    expect(palette.userBand('x')).toBe(chalk.bgHex('#2F3542').white('x'))
  })

  it('禁用、mono 主题与未知主题回落的行为', () => {
    const disabled = createPalette(false)
    expect(disabled.enabled).toBe(false)
    expect(disabled.success('x')).toBe('x')
    expect(disabled.brand('x')).toBe('x')

    const mono = createPalette(true, { theme: 'mono' })
    expect(mono.enabled).toBe(true)
    for (const method of [
      'dim',
      'accent',
      'bold',
      'italic',
      'code',
      'success',
      'warn',
      'error',
      'path',
      'diffAdd',
      'diffRemove',
      'diffHunk',
      'badge',
      'brand',
      'logo',
      'userBand',
    ] as const) {
      expect(mono[method]('x')).toBe('x')
    }

    expect(createPalette(true, { theme: 'no-such-theme' }).success('x')).toBe(
      createPalette(true).success('x'),
    )
    expect(resolveTheme('no-such-theme').id).toBe('default')
    expect(THEME_NAMES).toEqual(['default', 'high-contrast', 'mono'])
  })

  it('high-contrast 主题加粗强调项；真彩色档位让品牌色输出真实 RGB', () => {
    const contrast = createPalette(true, { theme: 'high-contrast' })
    expect(contrast.success('x')).toBe('\x1b[1m\x1b[32mx\x1b[39m\x1b[22m')
    expect(contrast.dim('x')).toBe('x')

    const truecolor = createPalette(true, { level: 3 })
    expect(truecolor.brand('x')).toContain('38;2;224;122;95')

    const level2 = createPalette(true, { level: 2 })
    expect(level2.accent('x')).toBe('\x1b[36mx\x1b[39m')
  })

  it('createPaletteFor 按能力选择颜色档位', () => {
    const none = createPaletteFor({
      color: 'none',
      unicode: false,
      altScreen: false,
      hyperlinks: false,
    })
    expect(none.enabled).toBe(false)
    expect(none.success('x')).toBe('x')

    const truecolor = createPaletteFor({
      color: 'truecolor',
      unicode: true,
      altScreen: true,
      hyperlinks: false,
    })
    expect(truecolor.enabled).toBe(true)
    expect(truecolor.brand('x')).toContain('38;2;224;122;95')
  })
})
