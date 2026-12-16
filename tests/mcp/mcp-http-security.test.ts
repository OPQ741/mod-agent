import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'

import {
  isRestrictedMcpAddress,
  getMcpHttp,
  postMcpHttp,
  resolveMcpHttpTarget,
} from '../../src/mcp/http-security'

describe('MCP HTTP outbound target security', () => {
  it('only accepts absolute HTTP(S) endpoints without embedded credentials or fragments', async () => {
    await expect(resolveMcpHttpTarget('file:///etc/passwd')).rejects.toThrow(/http or https/)
    await expect(resolveMcpHttpTarget('ftp://example.com/mcp')).rejects.toThrow(/http or https/)
    await expect(resolveMcpHttpTarget('https://user:pass@example.com/mcp')).rejects.toThrow(
      /URL credentials/,
    )
    await expect(resolveMcpHttpTarget('https://example.com/mcp#fragment')).rejects.toThrow(
      /fragment/,
    )
  })

  it('rejects loopback, private, link-local, reserved and mapped addresses by default', async () => {
    for (const [address, family] of [
      ['127.0.0.1', 4],
      ['10.1.2.3', 4],
      ['172.16.0.1', 4],
      ['192.168.1.10', 4],
      ['169.254.169.254', 4],
      ['::1', 6],
      ['fc00::1', 6],
      ['fe80::1', 6],
      ['::ffff:127.0.0.1', 6],
    ] as const) {
      expect(isRestrictedMcpAddress(address, family)).toBe(true)
      await expect(
        resolveMcpHttpTarget(`https://${family === 6 ? '[' + address + ']' : address}/mcp`),
      ).rejects.toThrow(/private, link-local, or reserved/)
    }
  })

  it('allows private endpoints only when allowPrivateNetwork is explicitly enabled', async () => {
    const target = await resolveMcpHttpTarget('http://127.0.0.1:43123/mcp', true)
    expect(target.url.hostname).toBe('127.0.0.1')
    expect(target.addresses).toEqual([{ address: '127.0.0.1', family: 4 }])
  })

  it('does not allow private-network opt-in to reach multicast or reserved targets', async () => {
    await expect(resolveMcpHttpTarget('http://224.0.0.1/mcp', true)).rejects.toThrow(
      /private, link-local, or reserved/,
    )
    await expect(resolveMcpHttpTarget('https://192.0.2.10/mcp', true)).rejects.toThrow(
      /private, link-local, or reserved/,
    )
  })

  it('rejects a DNS answer set if any returned address is private', async () => {
    const resolver = async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.8', family: 4 },
    ]
    await expect(
      resolveMcpHttpTarget('https://mcp.example.test/rpc', false, resolver),
    ).rejects.toThrow(/private, link-local, or reserved/)
  })

  it('returns the complete validated DNS answer set for connection pinning', async () => {
    const resolver = async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]
    const target = await resolveMcpHttpTarget('https://mcp.example.test/rpc', false, resolver)
    expect(target.addresses).toEqual([
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ])
  })

  it('GET also validates and pins DNS; private model endpoints require explicit opt-in', async () => {
    let requests = 0
    const server = createServer((_req, res) => {
      requests += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'local-model' }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as AddressInfo).port
    const endpoint = `http://127.0.0.1:${port}/v1/models`
    try {
      await expect(getMcpHttp(endpoint, {}, AbortSignal.timeout(2_000))).rejects.toThrow(
        /private, link-local, or reserved/,
      )
      expect(requests).toBe(0)
      const response = await getMcpHttp(endpoint, {}, AbortSignal.timeout(2_000), true)
      expect(response.ok).toBe(true)
      const body = JSON.parse(response.text) as { data: Array<{ id: string }> }
      expect(body.data[0]?.id).toBe('local-model')
      expect(requests).toBe(1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('aborts a response after the 4 MiB body limit instead of buffering it all', async () => {
    const server = createServer((_req, res) => {
      const body = Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)
      res.writeHead(200, {
        'content-type': 'text/plain',
        'content-length': String(body.byteLength),
      })
      res.end(body)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as AddressInfo).port

    try {
      await expect(
        postMcpHttp(
          `http://127.0.0.1:${port}/mcp`,
          { 'content-type': 'application/json' },
          '{}',
          new AbortController().signal,
          true,
        ),
      ).rejects.toThrow(/response exceeded the 4194304-byte limit/)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('does not follow HTTP redirects to a second endpoint', async () => {
    let redirectedRequests = 0
    const destination = createServer((_req, res) => {
      redirectedRequests += 1
      res.writeHead(200).end('unexpected')
    })
    destination.listen(0, '127.0.0.1')
    await once(destination, 'listening')
    const destinationPort = (destination.address() as AddressInfo).port

    const origin = createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${destinationPort}/metadata` })
      res.end('redirect')
    })
    origin.listen(0, '127.0.0.1')
    await once(origin, 'listening')
    const originPort = (origin.address() as AddressInfo).port

    try {
      const response = await postMcpHttp(
        `http://127.0.0.1:${originPort}/mcp`,
        { 'content-type': 'application/json' },
        '{}',
        new AbortController().signal,
        true,
      )
      expect(response.status).toBe(302)
      expect(response.ok).toBe(false)
      expect(redirectedRequests).toBe(0)
    } finally {
      await new Promise<void>((resolve) => origin.close(() => resolve()))
      await new Promise<void>((resolve) => destination.close(() => resolve()))
    }
  })
})
