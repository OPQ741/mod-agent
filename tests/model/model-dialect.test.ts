/**
 * 参数方言测试（`src/model/dialect.ts`）。
 *
 * 这里守住的是"换一个后端不用改代码"这条承诺的两个半边：
 * - **预判**：o 系列 / gpt-5 直接发 `max_completion_tokens`，不发 `temperature`；
 * - **降级**：只有"参数不被支持"的 400 才重发，且每个参数只降一级、必然收敛。
 *
 * 反向用例同样重要：`max_tokens` 超限这类真实配置错误**不能**被当成方言问题
 * 重发，否则用户看到的是"重试了还是失败"，原因被藏起来。
 */

import { describe, expect, it, vi } from 'vitest'

import { degrade, initialDialect, unsupportedParam } from '../../src/model/providers/dialect'
import { OpenAICompatProvider } from '../../src/model/providers/openai-compat'
import { AppError } from '../../src/shared/errors'
import { findModelPreset, MODEL_PRESETS } from '../../src/model/presets'
import type { ModelRequest } from '../../src/model/types'

function badRequest(detail: string): AppError {
  return new AppError('MODEL_BAD_REQUEST', `Request rejected (HTTP 400): ${detail}`)
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function errorResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function baseRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: 'gpt-4.1',
    system: 'You are an agent',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    maxTokens: 8_192,
    temperature: 0,
    ...overrides,
  }
}

function bodiesOf(fetchImpl: ReturnType<typeof vi.fn>): Record<string, unknown>[] {
  return fetchImpl.mock.calls.map((call) => {
    const init = (call as unknown as [string, RequestInit])[1]
    const raw = init.body
    if (typeof raw !== 'string') throw new Error('请求体不是字符串，说明适配器没有 JSON.stringify')
    return JSON.parse(raw) as Record<string, unknown>
  })
}

