/**
 * 终端调色板（Chalk）。
 *
 * 把语义（成功 / 警告 / 失败 / 路径 / diff 增删）翻成 SGR 序列，
 * 调用方不手写 ANSI 常量，也便于统一降级。具体样式来自 `theme.ts` 的语义 token 表。
 *
 * 约束：
 *
 * 1. 颜色只在真实终端开启，条件是 `CliIo.isTty && process.stdout.isTTY`。
 *    前者表示交互模式，后者表示确实连着终端；重定向、管道、测试里的 `MemoryIo`
 *    只满足其一，此时 level 为 0，输出与不上色时逐字节相同。
 * 2. 上色在脱敏之后。`sanitizeTerminalText()` 会剥掉所有 ANSI，
 *    顺序固定为：清洗、裁剪、上色。
 */

import { Chalk } from 'chalk'
import {
  chalkLevelForColor,
  detectProcessCapabilities,
  type TerminalCapabilities,
} from './capabilities'
import { resolveTheme, type ThemeToken } from './theme'

/** 语义化调色板。level 为 0 时每个方法都是恒等函数。 */
export interface Palette {
  readonly enabled: boolean
  /** 次要信息：耗时、计数、上下文行。 */
  dim(text: string): string
  /** 强调：工具名、计划标题。 */
  accent(text: string): string
  /** 行内强调 / 标题 / 斜体 / 行内代码。 */
  bold(text: string): string
  italic(text: string): string
  code(text: string): string
  success(text: string): string
  warn(text: string): string
  error(text: string): string
  /** 文件路径。 */
  path(text: string): string
  diffAdd(text: string): string
  diffRemove(text: string): string
  diffHunk(text: string): string
  /** 反显，用于标题栏。 */
  badge(text: string): string
  /** 品牌标识：加粗暖色，用于启动横幅。 */
  brand(text: string): string
  /** 顶部大 logo。 */
  logo(text: string): string
  /** 用户输入整行背景带。 */
  userBand(text: string): string
}

export interface PaletteOptions {
  /** 主题名（`theme.ts` 的 `THEMES`）；缺省 `default`。 */
  theme?: string
  /** Chalk 颜色档位：0 无色，1 16 色，2 256 色，3 真彩；缺省按 `enabled` 取 1。 */
  level?: 0 | 1 | 2 | 3
}

/**
 * 是否给终端上色。
 *
 * `NO_COLOR`（任意非空值）与 `FORCE_COLOR=0` 优先于 TTY 探测。
 */
export function detectColorSupport(io: { readonly isTty: boolean }): boolean {
  return detectProcessCapabilities({ isTty: io.isTty }).color !== 'none'
}

/** 当前进程的终端能力（颜色档位 + 符号集 + VT 控制序列）。 */
export function detectUiCapabilities(io: { readonly isTty: boolean }): TerminalCapabilities {
  return detectProcessCapabilities({ isTty: io.isTty })
}

export function createPalette(enabled: boolean, options: PaletteOptions = {}): Palette {
  const requested = options.level ?? 1
  const level: 0 | 1 | 2 | 3 = enabled ? (requested === 0 ? 1 : requested) : 0
  const chalk = new Chalk({ level })
  const tokens = resolveTheme(options.theme).tokens
  const style = (token: ThemeToken): ((text: string) => string) => tokens[token](chalk)
  return {
    enabled,
    dim: style('dim'),
    accent: style('accent'),
    bold: style('bold'),
    italic: style('italic'),
    code: style('code'),
    success: style('success'),
    warn: style('warn'),
    error: style('error'),
    path: style('path'),
    diffAdd: style('diffAdd'),
    diffRemove: style('diffRemove'),
    diffHunk: style('diffHunk'),
    badge: style('badge'),
    brand: style('brand'),
    logo: style('logo'),
    userBand: style('userBand'),
  }
}

/** 按终端能力建调色板：颜色档位跟随能力，主题缺省为 `default`。 */
export function createPaletteFor(capabilities: TerminalCapabilities, theme?: string): Palette {
  return createPalette(capabilities.color !== 'none', {
    ...(theme !== undefined ? { theme } : {}),
    level: chalkLevelForColor(capabilities.color),
  })
}
