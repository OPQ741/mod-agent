import { describe, expect, it } from 'vitest'

import { AnthropicProvider, parseAnthropicResponse } from '../../src/model/providers/anthropic'
import {
  OpenAICompatProvider,
  parseOpenAIResponse,
} from '../../src/model/providers/openai-compat'
import type { ModelRequest, ModelStreamChunk } from '../../src/model/types'

const request: ModelRequest = {
  model: 'test-model',
  messages: [{ role: 'user', content: 'inspect two files' }],
  tools: [
    { name: 'repo.read_file', description: 'read', inputSchema: { type: 'object' } },
    { name: 'repo.search_text', description: 'search', inputSchema: { type: 'object' } },
  ],
}

function sseResponse(blocks: readonly string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const block of blocks) controller.enqueue(encoder.encode(block))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function openAIEvent(data: unknown): string {
  return `data: ${JSON.stringify(data)}\\n\\n`
}

function anthropicEvent(event: string, data: unknown): string {
  return `event: ${event}\\ndata: ${JSON.stringify(data)}\\n\\n`
}

const openAINonStream = {
  id: 'chatcmpl-parallel',
  model: 'gpt-test',
  choices: [
    {
      message: {
        content: null,
        tool_calls: [
          {
            id: 'call_read',
            type: 'function',
            function: { name: 'repo.read_file', arguments: '{"path":"a.ts"}' },
          },
          {
            id: 'call_search',
            type: 'function',
            function: { name: 'repo.search_text', arguments: '{"query":"TODO"}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
}

const anthropicNonStream = {
  id: 'msg-parallel',
  model: 'claude-test',
  content: [
    { type: 'tool_use', id: 'tool_read', name: 'repo.read_file', input: { path: 'a.ts' } },
    { type: 'tool_use', id: 'tool_search', name: 'repo.search_text', input: { query: 'TODO' } },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 10, output_tokens: 8 },
}

describe('provider conformance · parallel tool calls', () => {
  it('OpenAI-compatible streaming preserves both tool indexes and matches non-stream parsing', async () => {
    const provider = new OpenAICompatProvider({
      baseUrl: 'https://example.test/v1',
      apiKey: 'test-key',
      fetchImpl: (async () =>
        sseResponse([
          openAIEvent({
            id: 'chatcmpl-parallel',
            model: 'gpt-test',
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_read',
                      type: 'function',
                      function: { name: 'repo.read_file', arguments: '{"pa' },
                    },
                    {
                      index: 1,
                      id: 'call_search',
                      type: 'function',
                      function: { name: 'repo.search_text', arguments: '{"qu' },
                    },
                  ],
                },
              },
            ],
          }),
          openAIEvent({
            id: 'chatcmpl-parallel',
            model: 'gpt-test',
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: 'th":"a.ts"}' } },
                    { index: 1, function: { arguments: 'ery":"TODO"}' } },
                  ],
                },
              },
            ],
          }),
          openAIEvent({
            id: 'chatcmpl-parallel',
            model: 'gpt-test',
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          }),
          openAIEvent({
            id: 'chatcmpl-parallel',
            model: 'gpt-test',
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          }),
          'data: [DONE]\\n\\n',
        ])) as unknown as typeof fetch,
    })

    const chunks: ModelStreamChunk[] = []
    for await (const chunk of provider.generateStream(request)) chunks.push(chunk)
    const end = chunks.at(-1)
    if (end?.type !== 'end') throw new Error('OpenAI stream did not end')

    expect(end.response).toEqual(parseOpenAIResponse(openAINonStream, 'test-model'))
    expect(end.response.toolCalls).toEqual([
      { id: 'call_read', name: 'repo.read_file', args: { path: 'a.ts' } },
      { id: 'call_search', name: 'repo.search_text', args: { query: 'TODO' } },
    ])
  })

  it('Anthropic streaming preserves parallel content-block indexes and matches non-stream parsing', async () => {
    const provider = new AnthropicProvider({
      apiKey: 'test-key',
      fetchImpl: (async () =>
        sseResponse([
          anthropicEvent('message_start', {
            type: 'message_start',
            message: { id: 'msg-parallel', model: 'claude-test', usage: { input_tokens: 10 } },
          }),
          anthropicEvent('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'tool_read',
              name: 'repo.read_file',
              input: {},
            },
          }),
          anthropicEvent('content_block_start', {
            type: 'content_block_start',
            index: 1,
            content_block: {
              type: 'tool_use',
              id: 'tool_search',
              name: 'repo.search_text',
              input: {},
            },
          }),
          anthropicEvent('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' },
          }),
          anthropicEvent('content_block_delta', {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"query":"TODO"}' },
          }),
          anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
          anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 1 }),
          anthropicEvent('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 8 },
          }),
          anthropicEvent('message_stop', { type: 'message_stop' }),
        ])) as unknown as typeof fetch,
    })

    const chunks: ModelStreamChunk[] = []
    for await (const chunk of provider.generateStream(request)) chunks.push(chunk)
    const end = chunks.at(-1)
    if (end?.type !== 'end') throw new Error('Anthropic stream did not end')

    expect(end.response).toEqual(parseAnthropicResponse(anthropicNonStream, 'test-model'))
    expect(end.response.toolCalls).toEqual([
      { id: 'tool_read', name: 'repo.read_file', args: { path: 'a.ts' } },
      { id: 'tool_search', name: 'repo.search_text', args: { query: 'TODO' } },
    ])
  })
})
