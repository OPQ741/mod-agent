/**
 * 启动大 logo（ASCII art）。
 *
 * Unicode 终端用块字符拼的 6 行「MOD AGENT」（宽 74 列，80 列终端可完整显示）；
 * ASCII 回退用 4 行纯 ASCII 版本（宽 45）。视图层按可用列宽自行决定是否展示大 logo，
 * 太窄时退回单行标题，不做截断。
 */

export const UNICODE_LOGO: readonly string[] = [
  '███╗   ███╗ ██████╗ ██████╗    █████╗  ██████╗ ███████╗███╗   ██╗████████╗',
  '████╗ ████║██╔═══██╗██╔══██╗  ██╔══██╗██╔════╝ ██╔════╝████╗  ██║╚══██╔══╝',
  '██╔████╔██║██║   ██║██║  ██║  ███████║██║  ███╗█████╗  ██╔██╗ ██║   ██║   ',
  '██║╚██╔╝██║██║   ██║██║  ██║  ██╔══██║██║   ██║██╔══╝  ██║╚██╗██║   ██║   ',
  '██║ ╚═╝ ██║╚██████╔╝██████╔╝  ██║  ██║╚██████╔╝███████╗██║ ╚████║   ██║   ',
  '╚═╝     ╚═╝ ╚═════╝ ╚═════╝   ╚═╝  ╚═╝ ╚═════╝ ╚══════╝╚═╝  ╚═══╝   ╚═╝   ',
]

const ASCII_LOGO_RAW: readonly string[] = [
  ' __  __  ___  ___    _    ___ ___ _  _ _____',
  '|  \\/  |/ _ \\|   \\  /_\\  / __| __| \\| |_   _|',
  '| |\\/| | (_) | |) |/ _ \\| (_ | _|| .` | | |  ',
  '|_|  |_|\\___/|___/ \\_/ \\_\\___|___|_|\\_| |_|  ',
]

const ASCII_LOGO_WIDTH = ASCII_LOGO_RAW.reduce((max, line) => Math.max(max, line.length), 0)

/** 各行等宽补齐，便于 `fit()` 整行着色。 */
export const ASCII_LOGO: readonly string[] = ASCII_LOGO_RAW.map((line) =>
  line.padEnd(ASCII_LOGO_WIDTH),
)

/** 按终端是否支持 Unicode 选一套 logo。 */
export function logoFor(unicode: boolean): readonly string[] {
  return unicode ? UNICODE_LOGO : ASCII_LOGO
}

/** logo 的行数（用于计算头部占用的行数）。 */
export function logoHeight(lines: readonly string[]): number {
  return lines.length
}

/** logo 的最大列宽（块字符与 ASCII 都是 1 列宽，直接按长度取最大值）。 */
export function logoWidth(lines: readonly string[]): number {
  return lines.reduce((max, line) => Math.max(max, line.length), 0)
}
