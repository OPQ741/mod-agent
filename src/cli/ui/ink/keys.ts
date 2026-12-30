/**
 * Ink `useInput` 的按键归一化：把平台/协议相关的 `input + key` 收敛成
 * 渲染层关心的编辑器命令，方便纯函数单测与多套组件共用。
 */

import type { Key } from 'ink'

export type EditorCommand =
  | { kind: 'sigint' }
  | { kind: 'eof' }
  | { kind: 'return' }
  | { kind: 'backspace' }
  | { kind: 'delete' }
  | { kind: 'left' }
  | { kind: 'right' }
  | { kind: 'home' }
  | { kind: 'end' }
  | { kind: 'clear' }
  | { kind: 'up' }
  | { kind: 'down' }
  | { kind: 'insert'; text: string }
  | { kind: 'ignore' }

export type TuiKey = Pick<
  Key,
  | 'upArrow'
  | 'downArrow'
  | 'leftArrow'
  | 'rightArrow'
  | 'pageUp'
  | 'pageDown'
  | 'home'
  | 'end'
  | 'return'
  | 'escape'
  | 'ctrl'
  | 'shift'
  | 'tab'
  | 'backspace'
  | 'delete'
  | 'meta'
>

export function classifyEditorKey(input: string, key: TuiKey): EditorCommand {
  if (key.ctrl) {
    switch (input) {
      case 'c':
        return { kind: 'sigint' }
      case 'd':
        return { kind: 'eof' }
      case 'u':
        return { kind: 'clear' }
      case 'a':
        return { kind: 'home' }
      case 'e':
        return { kind: 'end' }
      default:
        return { kind: 'ignore' }
    }
  }
  if (key.return) return { kind: 'return' }
  if (key.backspace) return { kind: 'backspace' }
  if (key.delete) return { kind: 'delete' }
  if (key.leftArrow) return { kind: 'left' }
  if (key.rightArrow) return { kind: 'right' }
  if (key.home) return { kind: 'home' }
  if (key.end) return { kind: 'end' }
  if (key.upArrow) return { kind: 'up' }
  if (key.downArrow) return { kind: 'down' }
  if (key.meta || key.escape || key.tab || key.pageUp || key.pageDown) {
    return { kind: 'ignore' }
  }
  const chars = [...input].filter((ch) => ch >= ' ' && ch !== '\x7f' && ch !== '\x1b')
  if (chars.length === 0) return { kind: 'ignore' }
  return { kind: 'insert', text: chars.join('') }
}
