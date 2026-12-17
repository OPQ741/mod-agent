/**
 * 模型端点的传输层：鉴权风格、附加头、附加 query（shared/transport.ts）。
 *
 * 这一层的价值全在"配不配得上"：一个 `api-key` 头写错，或者 Azure 少了
 * `api-version`，表现都是 401/400 —— 与"Key 填错了"难以区分。所以断言分三段：
 * schema 挡住危险配置、解析期展开 `${ENV}`、真正发请求时头与 query 落在正确位置。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  appendQuery,
  buildAuthHeader,
  defaultAuthStyle,
  looksLikeSecret,
  resolveTransport,
} from '../../src/shared/transport'
import { ModelProfileSchema } from '../../src/model/profiles'
import { AnthropicProvider } from '../../src/model/providers/anthropic'
import { OpenAICompatProvider } from '../../src/model/providers/openai-compat'
import { loadModelProfiles, loadSettings, saveUserSettings } from '../../src/config/settings'
import { registerModelCommands } from '../../src/cli/models-command'
import { createMemoryIo } from '../../src/cli/io'
import { createTempWorkspace, type TempWorkspace } from '../helpers'
import type { ModelRequest } from '../../src/model/types'

const baseProfile = {
  provider: 'openai-compat',
  model: 'gpt-4o',
  baseUrl: 'https://res.openai.azure.com/openai/deployments/prod',
} as const

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const openAiBody = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }
const anthropicBody = {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
}

function request(): ModelRequest {
  return { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }], tools: [] }
}

describe('transport schema', () => {
  it('接受 Azure 形态：api-key 鉴权 + api-version query', () => {
    const parsed = ModelProfileSchema.safeParse({
      ...baseProfile,
      authStyle: 'api-key',
      extraQuery: { 'api-version': '2024-10-21' },
    })
    expect(parsed.success).toBe(true)
  })

  it('拒绝把明文凭证写进档案，只接受 ${ENV} 占位', () => {
    const literal = ModelProfileSchema.safeParse({
      ...baseProfile,
      extraHeaders: { 'x-api-token': 'sk-live-1234567890abcdef' },
    })
    expect(literal.success).toBe(false)

    const longToken = ModelProfileSchema.safeParse({
      ...baseProfile,
      extraHeaders: { 'x-api-token': 'a'.repeat(40) },
    })
    expect(longToken.success).toBe(false)

    const placeholder = ModelProfileSchema.safeParse({
      ...baseProfile,
      extraHeaders: { 'x-api-token': '${AZURE_GATEWAY_TOKEN}' },
    })
    expect(placeholder.success).toBe(true)
  })

  it('拒绝覆盖适配器管理的头，并给出改 authStyle 的指引', () => {
    const parsed = ModelProfileSchema.safeParse({
      ...baseProfile,
      extraHeaders: { Authorization: 'Bearer whatever' },
    })
    expect(parsed.success).toBe(false)
    const message = parsed.success ? '' : parsed.error.issues.map((i) => i.message).join(' ')
    expect(message).toContain('authStyle')
  })

  it('拒绝非法头名与非法 query 名', () => {
    expect(
      ModelProfileSchema.safeParse({ ...baseProfile, extraHeaders: { 'x tenant': 'acme' } })
        .success,
    ).toBe(false)
    expect(
      ModelProfileSchema.safeParse({ ...baseProfile, extraQuery: { 'api version': '1' } }).success,
    ).toBe(false)
  })

  it('baseUrl 仍然禁止 query —— 版本参数必须走 extraQuery', () => {
    expect(
      ModelProfileSchema.safeParse({ ...baseProfile, baseUrl: `${baseProfile.baseUrl}?x=1` })
        .success,
    ).toBe(false)
  })

  it('识别常见凭证前缀与高熵串', () => {
    expect(looksLikeSecret('sk-abc')).toBe(true)
    expect(looksLikeSecret('ghp_abcdefghijklmnop')).toBe(true)
    expect(looksLikeSecret('AIzaSyA1234567890abcdefg')).toBe(true)
    expect(looksLikeSecret('a'.repeat(40))).toBe(true)
    expect(looksLikeSecret('acme-tenant')).toBe(false)
    expect(looksLikeSecret('2024-10-21')).toBe(false)
  })
})

describe('transport 解析', () => {
  it('按协议取默认鉴权风格', () => {
    expect(defaultAuthStyle('anthropic')).toBe('x-api-key')
    expect(defaultAuthStyle('openai-compat')).toBe('bearer')
    expect(resolveTransport({}, {}, 'anthropic').authStyle).toBe('x-api-key')
  })

  it('展开 ${ENV} 占位', () => {
    const transport = resolveTransport(
      { extraHeaders: { 'x-tenant-id': '${TENANT}' }, extraQuery: { 'api-version': 'v1' } },
      { TENANT: 'acme' },
      'openai-compat',
    )
    expect(transport.headers).toEqual({ 'x-tenant-id': 'acme' })
    expect(transport.query).toEqual({ 'api-version': 'v1' })
  })

  it('缺环境变量立刻报错，而不是发一个空头', () => {
    expect(() =>
      resolveTransport({ extraHeaders: { 'x-tenant-id': '${MISSING}' } }, {}, 'openai-compat'),
    ).toThrow(/MISSING/)
  })

  it('鉴权头按风格生成，none 不生成', () => {
    expect(buildAuthHeader('bearer', 'k')).toEqual({ authorization: 'Bearer k' })
    expect(buildAuthHeader('x-api-key', 'k')).toEqual({ 'x-api-key': 'k' })
    expect(buildAuthHeader('api-key', 'k')).toEqual({ 'api-key': 'k' })
    expect(buildAuthHeader('none', 'k')).toEqual({})
    expect(buildAuthHeader('bearer', undefined)).toEqual({})
  })

  it('query 用 URL 编码合并，不靠字符串拼接', () => {
    expect(appendQuery('https://x/v1/chat', {})).toBe('https://x/v1/chat')
    expect(appendQuery('https://x/v1/chat', { 'api-version': '2024-10-21 a' })).toBe(
      'https://x/v1/chat?api-version=2024-10-21+a',
    )
  })
})

describe('适配器把传输落到请求上', () => {
  it('Azure 形态：api-key 头 + api-version query，且不发 Authorization', async () => {
    const fetchImpl = vi.fn(async () => okResponse(openAiBody))
    const provider = new OpenAICompatProvider({
      baseUrl: baseProfile.baseUrl,
      apiKey: 'azure-key',
      authStyle: 'api-key',
      extraHeaders: { 'x-tenant-id': 'acme' },
      query: { 'api-version': '2024-10-21' },
      fetchImpl,
    })
    await provider.generate(request())

    const call = fetchImpl.mock.calls[0] as unknown as [string, RequestInit] | undefined
    const url = call?.[0] ?? ''
    expect(url).toContain('/openai/deployments/prod/chat/completions')
    expect(url).toContain('api-version=2024-10-21')
    const headers = (call?.[1].headers ?? {}) as Record<string, string>
    expect(headers['api-key']).toBe('azure-key')
    expect(headers.authorization).toBeUndefined()
    expect(headers['x-tenant-id']).toBe('acme')
  })

  it('Anthropic 走企业网关：bearer 风格 + 附加头，不再发 x-api-key', async () => {
    const fetchImpl = vi.fn(async () => okResponse(anthropicBody))
    const provider = new AnthropicProvider({
      apiKey: 'gateway-token',
      authStyle: 'bearer',
      extraHeaders: { 'x-tenant-id': 'acme' },
      fetchImpl,
    })
    await provider.generate(request())

    const call = fetchImpl.mock.calls[0] as unknown as [string, RequestInit] | undefined
    const headers = (call?.[1].headers ?? {}) as Record<string, string>
    expect(headers.authorization).toBe('Bearer gateway-token')
    expect(headers['x-api-key']).toBeUndefined()
    expect(headers['anthropic-version']).toBe('2023-06-01')
    expect(headers['x-tenant-id']).toBe('acme')
  })

  it('authStyle=none 的匿名网关不再要求 Key', async () => {
    const fetchImpl = vi.fn(async () => okResponse(anthropicBody))
    const provider = new AnthropicProvider({ authStyle: 'none', fetchImpl })
    await expect(provider.generate(request())).resolves.toMatchObject({ text: 'ok' })
    const call = fetchImpl.mock.calls[0] as unknown as [string, RequestInit] | undefined
    const headers = (call?.[1].headers ?? {}) as Record<string, string>
    expect(headers.authorization).toBeUndefined()
    expect(headers['x-api-key']).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ *
 * CLI：档案能存下来，启用时能写进 settings，切走时能清干净
 * ------------------------------------------------------------------ */

