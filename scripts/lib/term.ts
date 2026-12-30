/**
 * 脚本共用的终端样式。
 *
 * 只在真实终端且未设置 NO_COLOR 时上色；CI 日志与重定向输出保持纯文本。
 * 图标固定用少量语义符号（✓ / ✗ / ▲ / ▸），不堆 emoji。
 */

import { Chalk } from 'chalk'

const forced = process.env.FORCE_COLOR
const disabled = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ''
const enabled =
  forced !== undefined
    ? forced !== '0' && forced !== 'false'
    : !disabled && process.stdout.isTTY === true

const chalk = new Chalk({ level: enabled ? 1 : 0 })

export const paint = {
  bold: (text: string): string => chalk.bold(text),
  dim: (text: string): string => chalk.dim(text),
  green: (text: string): string => chalk.green(text),
  red: (text: string): string => chalk.red(text),
  yellow: (text: string): string => chalk.yellow(text),
  cyan: (text: string): string => chalk.cyan(text),
  path: (text: string): string => chalk.cyanBright(text),
  brand: (text: string): string => chalk.bold.hex('#E07A5F')(text),
}

export const mark = {
  ok: paint.green('✓'),
  fail: paint.red('✗'),
  warn: paint.yellow('▲'),
  step: paint.cyan('▸'),
}

export function ok(message: string): string {
  return `${mark.ok} ${message}`
}

export function fail(message: string): string {
  return `${mark.fail} ${message}`
}

export function warn(message: string): string {
  return `${mark.warn} ${message}`
}

export function step(message: string): string {
  return `${mark.step} ${message}`
}

export function heading(name: string, detail = ''): string {
  return `${paint.brand(`✦ ${name}`)}${detail ? ` ${paint.dim(`· ${detail}`)}` : ''}`
}

export function rule(width = 40): string {
  return paint.dim('─'.repeat(width))
}
