/**
 * 终端调色板（Chalk）。
 *
 * 把语义（成功 / 警告 / 失败 / 路径 / diff 增删）翻成 SGR 序列，
 * 调用方不手写 ANSI 常量，也便于统一降级。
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
}

/**
 * 是否给终端上色。
 *
 * `NO_COLOR`（任意非空值）与 `FORCE_COLOR=0` 优先于 TTY 探测。
 */
export function detectColorSupport(io: { readonly isTty: boolean }): boolean {
  if (!io.isTty) return false
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false
  const forced = process.env.FORCE_COLOR
  if (forced !== undefined) return forced !== '0' && forced !== 'false'
  return process.stdout.isTTY === true
}

export function createPalette(enabled: boolean): Palette {
  const chalk = new Chalk({ level: enabled ? 1 : 0 })
  return {
    enabled,
    dim: (text) => chalk.dim(text),
    accent: (text) => chalk.cyan(text),
    bold: (text) => chalk.bold(text),
    italic: (text) => chalk.italic(text),
    code: (text) => chalk.cyan(text),
    success: (text) => chalk.green(text),
    warn: (text) => chalk.yellow(text),
    error: (text) => chalk.red(text),
    path: (text) => chalk.cyanBright(text),
    diffAdd: (text) => chalk.green(text),
    diffRemove: (text) => chalk.red(text),
    diffHunk: (text) => chalk.cyan(text),
    badge: (text) => chalk.inverse(text),
    brand: (text) => chalk.bold.hex('#E07A5F')(text),
  }
}
