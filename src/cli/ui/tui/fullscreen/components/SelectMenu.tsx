import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { SelectMenuModel } from '../model'

export interface SelectMenuProps {
  model: SelectMenuModel
}

/** 审批单选菜单：问题 + 操作提示 + 选项列表，独占输入框位置。 */
export function SelectMenu({ model }: SelectMenuProps): ReactElement {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {model.lines.map((line, index) => (
        <Text key={index} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  )
}
