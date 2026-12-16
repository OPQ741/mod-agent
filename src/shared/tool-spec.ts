/**
 * 工具声明契约（`architecture-layers.md` §4）。
 *
 * 产出方是 `tools/registry`，消费方是模型请求（`ModelRequest.tools`）与 MCP 适配层。
 * 它只是三个字段的纯数据，放在任何一边都会让另一边反向依赖，所以放 `shared`。
 *
 * `inputSchema` 用 JSON Schema 而不是 zod：它是发给模型的线格式，必须可序列化，
 * 而且 MCP server 给的本来就是 JSON Schema，来回转换会丢字段。
 */

import type { JsonSchemaObject } from './json-schema'

export interface ToolSpec {
  name: string
  description: string
  inputSchema: JsonSchemaObject
}
