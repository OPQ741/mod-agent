/**
 * 终端能力探测（纯函数，环境全部显式传入，便于单测）。
 *
 * 只回答四件事：能上几档颜色、能不能安全输出 Unicode 符号、能不能用备用屏幕 /
 * 光标移动这类 VT 控制序列、能不能用 OSC 8 超链接。显示层据此选主题色深与符号表，
 * 不在各处再读 `process.env`。
 *
 * 兜底优先级与既有 `detectColorSupport()` 保持一致：
 * `isTty`（交互）› `NO_COLOR` › `FORCE_COLOR` › `isOutputTty` › `TERM=dumb` › 环境线索。
 */

export type TerminalColorLevel = 'none' | 'ansi16' | 'ansi256' | 'truecolor'

export interface TerminalCapabilities {
  color: TerminalColorLevel
  /** 能否输出 Unicode 符号（勾叉、框线、盲文转圈、emoji）；false 时改用 ASCII 符号表。 */
  unicode: boolean
  /** 能否使用备用屏幕、光标上移、逐行擦除等 VT 控制序列。 */
  altScreen: boolean
  /** 是否支持 OSC 8 超链接。 */
  hyperlinks: boolean
}

export interface CapabilityInput {
  env: Record<string, string | undefined>
  platform: string
  /** 交互输入是 TTY（stdin）。 */
  isTty: boolean
  /** 输出流是 TTY（stdout）。 */
  isOutputTty: boolean
}

function read(env: CapabilityInput['env'], name: string): string {
  return (env[name] ?? '').trim()
}

function resolveColor(input: CapabilityInput, dumb: boolean): TerminalColorLevel {
  const { env, isTty, isOutputTty } = input
  if (!isTty) return 'none'
  if (read(env, 'NO_COLOR').length > 0) return 'none'
  const forced = env['FORCE_COLOR']
  if (forced !== undefined) {
    const value = forced.trim().toLowerCase()
    if (value === '0' || value === 'false') return 'none'
    if (value === '2') return 'ansi256'
    if (value === '3') return 'truecolor'
    return 'ansi16'
  }
  if (!isOutputTty) return 'none'
  if (dumb) return 'none'
  const colorterm = read(env, 'COLORTERM').toLowerCase()
  if (colorterm === 'truecolor' || colorterm === '24bit') return 'truecolor'
  if (read(env, 'TERM').toLowerCase().includes('256color')) return 'ansi256'
  return 'ansi16'
}

/** 旧版 Windows 控制台：cmd.exe / 老 PowerShell 的 conhost，未带任何现代终端标记。 */
function isLegacyWindowsConsole(input: CapabilityInput): boolean {
  if (input.platform !== 'win32') return false
  const { env } = input
  return (
    read(env, 'WT_SESSION').length === 0 &&
    read(env, 'TERM_PROGRAM').length === 0 &&
    read(env, 'TERM').length === 0 &&
    read(env, 'COLORTERM').length === 0 &&
    read(env, 'ANSICON').length === 0 &&
    read(env, 'ConEmuANSI').toUpperCase() !== 'ON'
  )
}

function supportsHyperlinks(env: CapabilityInput['env']): boolean {
  const program = read(env, 'TERM_PROGRAM').toLowerCase()
  if (['vscode', 'iterm.app', 'wezterm', 'ghostty'].includes(program)) return true
  return read(env, 'WT_SESSION').length > 0
}

export function detectTerminalCapabilities(input: CapabilityInput): TerminalCapabilities {
  const { env, isTty, isOutputTty } = input
  const mode = read(env, 'MOD_AGENT_TERM').toLowerCase()
  const forcedPlain = mode === 'plain'
  const forcedAscii = mode === 'ascii'
  const dumb = forcedPlain || read(env, 'TERM').toLowerCase() === 'dumb'
  const interactive = isTty && isOutputTty

  const color = resolveColor(input, dumb)
  // 旧控制台只在真实终端上才降级成 ASCII：测试 / 管道里 stdout 不是 TTY，
  // 不应因宿主系统而改变默认符号，否则输出不可复现。
  const legacyConsole = interactive && isLegacyWindowsConsole(input)
  const unicode = !forcedPlain && !forcedAscii && !dumb && !legacyConsole
  const altScreen = interactive && !dumb
  const hyperlinks = altScreen && unicode && color !== 'none' && supportsHyperlinks(env)

  return { color, unicode, altScreen, hyperlinks }
}

/** 对当前进程做一次能力探测（环境取 `process.env` / `process.platform`）。 */
export function detectProcessCapabilities(input: {
  isTty: boolean
  isOutputTty?: boolean
}): TerminalCapabilities {
  return detectTerminalCapabilities({
    env: process.env,
    platform: process.platform,
    isTty: input.isTty,
    isOutputTty: input.isOutputTty ?? process.stdout.isTTY === true,
  })
}

/** 能力档位 → Chalk 颜色 level（0 不著色，1 16 色，2 256 色，3 真彩）。 */
export function chalkLevelForColor(level: TerminalColorLevel): 0 | 1 | 2 | 3 {
  switch (level) {
    case 'none':
      return 0
    case 'ansi16':
      return 1
    case 'ansi256':
      return 2
    case 'truecolor':
      return 3
  }
}
