#!/usr/bin/env node
/**
 * 本地 Mock 大模型服务：离线端到端测试 CLI ↔ Provider 协议链路。
 *
 * 不联网、不消耗真实额度。同时模拟两套协议：
 * - OpenAI 兼容：POST /v1/chat/completions（SSE 流式 + 非流式）
 * - Anthropic：  POST /v1/messages（SSE 流式 + 非流式）
 * - GET /v1/models（供 `mod models` 之类的探测用）
 *
 * 固定剧本（未传 `scenario` 时，按请求里已有的 assistant 轮次推进）：
 *   第 0 轮 → tool_call: repo.read_file 读取 <workspace>/src/math.js
 *   第 1 轮 → tool_call: repo.edit_file 把 "return a - b" 改成 "return a + b"
 *   第 2 轮 → 最终文本（根据磁盘上文件是否真的被修复来决定措辞）
 *
 * 自定义剧本：`startMockServer({ scenario })` / 命令行 `--scenario <file>` 传入 turn 数组，
 * 按请求里 assistant 轮次逐个返回，超出后重复最后一个 turn。每个 turn 支持三种形状：
 *   { "tool": "repo.read_file", "input": { ... }, "id": "call_1" }   // 或 { type: 'tool_call', name, input }
 *   { "text": "最终回答" }                                            // 或 { type: 'text', text }
 *   { "type": "error", "status": 429, "message": "rate limited" }     // 注入 HTTP 错误
 * 需要按请求内容分流时（子 Agent 独立会话、上下文压缩摘要请求）传 `routes`：
 *   [{ match: (body) => boolean, scenario: [...] }]  // 命中后按该剧本内的 assistant 轮次推进
 * 这样同一个 mock 服务可以驱动任意工具调用、权限拒绝、路径逃逸等 e2e 场景。
 *
 * 鉴权：OpenAI 校验 `Authorization: Bearer <apiKey>`，Anthropic 校验 `x-api-key: <apiKey>`；
 * 不匹配返回 401，用于验证 CLI 的鉴权失败路径。`failNext(n)` 让接下来 n 个推理请求返回 429，
 * 用于验证网关退避重试。
 *
 * 独立运行（手动调试 CLI 时用，配合 ~/.mod/settings.json 里的 mock 档案）：
 *   node evals/mock-llm/server.ts --port 8787 --workspace <dir> --key sk-mock-mod-agent-0000
 *   node evals/mock-llm/server.ts --port 8787 --scenario evals/mock-llm/demo-scenario.json
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const DEFAULT_KEY = 'sk-mock-mod-agent-0000'

/** 请求体里本服务会读到的字段（来自 CLI 的 OpenAI / Anthropic 请求 JSON）。 */
export interface MockRequestBody {
  model?: unknown
  stream?: unknown
  messages?: MockChatMessage[]
  tools?: MockToolSpec[]
  [key: string]: unknown
}

export interface MockChatMessage {
  role?: unknown
  content?: unknown
  [key: string]: unknown
}

export interface MockToolSpec {
  function?: { name?: string }
  name?: string
  input_schema?: unknown
  [key: string]: unknown
}

/** 归一化后的剧本 turn。 */
export type MockTurn =
  | { kind: 'text'; text: string }
  | { kind: 'tool_call'; call: { id?: string; name: string; input: Record<string, unknown> } }
  | { kind: 'error'; status: number; message: string; errorType: string }

/** 归属到某个请求时实际会下发的 turn（错误注入由调用方单独处理）。 */
export type PlayableTurn = Extract<MockTurn, { kind: 'text' } | { kind: 'tool_call' }>

export interface MockRouteContext {
  assistantTurns: number
}

/** 按请求内容分流到不同剧本的规则。 */
export interface MockRoute {
  match: (body: MockRequestBody, context: MockRouteContext) => boolean
  scenario?: unknown
  turns?: unknown
  sequential?: boolean
}

export interface MockServerOptions {
  apiKey?: string
  workspace?: string
  logFile?: string | null
  scenario?: unknown
  routes?: MockRoute[]
}

/** 服务记录的一条请求（`requests` 数组元素，也写进 logFile 的 JSONL）。 */
export interface MockRequestRecord {
  seq: number
  at: string
  method: string | undefined
  path: string
  authOk: boolean
  headers: Record<string, string | null>
  body: MockRequestBody
  lastToolResultText: string
}

