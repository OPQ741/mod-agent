/**
 * 用**官方 SDK** 起一个 MCP server，作为自研 client 的对端（ADR 2026-12-10 · 决策 4）。
 *
 * 为什么要有这个 fixture：`tests/mcp/mcp.test.ts` 里的假 server 是手写的 JSON-RPC，
 * 和 client 出自同一个人、同一套理解——两边一起错的时候测不出来。这里换一个
 * 独立实现来当对端，握手、tools/list 的 schema 形状、错误码语义一旦漂移就会红。
 *
 * 探针：把收到的每条 JSON-RPC 消息追加进 `MCP_PROBE_FILE`（JSONL），
 * 让测试能断言"我们实际发出去的线格式"，而不是只看最终返回值。
 */

import { appendFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage, MessageExtraInfo } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

const probeFile = process.env.MCP_PROBE_FILE

function record(direction: string, message: unknown): void {
  if (!probeFile) return
  try {
    appendFileSync(probeFile, `${JSON.stringify({ direction, message })}\n`)
  } catch {
    // 探针失败不能影响协议本身
  }
}

/** 透明的 tap：转发一切，只在两个方向上记账。 */
function tapTransport(inner: Transport): Transport {
  return {
    async start() {
      await inner.start()
    },
    async send(message: JSONRPCMessage, options?: TransportSendOptions) {
      record('out', message)
      await inner.send(message, options)
    },
    async close() {
      await inner.close()
    },
    set onmessage(handler: Transport['onmessage']) {
      inner.onmessage = handler
        ? (message: JSONRPCMessage, extra?: MessageExtraInfo) => {
            record('in', message)
            handler(message, extra)
          }
        : undefined
    },
    get onmessage() {
      return inner.onmessage
    },
    set onclose(handler: Transport['onclose']) {
      inner.onclose = handler
    },
    get onclose() {
      return inner.onclose
    },
    set onerror(handler: Transport['onerror']) {
      inner.onerror = handler
    },
    get onerror() {
      return inner.onerror
    },
    get sessionId() {
      return inner.sessionId
    },
  }
}

const server = new McpServer({ name: 'sdk-conformance', version: '1.0.0' })

server.registerTool(
  'echo',
  {
    description: 'Echo the provided text',
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({ content: [{ type: 'text', text: `ECHO:${text}` }] }),
)

server.registerTool(
  'boom',
  {
    description: 'Always reports a tool-level error',
    inputSchema: {},
  },
  async () => ({ content: [{ type: 'text', text: 'BOOM' }], isError: true }),
)

// 结构化内容：验证 client 对多 block / 非 text block 的解析不会崩
server.registerTool(
  'mixed',
  {
    description: 'Returns two text blocks',
    inputSchema: {},
  },
  async () => ({
    content: [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ],
  }),
)

await server.connect(tapTransport(new StdioServerTransport()))
