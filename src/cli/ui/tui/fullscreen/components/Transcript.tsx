import type { ReactElement } from 'react'
import { Box, Text } from 'ink'
import type { TranscriptLine } from '../model'

export interface TranscriptProps {
  lines: readonly TranscriptLine[]
  /** 视口固定高度：内容不足时由空白行补齐，保证布局不抖动。 */
  height: number
  columns: number
}

/** 对话视口：用户输入整行背景带、助手 Markdown 正文、工具/系统日志。 */
export function Transcript({ lines, height, columns }: TranscriptProps): ReactElement {
  return (
    <Box flexDirection="column" width={columns} height={height} flexShrink={0}>
      {lines.map((line, index) => (
        <Text key={index} wrap="truncate">
          {line.text}
        </Text>
      ))}
    </Box>
  )
}