export interface MockServer {
  requests: MockRequestRecord[]
  /** 让接下来的 n 个推理请求返回 429（验证重试）。 */
  failNext(n: number): void
  listen(port?: number): Promise<{ port: number; url: string }>
  close(): Promise<void>
}

interface SseEvent {
  event?: string
  data: unknown
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return JSON.stringify(value) ?? ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function headerText(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? value.join(', ') : (value ?? null)
}

/** 把 turn 简写归一化成内部形状；形状非法时启动即报错，不等到请求进来才 500。 */
function normalizeTurn(turn: unknown, index: number): MockTurn {
  if (!isRecord(turn)) {
    throw new Error(`mock scenario[${index}] must be an object`)
  }
  const type =
    typeof turn['type'] === 'string'
      ? turn['type']
      : typeof turn['text'] === 'string'
        ? 'text'
        : typeof turn['tool'] === 'string' || typeof turn['name'] === 'string'
          ? 'tool_call'
          : undefined

  if (type === 'text') {
    const text = turn['text'] ?? turn['content']
    if (typeof text !== 'string') throw new Error(`mock scenario[${index}] text turn needs "text"`)
    return { kind: 'text', text }
  }
  if (type === 'tool_call') {
    const name = turn['tool'] ?? turn['name']
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`mock scenario[${index}] tool_call turn needs "tool" or "name"`)
    }
    const input = turn['input'] ?? turn['arguments'] ?? {}
    if (!isRecord(input)) {
      throw new Error(`mock scenario[${index}] tool_call "input" must be an object`)
    }
    const id = turn['id']
    return {
      kind: 'tool_call',
      call: {
        ...(typeof id === 'string' && id.length > 0 ? { id } : {}),
        name,
        input,
      },
    }
  }
  if (type === 'error') {
    const status =
      typeof turn['status'] === 'number' && Number.isInteger(turn['status']) ? turn['status'] : 500
    return {
      kind: 'error',
      status,
      message: typeof turn['message'] === 'string' ? turn['message'] : 'mock injected error',
      errorType: typeof turn['errorType'] === 'string' ? turn['errorType'] : 'server_error',
    }
  }
  throw new Error(`mock scenario[${index}] has unsupported shape: ${JSON.stringify(turn)}`)
}

