/**
 * 终端文本度量与裁剪。
 *
 * 从 `tui.ts` 抽出，供 TUI 与 diff 渲染共用同一套按显示宽度（CJK 占两列）裁剪的算法。
 * 只做纯字符串处理，不碰 stdout，也不认识事件。
 */

/** 去掉一切 ANSI / 控制序列，用于计算显示宽度。 */
export function stripAnsi(text: string): string {
  /* eslint-disable no-control-regex */
  return (
    text
      // OSC: title changes, hyperlinks, clipboard (OSC 52), and other operating-system commands.
      // Support both BEL and ST terminators, plus the 8-bit C1 OSC form.
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
      .replace(/\u009d[\s\S]*?(?:\x07|\u009c)/g, '')
      // DCS / SOS / PM / APC strings, terminated by ST.
      .replace(/\x1b[P^_X][\s\S]*?\x1b\\/g, '')
      .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?\u009c/g, '')
      // CSI cursor, screen, and SGR controls (7-bit and 8-bit forms).
      .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
      // Remaining two-byte ESC controls.
      .replace(/\x1b[@-_]/g, '')
      // Tabs are rendered as a single space; strip remaining C0 / DEL / C1 controls.
      .replace(/\t/g, ' ')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
  )
  /* eslint-enable no-control-regex */
}

/** 单个码点的终端列宽：CJK / 全角 / emoji 占 2 列，其余 1 列。 */
function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0
  return code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f) ||
      (code >= 0x1f900 && code <= 0x1f9ff))
    ? 2
    : 1
}

export function displayWidth(text: string): number {
  let width = 0
  for (const char of stripAnsi(text)) width += charWidth(char)
  return width
}

/** 补齐 / 截断到固定列宽，补空格保证整行覆盖（备用屏重绘用）。 */
export function fit(text: string, width: number): string {
  const plain = stripAnsi(text)
  if (displayWidth(plain) <= width) return `${plain}${' '.repeat(width - displayWidth(plain))}`
  let out = ''
  let used = 0
  const limit = Math.max(0, width - 1)
  for (const char of plain) {
    const w = charWidth(char)
    if (used + w > limit) break
    out += char
    used += w
  }
  return `${out}…${' '.repeat(Math.max(0, width - used - 1))}`
}

/** SGR 样式参数所属的样式组；关闭码只移除对应组，不会误伤嵌套的其它样式。 */
function sgrGroup(code: number): { kind: 'open' | 'close'; group: string } | undefined {
  if (code === 1 || code === 2) return { kind: 'open', group: 'intensity' }
  if (code === 22) return { kind: 'close', group: 'intensity' }
  if (code === 3) return { kind: 'open', group: 'italic' }
  if (code === 23) return { kind: 'close', group: 'italic' }
  if (code === 4 || code === 21) return { kind: 'open', group: 'underline' }
  if (code === 24) return { kind: 'close', group: 'underline' }
  if (code === 5 || code === 6) return { kind: 'open', group: 'blink' }
  if (code === 25) return { kind: 'close', group: 'blink' }
  if (code === 7) return { kind: 'open', group: 'inverse' }
  if (code === 27) return { kind: 'close', group: 'inverse' }
  if (code === 8) return { kind: 'open', group: 'hidden' }
  if (code === 28) return { kind: 'close', group: 'hidden' }
  if (code === 9) return { kind: 'open', group: 'strike' }
  if (code === 29) return { kind: 'close', group: 'strike' }
  if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97) || code === 38) {
    return { kind: 'open', group: 'fg' }
  }
  if (code === 39) return { kind: 'close', group: 'fg' }
  if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107) || code === 48) {
    return { kind: 'open', group: 'bg' }
  }
  if (code === 49) return { kind: 'close', group: 'bg' }
  return undefined
}

