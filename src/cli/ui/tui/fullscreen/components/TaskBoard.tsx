import type { ReactElement } from 'react'
import { Box, Text } from 'ink'

export interface TaskBoardProps {
  /** 任务标题、步骤、当前命令；每行都已按列宽补齐。空数组时不占行高。 */
  lines: readonly string[]
}

/** 运行中任务看板：标题 · Working · 耗时，最多三步 + 当前命令。 */
export function TaskBoard({ lines }: TaskBoardProps): ReactElement | null {
  if (lines.length === 0) return null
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