export function startMockServer(options: MockServerOptions = {}): MockServer {
  const apiKey = options.apiKey ?? DEFAULT_KEY
  const workspace = options.workspace ?? process.cwd()
  const logFile = options.logFile ?? null
  const scenario: MockTurn[] | null = Array.isArray(options.scenario)
    ? options.scenario.map((turn, index) => normalizeTurn(turn, index))
    : null
  // 可选路由：按请求内容分流到不同剧本（子 Agent 请求、上下文摘要请求等）。
  // 规则顺序即优先级；match 命中后按该剧本内的 assistant 轮次推进。
  const routes = Array.isArray(options.routes)
    ? options.routes.map((route, index) => {
        if (!route || typeof route.match !== 'function') {
          throw new Error(`mock routes[${index}] needs a match(body) function`)
        }
        const turns: unknown = Array.isArray(route.scenario) ? route.scenario : route.turns
        if (!Array.isArray(turns) || turns.length === 0) {
          throw new Error(`mock routes[${index}] needs a non-empty scenario/turns array`)
        }
        return {
          match: route.match,
          turns: turns.map((turn, i) => normalizeTurn(turn, i)),
          sequential: route.sequential === true,
          served: 0,
        }
      })
    : []
  const targetFile = path.join(workspace, 'src', 'math.js')

  const requests: MockRequestRecord[] = []
  let seq = 0
  let failNext = 0

  function record(entry: MockRequestRecord): void {
    requests.push(entry)
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8')
    }
  }

  function readTarget(): string {
    try {
      return fs.readFileSync(targetFile, 'utf8')
    } catch {
      return ''
    }
  }

  /** 从剧本里按 assistant 轮次取 turn：超出后重复最后一个（方便测预算/循环）。 */
  function materializeTurn(turns: readonly MockTurn[], assistantTurns: number): MockTurn {
    const turn = turns[Math.min(assistantTurns, turns.length - 1)]
    if (!turn) throw new Error('mock scenario is empty')
    if (turn.kind === 'tool_call') {
      return {
        kind: 'tool_call',
        call: {
          id: turn.call.id ?? `call_mock_${assistantTurns + 1}`,
          name: turn.call.name,
          input: turn.call.input,
        },
      }
    }
    return turn
  }

  function planTurn(body: MockRequestBody): MockTurn {
    const messages = Array.isArray(body.messages) ? body.messages : []
    const assistantTurns = messages.filter((m) => m?.role === 'assistant').length

    for (const route of routes) {
      if (route.match(body, { assistantTurns })) {
        let index = assistantTurns
        if (route.sequential) {
          index = route.served
          route.served += 1
        }
        return materializeTurn(route.turns, index)
      }
    }

    // 显式传入剧本：按 assistant 轮次取对应 turn，超出后重复最后一个（方便测预算/循环）。
    if (scenario && scenario.length > 0) {
      return materializeTurn(scenario, assistantTurns)
    }

    const fixed = readTarget().includes('return a + b')

    if (assistantTurns === 0) {
      return {
        kind: 'tool_call',
        call: { id: 'call_mock_read_1', name: 'repo.read_file', input: { path: targetFile } },
      }
    }
    if (assistantTurns === 1) {
      return {
        kind: 'tool_call',
        call: {
          id: 'call_mock_edit_1',
          name: 'repo.edit_file',
          input: { path: targetFile, oldString: 'return a - b', newString: 'return a + b' },
        },
      }
    }
    const text = fixed
      ? '已修复 src/math.js：add 函数原实现为 a - b，已改为 a + b。'
      : '修改未生效：src/math.js 仍是旧实现（可能被权限策略拒绝）。'
    return { kind: 'text', text }
  }

  /** 把字符串切成若干片，模拟增量下发（工具参数按片到达）。 */
  function splitPieces(str: string, n: number): string[] {
    const size = Math.max(1, Math.ceil(str.length / n))
    const pieces: string[] = []
    for (let i = 0; i < str.length; i += size) pieces.push(str.slice(i, i + size))
    return pieces.length > 0 ? pieces : ['']
  }

  function estimateTokens(str: unknown): number {
    return Math.max(1, Math.ceil(String(str).length / 4))
  }

  /** 取请求里最后一条 tool_result 的文本：用于断言工具结果确实回灌给了模型。 */
  function lastToolResultText(protocol: 'openai' | 'anthropic', body: MockRequestBody): string {
    const messages = Array.isArray(body.messages) ? body.messages : []
    if (protocol === 'openai') {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i]
        if (message?.role === 'tool') return textOf(message.content)
      }
      return ''
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const content = messages[i]?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (isRecord(block) && block['type'] === 'tool_result') {
            const blockContent = block['content']
            return typeof blockContent === 'string' ? blockContent : JSON.stringify(blockContent)
          }
        }
      }
    }
    return ''
  }

  /* ----------------------------- OpenAI 协议 ----------------------------- */

  function openaiUsage(bodyStr: string, completionStr: string): Record<string, number> {
    const prompt = estimateTokens(bodyStr)
    const completion = estimateTokens(completionStr)
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    }
  }

  function openaiNonStream(
    turn: PlayableTurn,
    bodyStr: string,
    model: string,
    id: string,
  ): unknown {
    if (turn.kind === 'text') {
      return {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          { index: 0, message: { role: 'assistant', content: turn.text }, finish_reason: 'stop' },
        ],
        usage: openaiUsage(bodyStr, turn.text),
      }
    }
    const args = JSON.stringify(turn.call.input)
    return {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: turn.call.id,
                type: 'function',
                function: { name: turn.call.name, arguments: args },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: openaiUsage(bodyStr, args),
    }
  }

  function openaiStreamEvents(
    turn: PlayableTurn,
    bodyStr: string,
    model: string,
    id: string,
  ): SseEvent[] {
    const created = Math.floor(Date.now() / 1000)
    const chunk = (delta: Record<string, unknown>, finish: string | null = null): unknown => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
    const events: SseEvent[] = []
    let completionStr: string
    if (turn.kind === 'text') {
      completionStr = turn.text
      events.push({ data: chunk({ role: 'assistant', content: '' }) })
      for (const piece of splitPieces(turn.text, 3))
        events.push({ data: chunk({ content: piece }) })
      events.push({ data: chunk({}, 'stop') })
    } else {
      const args = JSON.stringify(turn.call.input)
      completionStr = args
      events.push({ data: chunk({ role: 'assistant', content: null }) })
      events.push({
        data: chunk({
          tool_calls: [
            {
              index: 0,
              id: turn.call.id,
              type: 'function',
              function: { name: turn.call.name, arguments: '' },
            },
          ],
        }),
      })
      for (const piece of splitPieces(args, 3)) {
        events.push({ data: chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] }) })
      }
      events.push({ data: chunk({}, 'tool_calls') })
    }
    events.push({
      data: {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: openaiUsage(bodyStr, completionStr),
      },
    })
    events.push({ data: '[DONE]' })
    return events
  }

  /* --------------------------- Anthropic 协议 --------------------------- */

  function anthropicUsage(bodyStr: string, completionStr: string): Record<string, number> {
    return {
      input_tokens: estimateTokens(bodyStr),
      output_tokens: estimateTokens(completionStr),
    }
  }

  function anthropicNonStream(
    turn: PlayableTurn,
    bodyStr: string,
    model: string,
    id: string,
  ): unknown {
    if (turn.kind === 'text') {
      return {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: turn.text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: anthropicUsage(bodyStr, turn.text),
      }
    }
    const args = JSON.stringify(turn.call.input)
    return {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [
        { type: 'tool_use', id: turn.call.id, name: turn.call.name, input: turn.call.input },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: anthropicUsage(bodyStr, args),
    }
  }

  function anthropicStreamEvents(
    turn: PlayableTurn,
    bodyStr: string,
    model: string,
    id: string,
  ): SseEvent[] {
    const events: SseEvent[] = []
    events.push({
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: estimateTokens(bodyStr), output_tokens: 1 },
        },
      },
    })
    if (turn.kind === 'text') {
      events.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      })
      for (const piece of splitPieces(turn.text, 3)) {
        events.push({
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: piece },
          },
        })
      }
      events.push({
        event: 'content_block_stop',
        data: { type: 'content_block_stop', index: 0 },
      })
      events.push({
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: estimateTokens(turn.text) },
        },
      })
    } else {
      const args = JSON.stringify(turn.call.input)
      events.push({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: turn.call.id, name: turn.call.name, input: {} },
        },
      })
      for (const piece of splitPieces(args, 3)) {
        events.push({
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: piece },
          },
        })
      }
      events.push({
        event: 'content_block_stop',
        data: { type: 'content_block_stop', index: 0 },
      })
      events.push({
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: estimateTokens(args) },
        },
      })
    }
    events.push({ event: 'message_stop', data: { type: 'message_stop' } })
    return events
  }

  /* ------------------------------- HTTP ------------------------------- */

  function sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const text = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    })
    res.end(text)
  }

  function sendSse(res: ServerResponse, events: readonly SseEvent[]): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    for (const ev of events) {
      if (ev.event) res.write(`event: ${ev.event}\n`)
      res.write(`data: ${typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data)}\n\n`)
    }
    res.end()
  }

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: MockRequestBody = {}
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw) as MockRequestBody
        } catch {
          sendJson(res, 400, { error: { message: 'invalid JSON body' } })
          return
        }
      }

      const isAnthropic = url.pathname === '/v1/messages'
      const isOpenAI = url.pathname === '/v1/chat/completions'
      const authOk = isAnthropic
        ? req.headers['x-api-key'] === apiKey
        : req.headers.authorization === `Bearer ${apiKey}`

      record({
        seq: ++seq,
        at: new Date().toISOString(),
        method: req.method,
        path: url.pathname,
        authOk,
        headers: {
          authorization: req.headers.authorization ? 'Bearer ***' : null,
          'x-api-key': req.headers['x-api-key'] ? '***' : null,
          'anthropic-version': headerText(req.headers['anthropic-version']),
          'content-type': headerText(req.headers['content-type']),
        },
        body,
        lastToolResultText: lastToolResultText(isAnthropic ? 'anthropic' : 'openai', body).slice(
          0,
          2000,
        ),
      })

      if (req.method === 'GET' && url.pathname === '/v1/models') {
        if (!authOk) {
          sendJson(res, 401, {
            error: { message: 'invalid api key', type: 'authentication_error' },
          })
          return
        }
        sendJson(res, 200, { object: 'list', data: [{ id: 'mock-model', object: 'model' }] })
        return
      }

      if (req.method !== 'POST' || (!isOpenAI && !isAnthropic)) {
        sendJson(res, 404, {
          error: { message: `no mock route for ${String(req.method)} ${url.pathname}` },
        })
        return
      }

      if (!authOk) {
        sendJson(res, 401, {
          error: {
            message: 'invalid api key (mock)',
            type: 'authentication_error',
            code: 'invalid_api_key',
          },
        })
        return
      }

      if (failNext > 0) {
        failNext -= 1
        res.setHeader('retry-after', '0')
        sendJson(res, 429, { error: { message: 'rate limited by mock', type: 'rate_limit_error' } })
        return
      }

      const model = typeof body.model === 'string' ? body.model : 'mock-model'
      const stream = body.stream === true
      const turn = planTurn(body)
      if (turn.kind === 'error') {
        sendJson(res, turn.status, { error: { message: turn.message, type: turn.errorType } })
        return
      }
      const rawBody = JSON.stringify(body)
      const id = `${isAnthropic ? 'msg' : 'chatcmpl'}_mock_${seq}`

      try {
        if (isOpenAI) {
          if (stream) sendSse(res, openaiStreamEvents(turn, rawBody, model, id))
          else sendJson(res, 200, openaiNonStream(turn, rawBody, model, id))
        } else {
          if (stream) sendSse(res, anthropicStreamEvents(turn, rawBody, model, id))
          else sendJson(res, 200, anthropicNonStream(turn, rawBody, model, id))
        }
      } catch (err) {
        if (!res.headersSent) sendJson(res, 500, { error: { message: String(err) } })
        else res.end()
      }
    })
  })

  return {
    requests,
    /** 让接下来的 n 个推理请求返回 429（验证重试）。 */
    failNext(n: number): void {
      failNext = n
    },
    listen(port = 0): Promise<{ port: number; url: string }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          const address = server.address()
          const actualPort = typeof address === 'object' && address ? address.port : port
          resolve({ port: actualPort, url: `http://127.0.0.1:${actualPort}` })
        })
      })
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve())
        // 不等待 keep-alive 连接自然过期，否则每个场景收尾要多等数秒
        server.closeAllConnections?.()
      })
    },
  }
}

