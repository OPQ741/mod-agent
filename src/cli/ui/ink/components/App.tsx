import { useRef, type ReactElement } from 'react'
import { Box, useCursor, useInput, type Key } from 'ink'
import type { ScreenModel } from '../model'
import { Header } from './Header'
import { InputBox } from './InputBox'
import { SelectMenu } from './SelectMenu'
import { StatusBar } from './StatusBar'
import { TaskBoard } from './TaskBoard'
import { Transcript } from './Transcript'

export interface AppProps {
  model: ScreenModel
  onKey: (input: string, key: Key) => void
  /**
   * 输入源是否支持 raw 模式（真实终端 / 带 setRawMode 的测试替身）。
   * 非真实终端（例如只用内存 io 的单测）关掉 useInput：Ink 在无 raw 模式支持的流上会直接抛错。
   */
  inputActive: boolean
}

/**
 * 全屏 TUI 根组件：头部 → 对话视口 → 任务看板 → 输入框/选择菜单 → 底栏。
 * 整屏高度固定为终端行数，视口吃掉剩余空间；光标位置由输入框读数决定。
 */
export function App({ model, onKey, inputActive }: AppProps): ReactElement {
  const onKeyRef = useRef(onKey)
  onKeyRef.current = onKey
  useInput(
    (input, key) => {
      onKeyRef.current(input, key)
    },
    { isActive: inputActive },
  )
  const { setCursorPosition } = useCursor()
  setCursorPosition(model.cursor)

  return (
    <Box flexDirection="column" width={model.columns} height={model.rows}>
      <Header lines={model.header} />
      <Transcript lines={model.body} height={model.bodyRows} columns={model.columns} />
      <TaskBoard lines={model.board} />
      {model.selectMenu ? (
        <SelectMenu model={model.selectMenu} />
      ) : model.inputBox ? (
        <InputBox model={model.inputBox} />
      ) : null}
      <StatusBar line={model.footer} />
    </Box>
  )
}
