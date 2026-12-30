/**
 * 全屏输入框的行编辑器（纯逻辑，不依赖 React / Ink）。
 *
 * 按「用户可感知字符」（码点）编辑，保证中文、emoji 不会按 UTF-16 代理对拆断；
 * 历史记录只保留用户任务输入（最多 100 条），与旧实现的上/下键语义一致。
 */

const MAX_HISTORY = 100

export class LineEditor {
  private chars: string[] = []
  private cursor = 0
  private history: string[] = []
  private historyIndex = 0
  private draft = ''

  get text(): string {
    return this.chars.join('')
  }

  get cursorIndex(): number {
    return this.cursor
  }

  get charList(): readonly string[] {
    return this.chars
  }

  /** 进入新一轮读取：清空输入与历史游标，但保留历史记录。 */
  reset(): void {
    this.chars = []
    this.cursor = 0
    this.historyIndex = this.history.length
    this.draft = ''
  }

  /** 在光标处插入一段可打印文本；返回内容是否变化。 */
  insert(text: string): boolean {
    const incoming = [...text].filter((ch) => ch >= ' ' && ch !== '\x7f' && ch !== '\x1b')
    if (incoming.length === 0) return false
    this.chars.splice(this.cursor, 0, ...incoming)
    this.cursor += incoming.length
    return true
  }

  backspace(): boolean {
    if (this.cursor === 0) return false
    this.chars.splice(this.cursor - 1, 1)
    this.cursor -= 1
    return true
  }

  deleteForward(): boolean {
    if (this.cursor >= this.chars.length) return false
    this.chars.splice(this.cursor, 1)
    return true
  }

  moveLeft(): boolean {
    if (this.cursor === 0) return false
    this.cursor -= 1
    return true
  }

  moveRight(): boolean {
    if (this.cursor >= this.chars.length) return false
    this.cursor += 1
    return true
  }

  moveHome(): boolean {
    if (this.cursor === 0) return false
    this.cursor = 0
    return true
  }

  moveEnd(): boolean {
    if (this.cursor === this.chars.length) return false
    this.cursor = this.chars.length
    return true
  }

  clear(): boolean {
    if (this.chars.length === 0 && this.cursor === 0) return false
    this.chars = []
    this.cursor = 0
    return true
  }

  /** 上翻历史；到达最早一条后不再变化。 */
  historyUp(): boolean {
    if (this.history.length === 0) return false
    if (this.historyIndex === this.history.length) this.draft = this.chars.join('')
    if (this.historyIndex === 0) return false
    this.historyIndex -= 1
    this.chars = [...(this.history[this.historyIndex] ?? '')]
    this.cursor = this.chars.length
    return true
  }

  /** 下翻历史；回到末尾时恢复进入历史前的草稿。 */
  historyDown(): boolean {
    if (this.historyIndex >= this.history.length) return false
    this.historyIndex += 1
    const next =
      this.historyIndex === this.history.length
        ? this.draft
        : (this.history[this.historyIndex] ?? '')
    this.chars = [...next]
    this.cursor = this.chars.length
    return true
  }

  /** 记住一次已提交的用户输入（空白输入不进历史），超过上限丢弃最旧的。 */
  remember(value: string): void {
    if (value.trim().length === 0) return
    this.history.push(value)
    if (this.history.length > MAX_HISTORY) this.history.shift()
    this.historyIndex = this.history.length
    this.draft = ''
  }

  historyEntries(): readonly string[] {
    return this.history
  }
}
