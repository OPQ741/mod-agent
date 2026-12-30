/**
 * 终端主题（语义 token → Chalk 样式）。
 *
 * `Palette` 的方法名就是 token 名：颜色、样式只在这里定义，不在视图各处写死。
 * `default` 的每一步 Chalk 调用都与历史 `color.ts` 完全一致，保证默认输出逐字节不变；
 * 其余主题只换样式，不改语义。
 */

import type { ChalkInstance } from 'chalk'
import { UI_THEMES, type UiTheme } from '../../../shared/contracts'

/** 可选主题名；与 `UI_THEMES` 同步。 */
export type ThemeName = UiTheme

/** 语义 token；与 `Palette` 的方法一一对应（`enabled` 除外）。 */
export type ThemeToken =
  | 'dim'
  | 'accent'
  | 'bold'
  | 'italic'
  | 'code'
  | 'success'
  | 'warn'
  | 'error'
  | 'path'
  | 'diffAdd'
  | 'diffRemove'
  | 'diffHunk'
  | 'badge'
  | 'brand'
  | 'logo'
  | 'userBand'

export type ThemeStyler = (chalk: ChalkInstance) => (text: string) => string

export interface ThemeDefinition {
  readonly id: ThemeName
  readonly tokens: Readonly<Record<ThemeToken, ThemeStyler>>
}

const identity: ThemeStyler = () => (text) => text

export const DEFAULT_THEME: ThemeDefinition = {
  id: 'default',
  tokens: {
    dim: (chalk) => (text) => chalk.dim(text),
    accent: (chalk) => (text) => chalk.cyan(text),
    bold: (chalk) => (text) => chalk.bold(text),
    italic: (chalk) => (text) => chalk.italic(text),
    code: (chalk) => (text) => chalk.cyan(text),
    success: (chalk) => (text) => chalk.green(text),
    warn: (chalk) => (text) => chalk.yellow(text),
    error: (chalk) => (text) => chalk.red(text),
    path: (chalk) => (text) => chalk.cyanBright(text),
    diffAdd: (chalk) => (text) => chalk.green(text),
    diffRemove: (chalk) => (text) => chalk.red(text),
    diffHunk: (chalk) => (text) => chalk.cyan(text),
    badge: (chalk) => (text) => chalk.inverse(text),
    brand: (chalk) => (text) => chalk.bold.hex('#E07A5F')(text),
    logo: (chalk) => (text) => chalk.bold.hex('#7AA2F7')(text),
    userBand: (chalk) => (text) => chalk.bgHex('#2F3542').white(text),
  },
}

/** 弱对比度 / 浅色终端可读性优先：次要文字不压暗，强调项加粗。 */
export const HIGH_CONTRAST_THEME: ThemeDefinition = {
  id: 'high-contrast',
  tokens: {
    dim: identity,
    accent: (chalk) => (text) => chalk.bold.cyan(text),
    bold: (chalk) => (text) => chalk.bold(text),
    italic: (chalk) => (text) => chalk.italic(text),
    code: (chalk) => (text) => chalk.cyan(text),
    success: (chalk) => (text) => chalk.bold.green(text),
    warn: (chalk) => (text) => chalk.bold.yellow(text),
    error: (chalk) => (text) => chalk.bold.red(text),
    path: (chalk) => (text) => chalk.bold.cyanBright(text),
    diffAdd: (chalk) => (text) => chalk.green(text),
    diffRemove: (chalk) => (text) => chalk.red(text),
    diffHunk: (chalk) => (text) => chalk.bold.cyan(text),
    badge: (chalk) => (text) => chalk.inverse(text),
    brand: (chalk) => (text) => chalk.bold.hex('#E07A5F')(text),
    logo: (chalk) => (text) => chalk.bold.blueBright(text),
    userBand: (chalk) => (text) => chalk.inverse(text),
  },
}

/** 无色：所有 token 恒等（只靠文案与符号表达语义）。 */
export const MONO_THEME: ThemeDefinition = {
  id: 'mono',
  tokens: {
    dim: identity,
    accent: identity,
    bold: identity,
    italic: identity,
    code: identity,
    success: identity,
    warn: identity,
    error: identity,
    path: identity,
    diffAdd: identity,
    diffRemove: identity,
    diffHunk: identity,
    badge: identity,
    brand: identity,
    logo: identity,
    userBand: identity,
  },
}

export const THEME_NAMES: readonly ThemeName[] = UI_THEMES

export const THEMES: Readonly<Record<ThemeName, ThemeDefinition>> = {
  default: DEFAULT_THEME,
  'high-contrast': HIGH_CONTRAST_THEME,
  mono: MONO_THEME,
}

/** 主题名收窄：`/theme` 参数与配置读入共用，替代 `as ThemeName`。 */
export function isThemeName(value: string): value is ThemeName {
  return UI_THEMES.some((name) => name === value)
}

/** 按名字取主题；未知名字回落默认主题（不抛错，不让配色问题挡住启动）。 */
export function resolveTheme(name?: string): ThemeDefinition {
  if (name === 'high-contrast') return HIGH_CONTRAST_THEME
  if (name === 'mono') return MONO_THEME
  return DEFAULT_THEME
}
