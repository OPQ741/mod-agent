/**
 * MCP 对端契约测试：自研 client ↔ **官方 SDK** server（ADR 2026-12-10 · 决策 4）。
 *
 * 为什么单列一个文件：`tests/mcp/mcp.test.ts` 的假 server 是手写 JSON-RPC，和 client
 * 出自同一套理解；两边一起错时测不出来。这里用 `@modelcontextprotocol/sdk` 当独立
 * 对端，只断言"线格式与语义"这一层：
 *
 * 1. 握手：发的是 `initialize`（带 protocolVersion / clientInfo），成功后补
 *    `notifications/initialized`，且接受 server 回的协议版本；
 * 2. `tools/list`：官方 SDK 生成的 schema（含 `$schema`、`execution` 等我们不认识的
 *    字段）能被解析成 `McpToolDefinition`，并且能通过本地 `validateAgainstSchema`；
 * 3. `tools/call`：正常结果、工具级 `isError`、未知工具三种语义分别落到
 *    `McpCallResult` / 抛错，不静默吞掉；
 * 4. 请求形状：`tools/list` 的 params 是 `{}`，`tools/call` 是 `{name, arguments}`。
 *
 * SDK 只作为 devDependency 出现在测试里，运行时不依赖它。
 */

import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMcpConnection, createMcpTool } from '../../src/mcp/client'
import { createTempWorkspace } from '../helpers'

const FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'mcp-sdk-server.mjs',
)

const HTTP_FIXTURE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'mcp-sdk-http-server.mjs',
)

interface ProbeRecord {
  direction: 'in' | 'out'
  message: {
    method?: string
    id?: number
    params?: Record<string, unknown>
    result?: Record<string, unknown>
    error?: { code: number; message: string }
  }
}

async function readProbe(file: string): Promise<ProbeRecord[]> {
  const text = await fs.readFile(file, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ProbeRecord)
}

async function connectFixture() {
  const ws = await createTempWorkspace()
  const probeFile = path.join(ws.root, 'probe.jsonl')
  const client = createMcpConnection(
    'sdk',
    {
      command: process.execPath,
      args: [FIXTURE],
      env: { MCP_PROBE_FILE: probeFile },
      timeoutMs: 60_000,
    },
    ws.root,
  )
  const tools = await client.connect()
  return { ws, client, tools, probeFile }
}

describe('MCP 契约 · 官方 SDK server 作为对端', () => {
  it(
    '握手用 initialize + notifications/initialized，并接受 server 回的协议版本',
    { timeout: 120_000 },
    async () => {
      const { ws, client, probeFile } = await connectFixture()
      try {
        const probe = await readProbe(probeFile)
        const init = probe.find((r) => r.direction === 'in' && r.message.method === 'initialize')
        expect(init).toBeDefined()
        // 锁住我们实际发出去的握手参数：client 声称支持的协议版本变了吗？
        expect(init?.message.params).toMatchObject({
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'mod-agent' },
        })
        expect(
          probe.some(
            (r) => r.direction === 'in' && r.message.method === 'notifications/initialized',
          ),
        ).toBe(true)
        // server（官方 SDK）回了它支持的版本；客户端不因版本号不同而失败，tools/list 已成功
        const initResult = probe.find((r) => r.direction === 'out' && r.message.id === 1)
        expect(typeof initResult?.message.result?.protocolVersion).toBe('string')
      } finally {
        await client.close()
        await ws.cleanup()
      }
    },
  )

  it(
    '官方 SDK 生成的工具 schema 能被解析，并通过本地 JSON Schema 校验',
    { timeout: 120_000 },
    async () => {
      const { ws, client, tools } = await connectFixture()
      try {
        expect(tools.map((tool) => tool.name).sort()).toEqual(['boom', 'echo', 'mixed'])

        const echo = tools.find((tool) => tool.name === 'echo')
        expect(echo?.inputSchema).toMatchObject({
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        })

        // 关键：SDK 会带上 `$schema` 这类我们不主动生成的键，本地校验器不能因此拒绝
        const tool = createMcpTool({
          serverName: 'sdk',
          definition: echo!,
          client,
        })
        const result = (await tool.execute({ text: 'hi' }, {} as never)) as {
          text: string
          isError: boolean
        }
        expect(result.text).toContain('ECHO:hi')
        expect(result.text).toContain('UNTRUSTED EXTERNAL CONTENT')
        expect(result.isError).toBe(false)

        await expect(tool.execute({ text: 42 }, {} as never)).rejects.toThrow(/Invalid arguments/u)
        await expect(tool.execute({}, {} as never)).rejects.toThrow(/Invalid arguments/u)
      } finally {
        await client.close()
        await ws.cleanup()
      }
    },
  )

  it('工具级错误与未知工具分开表达：一个进 isError，一个抛错', { timeout: 120_000 }, async () => {
    const { ws, client, probeFile } = await connectFixture()
    try {
      const boom = await client.callTool('boom', {})
      expect(boom).toEqual({ text: 'BOOM', isError: true })

      // 多 block 的正文按顺序拼接，不丢内容
      const mixed = await client.callTool('mixed', {})
      expect(mixed.text).toContain('first')
      expect(mixed.text).toContain('second')

      await client.callTool('echo', { text: 'hi' })

      // 官方 SDK 把"未知工具"包装成工具级错误结果（而不是 JSON-RPC error），
      // 客户端必须照它的语义落到 isError，不能当成正常输出喂给模型
      const missing = await client.callTool('nope', {})
      expect(missing.isError).toBe(true)
      expect(missing.text).toMatch(/nope/iu)

      // 请求形状：tools/list 带空 params，tools/call 带 name + arguments
      const probe = await readProbe(probeFile)
      const listReq = probe.find((r) => r.direction === 'in' && r.message.method === 'tools/list')
      expect(listReq?.message.params).toEqual({})
      const callReq = probe.find((r) => {
        if (r.direction !== 'in' || r.message.method !== 'tools/call') return false
        return (r.message.params as { name?: string } | undefined)?.name === 'echo'
      })
      expect(callReq?.message.params).toMatchObject({
        name: 'echo',
        arguments: { text: 'hi' },
      })
    } finally {
      await client.close()
      await ws.cleanup()
    }
  })
})