describe('model/dialect: 预判', () => {
  it('推理模型族用 max_completion_tokens 且不发 temperature', () => {
    for (const model of ['o1', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5.1-codex']) {
      const dialect = initialDialect(model)
      expect(dialect.maxTokens).toBe('max_completion_tokens')
      expect(dialect.sendTemperature).toBe(false)
    }
  })

  it('普通模型照常发 max_tokens 与 temperature', () => {
    for (const model of ['gpt-4.1', 'deepseek-chat', 'qwen3-coder-plus', 'my-local-llama']) {
      const dialect = initialDialect(model)
      expect(dialect.maxTokens).toBe('max_tokens')
      expect(dialect.sendTemperature).toBe(true)
    }
  })
})

describe('model/dialect: 报错识别', () => {
  it('参数名 + 否定词才算"参数不被支持"', () => {
    expect(unsupportedParam(badRequest('Unrecognized request argument: max_tokens'))).toBe(
      'max_tokens',
    )
    expect(unsupportedParam(badRequest("Unsupported parameter: 'temperature'"))).toBe('temperature')
    expect(unsupportedParam(badRequest('Unknown parameter: stream_options.include_usage'))).toBe(
      'stream_options',
    )
    expect(unsupportedParam(badRequest('reasoning_effort is not supported for this model'))).toBe(
      'reasoning_effort',
    )
  })

  it('真实配置错误不降级：没有否定词就原样抛', () => {
    expect(unsupportedParam(badRequest('max_tokens is too large: 8192 > 4096'))).toBeUndefined()
    expect(unsupportedParam(badRequest('model gpt-4.1 does not exist'))).toBeUndefined()
    // 非 400 分类（鉴权/限流）一律不参与降级
    expect(
      unsupportedParam(new AppError('MODEL_AUTH_FAILED', 'unsupported max_tokens')),
    ).toBeUndefined()
    expect(unsupportedParam(new Error('unsupported max_tokens'))).toBeUndefined()
  })
})

describe('model/dialect: 降级单调且收敛', () => {
  it('max_tokens 一路退到 none 之后不再重试', () => {
    const start = initialDialect('gpt-4.1')
    const second = degrade(start, 'max_tokens')
    expect(second?.maxTokens).toBe('max_completion_tokens')
    const third = second ? degrade(second, 'max_tokens') : undefined
    expect(third?.maxTokens).toBe('none')
    expect(third ? degrade(third, 'max_tokens') : 'missing').toBeUndefined()
  })

  it('temperature / reasoning_effort 只降一次', () => {
    const start = initialDialect('gpt-4.1')
    const noTemp = degrade(start, 'temperature')
    expect(noTemp?.sendTemperature).toBe(false)
    expect(noTemp ? degrade(noTemp, 'temperature') : 'missing').toBeUndefined()

    const noEffort = degrade(start, 'reasoning_effort')
    expect(noEffort?.sendReasoningEffort).toBe(false)
    expect(noEffort ? degrade(noEffort, 'reasoning_effort') : 'missing').toBeUndefined()
  })
})

describe('model/openai-compat: 请求体按方言拼装', () => {
  it('推理模型：字段名换掉、temperature 不发，一次请求就成功', async () => {
    const fetchImpl = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }),
    )
    const provider = new OpenAICompatProvider({ baseUrl: 'https://api.test/v1', fetchImpl })
    await provider.generate(baseRequest({ model: 'o3-mini' }))

    const [body] = bodiesOf(fetchImpl)
    expect(body).toBeDefined()
    expect(body?.['max_completion_tokens']).toBe(8_192)
    expect(body).not.toHaveProperty('max_tokens')
    expect(body).not.toHaveProperty('temperature')
  })

  it('reasoning_effort 只在显式给了 effort 时才发', async () => {
    const fetchImpl = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} }),
    )
    const provider = new OpenAICompatProvider({ baseUrl: 'https://api.test/v1', fetchImpl })
    await provider.generate(baseRequest())
    await provider.generate(baseRequest({ effort: 'high' }))

    expect(bodiesOf(fetchImpl)[0]).not.toHaveProperty('reasoning_effort')
    expect(bodiesOf(fetchImpl)[1]?.['reasoning_effort']).toBe('high')
  })

  it('400 说 max_tokens 不被识别时自动改用 max_completion_tokens 重发', async () => {
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      if (call === 1)
        return errorResponse(400, { error: 'Unrecognized request argument supplied: max_tokens' })
      return okResponse({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: {},
      })
    })
    const provider = new OpenAICompatProvider({ baseUrl: 'https://api.test/v1', fetchImpl })
    const response = await provider.generate(baseRequest())
    expect(response.text).toBe('ok')

    const bodies = bodiesOf(fetchImpl)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.['max_tokens']).toBe(8_192)
    expect(bodies[1]?.['max_completion_tokens']).toBe(8_192)
    expect(bodies[1]).not.toHaveProperty('max_tokens')
    // 降级结论被记住：下一个请求不再试探
    expect(provider.dialectFor('gpt-4.1').maxTokens).toBe('max_completion_tokens')
  })

  it('temperature 被拒时降级并重发，别的字段不动', async () => {
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      if (call === 1)
        return errorResponse(400, { error: "Unsupported value: 'temperature' does not support 0" })
      return okResponse({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: {},
      })
    })
    const provider = new OpenAICompatProvider({ baseUrl: 'https://api.test/v1', fetchImpl })
    await provider.generate(baseRequest())

    const bodies = bodiesOf(fetchImpl)
    expect(bodies[0]).toHaveProperty('temperature')
    expect(bodies[1]).not.toHaveProperty('temperature')
    expect(bodies[1]?.['max_tokens']).toBe(8_192)
  })

  it('与方言无关的 400 只发一次请求，原错误抛出', async () => {
    const fetchImpl = vi.fn(async () =>
      errorResponse(400, { error: 'max_tokens is too large: 8192 > 4096' }),
    )
    const provider = new OpenAICompatProvider({ baseUrl: 'https://api.test/v1', fetchImpl })
    await expect(provider.generate(baseRequest())).rejects.toMatchObject({
      code: 'MODEL_BAD_REQUEST',
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('model/presets: 内置服务商预设', () => {
  it('常用后端都在表里，且 id 唯一', () => {
    const ids = MODEL_PRESETS.map((preset) => preset.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ['anthropic', 'openai', 'deepseek', 'qwen', 'gemini', 'ollama']) {
      expect(ids).toContain(id)
    }
  })

  it('预设不编价格，只给窗口；鉴权风格与端口要和后端匹配', () => {
    for (const preset of MODEL_PRESETS) {
      expect(preset).not.toHaveProperty('pricing')
      expect(preset.baseUrl.startsWith('https://') || preset.allowPrivateNetwork).toBe(true)
    }
    expect(findModelPreset('OLLAMA')?.authStyle).toBe('none')
    expect(findModelPreset('ollama')?.authRequired).toBe(false)
    expect(findModelPreset('anthropic')?.authStyle).toBe('x-api-key')
    expect(findModelPreset('azure')).toBeUndefined()
  })
})