let home: TempWorkspace

beforeEach(async () => {
  home = await createTempWorkspace('mod-transport-')
})

afterEach(async () => {
  await home.cleanup()
})

async function run(args: string[]) {
  const exitCodes: number[] = []
  const io = createMemoryIo({ isTty: false })
  const program = new Command()
  registerModelCommands(program, {
    io,
    env: { TENANT_ID: 'acme' },
    homeDir: home.root,
    setExitCode: (code) => exitCodes.push(code),
  })
  await program.parseAsync(['node', 'mod', ...args])
  return { io, exitCodes }
}

describe('models 命令的传输参数', () => {
  it('--auth-style/--header/--query 写进档案', async () => {
    const { io, exitCodes } = await run([
      'models',
      'add',
      '--id',
      'azure',
      '--provider',
      'openai-compat',
      '--model',
      'gpt-4o',
      '--base-url',
      baseProfile.baseUrl,
      '--auth',
      'required',
      '--auth-style',
      'api-key',
      '--header',
      'x-tenant-id=${TENANT_ID}',
      '--query',
      'api-version=2024-10-21',
    ])
    expect(exitCodes).toEqual([])
    expect(io.stdoutText()).toContain('已保存模型档案 azure')

    const file = await loadModelProfiles(home.root)
    expect(file.profiles.azure).toMatchObject({
      authStyle: 'api-key',
      extraHeaders: { 'x-tenant-id': '${TENANT_ID}' },
      extraQuery: { 'api-version': '2024-10-21' },
    })
  })

  it('拒绝明文凭证与非法 --auth-style', async () => {
    const literal = await run([
      'models',
      'add',
      '--id',
      'bad',
      '--provider',
      'openai-compat',
      '--model',
      'gpt-4o',
      '--base-url',
      'https://gw.example.com',
      '--header',
      'x-api-token=sk-live-1234567890',
    ])
    expect(literal.exitCodes).toEqual([1])
    expect(literal.io.stderrText()).toContain('疑似凭证')

    const style = await run([
      'models',
      'add',
      '--id',
      'bad2',
      '--provider',
      'openai-compat',
      '--model',
      'gpt-4o',
      '--base-url',
      'https://gw.example.com',
      '--auth-style',
      'sigv4',
    ])
    expect(style.exitCodes).toEqual([1])
    expect(style.io.stderrText()).toContain('--auth-style 非法')
  })

  it('mod models use 把传输写进 settings，并清掉上一个档案的残留', async () => {
    // 先模拟"上一个档案是 Azure"：settings 里已有 api-key 风格与 api-version
    await saveUserSettings(
      {
        provider: 'openai-compat',
        model: 'gpt-4o',
        baseUrl: baseProfile.baseUrl,
        authStyle: 'api-key',
        extraQuery: { 'api-version': '2024-10-21' },
      },
      home.root,
    )
    await run([
      'models',
      'add',
      '--id',
      'plain',
      '--provider',
      'openai-compat',
      '--model',
      'gpt-4o-mini',
      '--base-url',
      'https://api.openai.com/v1',
      '--auth',
      'required',
    ])

    const use = await run(['models', 'use', 'plain'])
    expect(use.exitCodes).toEqual([])

    const raw = JSON.parse(
      await fs.readFile(path.join(home.root, '.mod', 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    // 只落盘 activeProfile 指针，不再把上一档案的连接/传输字段复制到顶层
    expect(raw.activeProfile).toBe('plain')
    expect('authStyle' in raw).toBe(false)
    expect('extraQuery' in raw).toBe(false)
    expect('extraHeaders' in raw).toBe(false)
    expect('provider' in raw).toBe(false)

    const loaded = await loadSettings({ cwd: home.root, homeDir: home.root })
    expect(loaded.settings.authStyle).toBe('bearer')
    expect(loaded.settings.extraQuery).toBeUndefined()
    expect(loaded.settings.extraHeaders).toBeUndefined()
  })
})
