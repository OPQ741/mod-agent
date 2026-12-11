/**
 * 官方 SDK 的 Streamable HTTP server，作为 `McpHttpClient` 的对端（ADR 2026-12-10 · 决策 4）。
 *
 * 只监听 127.0.0.1 的随机端口，把 `http://127.0.0.1:<port>/mcp` 写进
 * `MCP_ENDPOINT_FILE` 让测试读；探针同 stdio 那份，落到 `MCP_PROBE_FILE`。
 */

import { appendFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"

const probeFile = process.env.MCP_PROBE_FILE
const endpointFile = process.env.MCP_ENDPOINT_FILE

function record(direction, message) {
  if (!probeFile) return
  try {
    appendFileSync(probeFile, `${JSON.stringify({ direction, message })}\n`)
  } catch {
    // 探针失败不影响协议
  }
}

function tapTransport(inner) {
  return {
    async start() {
      await inner.start()
    },
    async send(message, options) {
      record("out", message)
      await inner.send(message, options)
    },
    async close() {
      await inner.close()
    },
    handleRequest(req, res, body) {
      return inner.handleRequest(req, res, body)
    },
    set onmessage(handler) {
      inner.onmessage = (message) => {
        record("in", message)
        handler(message)
      }
    },
    get onmessage() {
      return inner.onmessage
    },
    set onclose(handler) {
      inner.onclose = handler
    },
    get onclose() {
      return inner.onclose
    },
    set onerror(handler) {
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

const server = new McpServer({ name: "sdk-http-conformance", version: "1.0.0" })

server.registerTool(
  "echo",
  { description: "Echo the provided text", inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: "text", text: `ECHO:${text}` }] }),
)

const transport = new StreamableHTTPServerTransport({
  sessionIdGenerator: () => randomUUID(),
  enableJsonResponse: true,
})

await server.connect(tapTransport(transport))

const httpServer = createServer((req, res) => {
  let body = ""
  req.on("data", (chunk) => {
    body += chunk
  })
  req.on("end", () => {
    const parsed = body.length > 0 ? JSON.parse(body) : undefined
    void transport.handleRequest(req, res, parsed)
  })
})

await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
const address = httpServer.address()
const port = typeof address === "object" && address ? address.port : 0
writeFileSync(endpointFile, `http://127.0.0.1:${port}/mcp\n`)