describe('MCP 契约 · 官方 SDK Streamable HTTP server 作为对端', () => {
  it('会话协商、工具调用与 stdio 走同一套语义', { timeout: 120_000 }, async () => {
    const ws = await createTempWorkspace()
    const probeFile = path.join(ws.root, 'probe.jsonl')
    const endpointFile = path.join(ws.root, 'endpoint.txt')
    const child = spawn(process.execPath, [HTTP_FIXTURE], {
      // 不要把 cwd 设成临时工作区：Windows 下进程占住 cwd 会让 cleanup 的 rmdir 报 EBUSY
      cwd: process.cwd(),
      env: { ...process.env, MCP_PROBE_FILE: probeFile, MCP_ENDPOINT_FILE: endpointFile },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
    })
    try {
      const endpoint = await waitForEndpoint(endpointFile, () => stderr)
      const client = createMcpConnection(
        'sdk-http',
        {
          transport: 'http',
          url: endpoint,
          // fixture 只监听 127.0.0.1；私网守卫默认拒绝，这里必须显式放开
          allowPrivateNetwork: true,
          timeoutMs: 60_000,
        },
        ws.root,
      )
      try {
        const tools = await client.connect()
        expect(tools.map((tool) => tool.name)).toEqual(['echo'])

        const result = await client.callTool('echo', { text: 'over-http' })
        expect(result).toEqual({ text: 'ECHO:over-http', isError: false })

        // 会话建立后必须带上 server 发的 session id，否则官方 SDK 会拒收后续请求
        const probe = await readProbe(probeFile)
        const methods = probe
          .filter((r) => r.direction === 'in')
          .map((r) => r.message.method)
          .filter((m): m is string => typeof m === 'string')
        expect(methods.slice(0, 2)).toEqual(['initialize', 'notifications/initialized'])
        expect(methods).toContain('tools/list')
        expect(methods).toContain('tools/call')
      } finally {
        await client.close()
      }
    } finally {
      child.kill()
      await exited
      await ws.cleanup()
    }
  })
})

/**
 * 等 fixture 把监听地址写出来；进程提前退出时报错并带上 stderr，避免干等超时。
 *
 * 45s 而不是 15s：这条用例会 `spawn(process.execPath)` 起一个真进程并加载 MCP SDK，
 * 全量跑时几十个 worker 同时抢 CPU，冷启动能被拖到 15s 以上（单独跑这个文件只要 2.5s），
 * 现象是"fixture 未就绪、stderr 为空"——进程没报错，只是还没起来。
 * 上限要留在用例自身的 120s 之下，也留够后面的握手时间，报错才指向真正卡住的那一步。
 */
async function waitForEndpoint(file: string, stderr: () => string): Promise<string> {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const text = await fs.readFile(file, 'utf8').catch(() => '')
    if (text.trim().length > 0) return text.trim()
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`MCP HTTP fixture 未在 15s 内就绪。stderr:\n${stderr()}`)
}
