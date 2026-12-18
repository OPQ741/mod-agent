/**
 * 轻量 MCP stdio 对端（与产品代码无共享实现）：给 mock-llm 端到端用例验证
 * 真实 stdio 握手、tools/list、tools/call 与 untrusted 包装。
 *
 * 协议方法：
 * - initialize → 2024-11-05 协议与 tools 能力
 * - tools/list → echo（参数 text）
 * - tools/call echo → 文本 ECHO:<text>
 * 收到的每条消息都追加进 MCP_PROBE_FILE（JSONL），便于断言实际线格式。
 */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const probeFile = process.env.MCP_PROBE_FILE

function record(message) {
  if (!probeFile) return
  try {
    appendFileSync(probeFile, `${JSON.stringify(message)}\n`, 'utf8')
  } catch {
    // 探针失败不影响协议本身
  }
}

const tools = [
  {
    name: 'echo',
    description: 'Echo the provided text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
]

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  record({ direction: 'in', message })
  if (!message || typeof message.id !== 'number') return
  const reply = (result) => {
    const payload = { jsonrpc: '2.0', id: message.id, result }
    record({ direction: 'out', message: payload })
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }
  const fail = (code, text) => {
    const payload = { jsonrpc: '2.0', id: message.id, error: { code, message: text } }
    record({ direction: 'out', message: payload })
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }
  if (message.method === 'initialize') {
    return reply({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mock-mcp', version: '1.0.0' },
    })
  }
  if (message.method === 'tools/list') return reply({ tools })
  if (message.method === 'tools/call') {
    const name = message.params?.name
    const args = message.params?.arguments ?? {}
    if (name !== 'echo') return fail(-32602, `unknown tool: ${String(name)}`)
    return reply({
      content: [{ type: 'text', text: `ECHO:${String(args.text ?? '')}` }],
      isError: false,
    })
  }
  return fail(-32601, `unsupported method: ${String(message.method)}`)
})
