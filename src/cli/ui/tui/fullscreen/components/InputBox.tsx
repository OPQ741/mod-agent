import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { InputBoxModel } from '../model'

export interface InputBoxProps {
  model: InputBoxModel
}

/** 圆角边框的单行输入框：读输入 / 运行中快速输入 / 空闲占位共用。 */
export function InputBox({ model }: InputBoxProps): ReactElement {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text wrap="truncate">{model.top}</Text>
      <Text wrap="truncate">{model.middle}</Text>
      <Text wrap="truncate">{model.bottom}</Text>
    </Box>
  )
}