/** 按列宽折行，不补空格，保留调用方上好的 SGR 样式（全屏 TUI 的 Markdown 行用）。 */
export function wrapAnsi(text: string, width: number): string[] {
  const lines: string[] = []
  let current = ''
  let used = 0
  const active: Array<{ sequence: string; group: string }> = []
  const openStyles = (): string => active.map((entry) => entry.sequence).join('')

  const pushLine = (): void => {
    lines.push(active.length > 0 ? `${current}\x1b[0m` : current)
    current = openStyles()
    used = 0
  }

  let index = 0
  while (index < text.length) {
    if (text.startsWith('\x1b[', index)) {
      // eslint-disable-next-line no-control-regex
      const match = /^\x1b\[[0-9;]*m/.exec(text.slice(index))
      if (match) {
        const sequence = match[0]
        const params = sequence
          .slice(2, -1)
          .split(';')
          .filter((part) => part.length > 0)
          .map(Number)
        const reset = params.length === 0 || params.includes(0)
        if (reset) {
          active.length = 0
        } else {
          // 先处理关闭码（按样式组移除），再登记本序列开启的样式；关闭码本身不压栈。
          let openGroup: string | undefined
          for (const code of params) {
            const entry = sgrGroup(code)
            if (!entry) continue
            if (entry.kind === 'close') {
              for (let i = active.length - 1; i >= 0; i -= 1) {
                if (active[i]?.group === entry.group) active.splice(i, 1)
              }
            } else {
              openGroup = entry.group
            }
          }
          if (openGroup !== undefined) {
            for (let i = active.length - 1; i >= 0; i -= 1) {
              if (active[i]?.group === openGroup) active.splice(i, 1)
            }
            active.push({ sequence, group: openGroup })
          }
        }
        current += sequence
        index += sequence.length
        continue
      }
    }
    const codePoint = text.codePointAt(index) ?? 0
    const char = String.fromCodePoint(codePoint)
    const w = charWidth(char)
    if (used + w > width && current.length > openStyles().length) {
      pushLine()
    }
    current += char
    used += w
    index += char.length
  }
  if (current.length > 0 || lines.length === 0) {
    lines.push(active.length > 0 ? `${current}\x1b[0m` : current)
  }
  return lines
}

/** 折行后把第一行补齐到固定列宽，并保留行内样式（备用屏整帧重绘用）。 */
export function fitAnsi(text: string, width: number): string {
  const line = wrapAnsi(text, width)[0] ?? ''
  const used = displayWidth(line)
  if (used >= width) return line
  return `${line}${' '.repeat(width - used)}`
}

/** 按列宽折行，不补空格（用于从尾部倒着收集视口）。 */
export function wrapPlain(text: string, width: number): string[] {
  const lines: string[] = []
  let current = ''
  let used = 0
  for (const char of stripAnsi(text)) {
    const w = charWidth(char)
    if (used + w > width && current.length > 0) {
      lines.push(current)
      current = ''
      used = 0
    }
    current += char
    used += w
  }
  if (current.length > 0 || lines.length === 0) lines.push(current)
  return lines
}

/**
 * 把工作区路径缩写成终端里好读的形式：位于用户目录下时用 `~` 开头。
 * 其他位置原样返回，不做无意义的截断（截断会让人认不出当前在哪个仓库）。
 */
export function formatWorkspacePath(
  workspaceRoot: string,
  homeDir: string | undefined = process.env.HOME ?? process.env.USERPROFILE,
): string {
  if (!homeDir) return workspaceRoot
  const trim = (value: string): string => value.replace(/[\\/]+$/, '')
  const home = trim(homeDir)
  const workspace = trim(workspaceRoot)
  if (home.length === 0) return workspaceRoot
  if (workspace === home) return '~'
  const caseInsensitive = process.platform === 'win32' || home.includes('\\')
  const comparableHome = caseInsensitive ? home.toLowerCase() : home
  const comparableWorkspace = caseInsensitive ? workspace.toLowerCase() : workspace
  if (!comparableWorkspace.startsWith(comparableHome)) return workspaceRoot
  const separator = workspace[home.length]
  if (separator !== '\\' && separator !== '/') return workspaceRoot
  return `~${workspace.slice(home.length).replace(/\\/g, '/')}`
}

/**
 * 截断到列宽并补省略号，返回纯文本（原有颜色会被剥掉）。
 * 调用方应先裁剪再上色，省略号和宽度才算得准。
 */
export function truncateToWidth(text: string, width: number): string {
  if (width <= 0) return ''
  const plain = stripAnsi(text)
  if (displayWidth(plain) <= width) return plain
  let out = ''
  let used = 0
  const limit = Math.max(0, width - 1)
  for (const char of plain) {
    const w = charWidth(char)
    if (used + w > limit) break
    out += char
    used += w
  }
  return `${out}…`
}

/**
 * 保留路径尾部（仓库/分支名通常是用户认路的依据），头部用 `…` 省略。
 * 只用于空间确实放不下的展示行；完整路径仍应通过 `formatWorkspacePath` 原样输出。
 */
export function truncatePathTail(text: string, width: number): string {
  if (width <= 0) return ''
  const plain = stripAnsi(text)
  if (displayWidth(plain) <= width) return plain
  if (width === 1) return '…'
  const chars = [...plain]
  const kept: string[] = []
  let used = 0
  const limit = width - 1
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const char = chars[index] ?? ''
    const w = charWidth(char)
    if (used + w > limit) break
    kept.unshift(char)
    used += w
  }
  return `…${kept.join('')}`
}