/* --------------------------- 独立运行入口 --------------------------- */

/** 独立运行的剧本文件里可以写 `{{root}}`，启动时替换成 `--workspace` 的绝对路径。 */
function replaceRootPlaceholder(value: unknown, workspace: string): unknown {
  if (typeof value === 'string') return value.split('{{root}}').join(workspace)
  if (Array.isArray(value)) return value.map((item) => replaceRootPlaceholder(item, workspace))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceRootPlaceholder(item, workspace)]),
    )
  }
  return value
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  const getArg = (name: string, fallback: string | null): string | null => {
    const i = args.indexOf(name)
    const value = i >= 0 ? args[i + 1] : undefined
    return value !== undefined && value.length > 0 ? value : fallback
  }
  const port = Number(getArg('--port', '8787') ?? '8787')
  const workspace = getArg('--workspace', process.cwd()) ?? process.cwd()
  const apiKey = getArg('--key', process.env['MOCK_API_KEY'] ?? DEFAULT_KEY) ?? DEFAULT_KEY
  const logFile = getArg('--log', null)
  const scenarioFile = getArg('--scenario', null)
  let scenario: unknown
  if (scenarioFile) {
    const parsed = JSON.parse(fs.readFileSync(scenarioFile, 'utf8')) as unknown
    const turns = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed['turns'])
        ? parsed['turns']
        : null
    if (!Array.isArray(turns) || turns.length === 0) {
      throw new Error(`${scenarioFile} 必须是 turn 数组，或 { "turns": [...] }`)
    }
    scenario = replaceRootPlaceholder(turns, workspace)
  }

  const mock = startMockServer({ apiKey, workspace, logFile, scenario })
  const { url } = await mock.listen(port)
  process.stdout.write(`mock-llm listening on ${url}\n`)
  process.stdout.write(`  OpenAI-compatible base URL: ${url}/v1\n`)
  process.stdout.write(`  Anthropic base URL:         ${url}\n`)
  process.stdout.write(`  API key:                    ${apiKey}\n`)
  process.stdout.write(`  workspace:                  ${workspace}\n`)
  process.stdout.write(
    `  scenario:                   ${scenarioFile ?? '(默认 read → edit → final)'}\n`,
  )
}
