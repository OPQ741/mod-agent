import type { ReactElement } from 'react'
import { Box, Text } from 'ink'

export interface StatusBarProps {
  /** 常驻底栏：模型 · 模式 · CPU / 内存 · 帮助与快捷键。 */
  line: string
}

/** 底部状态栏：永远占据最后一行。 */
export function StatusBar({ line }: StatusBarProps): ReactElement {
  return (
    <Box flexShrink={0}>
      <Text wrap="truncate">{line}</Text>
    </Box>
  )
}
