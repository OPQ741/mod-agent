/**
 * 模型层 ↔ 官方 Anthropic SDK 的协议契约测试。
 *
 * 官方 SDK 只作为**测试对端**（devDependency）出现在这里：AGENTS.md 的硬约束是
 * "核心模块不得直接 import 具体模型 SDK"，生产请求继续由自研 `AnthropicProvider`
 * 发出。SDK 的作用是"用 Anthropic 自己发布的类型/序列化器构造一份请求体"，
 * 再和我们拼出来的 JSON 逐字段对比 —— 字段改名、`input_schema` 大小写、
 * `tool_use_id` 拼错这类问题会在升级 SDK 的 PR 里直接失败，而不是等线上 400。
 *
 * 手法与 `tests/fixtures/mcp-sdk-*.mjs` 一致：SDK 接受 `fetch` 注入点，
 * 请求在进程内被截获，不触碰网络。
 */

import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import { describe, expect, it } from 'vitest'

import { AnthropicProvider } from '../../src/model/providers/anthropic'
import type { ModelRequest } from '../../src/model/types'

const BASE_URL = 'http://127.0.0.1:1'

const MESSAGE_RESPONSE = {
  id: 'msg_contract',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
}

interface Captured {
  url: string
  headers: Headers
  body: Record<string, unknown>
}

/** SDK 的 `fetch` 注入点类型（去掉可选的 undefined，便于直接传给 provider）。 */
type FetchImpl = NonNullable<ClientOptions['fetch']>

