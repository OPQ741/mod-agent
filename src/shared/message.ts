/**
 * 消息与内容块契约（`architecture-layers.md` §4）。
 *
 * 放在 `shared` 而不是 `model`：这份结构既是发给模型的输入，也是写进
 * `session_messages.content_json` 的内容，持久化层要按 schema 解析它，
 * 放进 model 会让 store 反向依赖模型层。
 *
 * 厂商差异（system 放哪、工具调用怎么编码）由各适配器的 `toProviderMessages` 处理，
 * 这里只定义消息的形状。
 */

import { z } from 'zod'

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; content: string; isError: boolean }
  /** 思考块：只用于维持 API 契约，不渲染、不落长期记忆（model-gateway.md §6.3）。 */
  | { type: 'thinking'; thinking: string }

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ContentBlock[]
  /** role 为 tool 时指向被回灌结果的 tool_use id。 */
  toolCallId?: string
  name?: string
}

/**
 * `ModelMessage` 的运行时版本。
 *
 * 持久化、回放与跨进程传递拿到的都是外部数据，形状只能靠 schema 保证。
 */
export const ContentBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('tool_use'),
    id: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('tool_result'),
    toolUseId: z.string(),
    content: z.string(),
    isError: z.boolean(),
  }),
  z.object({ type: z.literal('thinking'), thinking: z.string() }),
])

export const ModelMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(ContentBlockSchema)]),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
})

/** 把模型消息压成纯文本（用于 token 估算、压缩与日志摘要）。 */
export function messageToText(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .map((block) => {
      switch (block.type) {
        case 'text':
          return block.text
        case 'thinking':
          return ''
        case 'tool_use':
          return `[tool_use ${block.name}] ${JSON.stringify(block.input)}`
        case 'tool_result':
          return `[tool_result ${block.toolUseId}] ${block.content}`
        default:
          return ''
      }
    })
    .join('\n')
}
