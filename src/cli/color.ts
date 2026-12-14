/**
 * 终端调色板（Chalk）。
 *
 * 只有一处职责：把"语义"（成功 / 警告 / 失败 / 路径 / diff 增删）翻成 SGR 序列。
 * 调用方不再手写 `\x1b[33m` 之类的常量 —— 那些常量既不可读，也无法统一降级。
 *
 * 两条硬约束：
 *
 * 1. **颜色只在真实终端开启**。判断依据是 `CliIo.isTty && process.stdout.isTTY`：
 *    前者是"交互模式"，后者是"真的连在终端上"。重定向到文件、管道给 `tee`、
 *    测试里的 `MemoryIo` 都只有一个为真，此时 level 取 0，输出与加颜色前逐字节相同。
 * 2. **上色必须发生在脱敏之后**。`sanitizeTerminalText()` 会剥掉一切 ANSI，
 *    先上色再脱敏等于把颜色自己剥掉。顺序固定为：清洗 → 裁剪 → 上色。
 */

import { Chalk } from 'chalk'

/** 语义化调色板。level 为 0 时每个方法都是恒等函数。 */
export interface Palette {
  readonly enabled: boolean
  /** 次要信息：耗时、计数、上下文行。 */
  dim(text: string): string
  /** 强调：工具名、计划标题。 */
  accent(text: string): string
  success(text: string): string
  warn(text: string): string
  error(text: string): string
  /** 文件路径。 */
  path(text: string): string
  diffAdd(text: string): string
  diffRemove(text: string): string
  diffHunk(text: string): string
  /** 反显（原 `\x1b[7m`），用于标题栏。 */
  badge(text: string): string
}

/**
 * 是否给终端上色。
 *
 * `NO_COLOR`（任意非空值）与 `FORCE_COLOR=0` 优先于 TTY 探测：这两个是用户
 * 与 CI 表达"我不要颜色"的标准方式，不能被自动探测覆盖。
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
    success: (text) => chalk.green(text),
    warn: (text) => chalk.yellow(text),
    error: (text) => chalk.red(text),
    path: (text) => chalk.cyanBright(text),
    diffAdd: (text) => chalk.green(text),
    diffRemove: (text) => chalk.red(text),
    diffHunk: (text) => chalk.cyan(text),
    badge: (text) => chalk.inverse(text),
  }
}

/** 测试与 headless 路径用的无色实例，避免各处重复写 `createPalette(false)`。 */
export const plainPalette: Palette = createPalette(false)
