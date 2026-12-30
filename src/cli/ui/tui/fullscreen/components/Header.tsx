import type { ReactElement } from 'react'
import { Box, Text } from 'ink'

export interface HeaderProps {
  /** 已经按列宽补齐/裁剪好的头部行（logo、品牌行、工作区行或紧凑标题）。 */
  lines: readonly string[]
}

/** 全屏头部：大 logo + 两行信息，或小窗口下的单行紧凑标题。 */
export function Header({ lines }: HeaderProps): ReactElement {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, index) => (
        <Text key={index} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  )
}
