/**
 * 工具声明契约（`architecture-layers.md` §4）。
 *
 * 为什么在 `shared` 而不是 `model`：这个结构的产出方是 `tools/registry`，
 * 消费方是模型请求（`ModelRequest.tools`）与 MCP 适配层。归属任何一边都会
 * 让另一边形成反向依赖 —— 而它本身只是三个字段的纯数据，没有任何一方的语义。
 *
 * `inputSchema` 用 JSON Schema 而不是 zod：它是发给模型的线格式，必须能被
 * 序列化，且 MCP server 交上来的 schema 本来就是 JSON Schema，来回转换会丢字段。
 */

import type { JsonSchemaObject } from './json-schema'

export interface ToolSpec {
  name: string
  description: string
  inputSchema: JsonSchemaObject
}