/** 把 SDK / provider 的请求截下来；响应只是让调用方拿到一个合法的 200。 */
function recorder(streaming = false): { calls: Captured[]; fetchImpl: FetchImpl } {
  const calls: Captured[] = []
  const fetchImpl: FetchImpl = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    calls.push({
      url: request.url,
      headers: request.headers,
      body: JSON.parse(await request.text()) as Record<string, unknown>,
    })
    return streaming
      ? new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : new Response(JSON.stringify(MESSAGE_RESPONSE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
  }
  return { calls, fetchImpl }
}

function officialClient(fetchImpl: FetchImpl): Anthropic {
  // maxRetries: 0 —— 契约测试只关心第一次请求的形状，重试只会放大噪声
  return new Anthropic({ apiKey: 'test-key', baseURL: BASE_URL, fetch: fetchImpl, maxRetries: 0 })
}

function ourProvider(fetchImpl: FetchImpl, promptCache?: boolean): AnthropicProvider {
  return new AnthropicProvider({
    apiKey: 'test-key',
    baseUrl: BASE_URL,
    fetchImpl,
    ...(promptCache === undefined ? {} : { promptCache }),
  })
}

const READ_TOOL = {
  name: 'repo.read',
  description: 'Read a file',
  inputSchema: {
    type: 'object' as const,
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
}

const STAGE_TOOL = {
  name: 'repo.git_stage',
  description: 'Stage files',
  inputSchema: {
    type: 'object' as const,
    properties: { files: { type: 'array', items: { type: 'string' } } },
    required: ['files'],
  },
}

describe('Anthropic 协议契约（与官方 SDK 对拍）', () => {
  it('非流式请求体与官方 SDK 完全一致（含 tool_use / tool_result 配对）', async () => {
    const request: ModelRequest = {
      model: 'claude-sonnet-4-5',
      maxTokens: 1024,
      system: 'You are a contract test.',
      messages: [
        { role: 'user', content: 'read the readme' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_01', name: 'repo.read', input: { path: 'README.md' } },
          ],
        },
        { role: 'tool', toolCallId: 'toolu_01', content: 'hello' },
        { role: 'assistant', content: 'done' },
      ],
      tools: [READ_TOOL],
    }

    const sdkRecorder = recorder()
    await officialClient(sdkRecorder.fetchImpl).messages.create({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      system: 'You are a contract test.',
      messages: [
        { role: 'user', content: 'read the readme' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_01', name: 'repo.read', input: { path: 'README.md' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'hello' }],
        },
        { role: 'assistant', content: 'done' },
      ],
      tools: [
        {
          name: READ_TOOL.name,
          description: READ_TOOL.description,
          input_schema: READ_TOOL.inputSchema,
        },
      ],
    })

    const ourRecorder = recorder()
    await ourProvider(ourRecorder.fetchImpl, false).generate(request)

    const sdkCall = sdkRecorder.calls[0]
    const ourCall = ourRecorder.calls[0]
    expect(sdkCall).toBeDefined()
    expect(ourCall).toBeDefined()
    expect(ourCall?.body).toEqual(sdkCall?.body)

    // 端点与公共头：路径必须一致，版本头必须是合法的日期形态。
    expect(ourCall?.url).toBe(sdkCall?.url)
    expect(ourCall?.url).toBe(`${BASE_URL}/v1/messages`)
    expect(ourCall?.headers.get('content-type')).toBe('application/json')
    expect(sdkCall?.headers.get('content-type')).toBe('application/json')
    expect(ourCall?.headers.get('anthropic-version')).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
    expect(sdkCall?.headers.get('anthropic-version')).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
    // 认证形式不同：官方 SDK 用 `Authorization: Bearer`，自研适配器沿用
    // `x-api-key`（Anthropic 两种都接受，代理网关通常只透传后者）。
    expect(ourCall?.headers.get('x-api-key')).toBe('test-key')
  })

  it('显式缓存断点的位置与形状和官方 SDK 一致', async () => {
    const request: ModelRequest = {
      model: 'claude-sonnet-4-5',
      maxTokens: 512,
      system: 'cache me',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [READ_TOOL, STAGE_TOOL],
      cacheToolBreakpoint: 2,
    }

    const sdkRecorder = recorder()
    await officialClient(sdkRecorder.fetchImpl).messages.create({
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      system: 'cache me',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
        },
      ],
      tools: [
        {
          name: READ_TOOL.name,
          description: READ_TOOL.description,
          input_schema: READ_TOOL.inputSchema,
        },
        {
          name: STAGE_TOOL.name,
          description: STAGE_TOOL.description,
          input_schema: STAGE_TOOL.inputSchema,
          cache_control: { type: 'ephemeral' },
        },
      ],
    })

    const ourRecorder = recorder()
    await ourProvider(ourRecorder.fetchImpl).generate(request)

    const ourBody = ourRecorder.calls[0]?.body
    expect(ourBody).toEqual(sdkRecorder.calls[0]?.body)
    // 断点只打在两处：最后一条被选中的工具 + 最后一条消息的最后一个可缓存块。
    const tools = ourBody?.tools as Array<Record<string, unknown>> | undefined
    expect(tools?.[1]?.cache_control).toEqual({ type: 'ephemeral' })
    expect(tools?.[0]?.cache_control).toBeUndefined()
  })

  it('流式请求只比非流式多一个 stream:true', async () => {
    const request: ModelRequest = {
      model: 'claude-sonnet-4-5',
      maxTokens: 256,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [READ_TOOL],
    }

    const sdkRecorder = recorder(true)
    await officialClient(sdkRecorder.fetchImpl).messages.create({
      model: 'claude-sonnet-4-5',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          name: READ_TOOL.name,
          description: READ_TOOL.description,
          input_schema: READ_TOOL.inputSchema,
        },
      ],
      stream: true,
    })

    const ourRecorder = recorder(true)
    const generator = ourProvider(ourRecorder.fetchImpl, false).generateStream(request)
    await generator.next().catch(() => undefined)

    const sdkBody = sdkRecorder.calls[0]?.body
    const ourBody = ourRecorder.calls[0]?.body
    expect(sdkBody?.stream).toBe(true)
    expect(ourBody).toEqual(sdkBody)
  })
})
