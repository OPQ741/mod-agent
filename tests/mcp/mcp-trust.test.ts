/**
 * MCP 启动信任：存储边界 + 启动请求脱敏。
 *
 * 信任存储是"工作区配置不能直接换来一次进程启动"这条边界的落点，
 * 所以这里重点不在 happy path（mcp.test.ts 已覆盖），而在：
 * 损坏 / 被篡改 / 超限 / 符号链接的存储文件必须**拒绝**而不是降级，
 * 启动请求里的命令行与 URL 不能把密钥带进上下文。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, beforeEach, afterEach } from 'vitest'

import { createMcpServerStartupRequest, fingerprintMcpServer } from '../../src/mcp/trust'
import { TrustStore } from '../../src/config/trust-store'
import { createTempWorkspace, type TempWorkspace } from '../helpers'

let ws: TempWorkspace
let home: string
let trustFile: string
let store: TrustStore

const FINGERPRINT = 'a'.repeat(64)

beforeEach(async () => {
  ws = await createTempWorkspace('mod-mcp-trust-')
  home = ws.abs('home')
  await fs.mkdir(home, { recursive: true })
  trustFile = path.join(home, '.mod', 'settings.json')
  store = new TrustStore(home)
})

afterEach(async () => {
  await ws.cleanup()
})

async function seed(value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(trustFile), { recursive: true })
  const text =
    typeof value === 'string'
      ? value
      : JSON.stringify(
          value !== null && typeof value === 'object' && 'trust' in value
            ? value
            : { trust: value },
        )
  await fs.writeFile(trustFile, text, 'utf8')
}

describe('TrustStore · 损坏与篡改的存储文件一律拒绝', () => {
  it('非法 JSON：报出解析失败，而不是当成空存储', async () => {
    await seed('{not json')
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/invalid JSON/u)
  })

  it('trust 字段不是对象时拒绝（未来格式不能按旧语义读取）', async () => {
    await seed({ trust: [] })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(
      /unsupported or invalid format/u,
    )
    await seed({ trust: { workspaces: [], entries: [] }, model: 'keep-me' })
    await expect(store.isWorkspaceTrusted(ws.root)).resolves.toBe(false)
  })

  it('entries 不是数组、workspaces 不是数组都算格式损坏', async () => {
    await seed({ workspaces: [], entries: {} })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(
      /unsupported or invalid format/u,
    )

    await seed({ workspaces: 'x', entries: [] })
    // 外层格式校验先拦下；parseWorkspaceList 只面对 undefined 或已校验的数组
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(
      /unsupported or invalid format/u,
    )
  })

  it('workspaces 里混入非字符串 / 空串时拒绝', async () => {
    await seed({ workspaces: [123], entries: [] })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/invalid workspace entry/u)

    await seed({ workspaces: [''], entries: [] })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/invalid workspace entry/u)
  })

  it('entries 的字段缺失或指纹格式不对时拒绝', async () => {
    await seed({
      workspaces: [],
      entries: [{ workspaceRoot: ws.root, serverName: 'x', fingerprint: 'short' }],
    })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/invalid MCP entry/u)

    await seed({
      workspaces: [],
      entries: [{ workspaceRoot: '', serverName: 'x', fingerprint: FINGERPRINT }],
    })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/invalid MCP entry/u)
  })

  it('workspaces 重复项去重后仍可命中（重复不是损坏）', async () => {
    const canonical = await fs.realpath(ws.root)
    await seed({ workspaces: [canonical, canonical], entries: [] })
    await expect(store.isWorkspaceTrusted(ws.root)).resolves.toBe(true)
  })

  it('条目总数超过上限时整份拒绝，而不是只读前 10000 条', async () => {
    await seed({
      workspaces: [],
      entries: Array.from({ length: 10_001 }, () => ({
        workspaceRoot: '/x',
        serverName: 's',
        fingerprint: FINGERPRINT,
      })),
    })
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/exceeds 10000 entries/u)
  })

  it('存储文件超过 2MB 时拒绝读取（先看大小，不先读进内存）', async () => {
    await seed('x'.repeat(2 * 1024 * 1024 + 1))
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/exceeds 2097152 bytes/u)
  })

  it('信任文件被换成符号链接时拒绝（O_NOFOLLOW，仅 POSIX）', async () => {
    if (process.platform === 'win32') return
    await fs.mkdir(path.dirname(trustFile), { recursive: true })
    await fs.writeFile(
      ws.abs('real-trust.json'),
      JSON.stringify({ trust: { workspaces: [], entries: [] } }),
    )
    await fs.symlink(ws.abs('real-trust.json'), trustFile)
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/not a symlink|regular file/u)
  })

  it('.mod 目录被换成符号链接时拒绝整个信任目录（仅 POSIX）', async () => {
    if (process.platform === 'win32') return
    const elsewhere = ws.abs('elsewhere')
    await fs.mkdir(elsewhere, { recursive: true })
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.rmdir(path.join(home, '.mod'))
    await fs.symlink(elsewhere, path.join(home, '.mod'))
    await expect(store.isWorkspaceTrusted(ws.root)).rejects.toThrow(/not a symlink|real directory/u)
  })
})

describe('TrustStore · 工作区信任生命周期', () => {
  it('首次信任落盘为规范化路径；重复信任不重复写入', async () => {
    await expect(store.isWorkspaceTrusted(ws.root)).resolves.toBe(false)
    await store.trustWorkspace(ws.root)
    await expect(store.isWorkspaceTrusted(ws.root)).resolves.toBe(true)

    const before = await fs.readFile(trustFile, 'utf8')
    await store.trustWorkspace(ws.root)
    await expect(fs.readFile(trustFile, 'utf8')).resolves.toBe(before)

    const parsed = JSON.parse(before) as { trust: { workspaces: string[] } }
    expect(parsed.trust.workspaces).toEqual([await fs.realpath(ws.root)])

    // 只改 trust 字段，保留 settings.json 里的其它配置
    await fs.writeFile(
      trustFile,
      JSON.stringify({ model: 'keep-me', trust: { workspaces: [], entries: [] } }),
      'utf8',
    )
    await store.trustWorkspace(ws.root)
    const withOther = JSON.parse(await fs.readFile(trustFile, 'utf8')) as {
      model?: string
      trust: { workspaces: string[] }
    }
    expect(withOther.model).toBe('keep-me')
    expect(withOther.trust.workspaces).toEqual([await fs.realpath(ws.root)])
  })

  it('撤销工作区时同时撤销它授予的 MCP 信任；没有可撤销项时不写盘', async () => {
    await store.trustWorkspace(ws.root)
    await store.trust(ws.root, 'fs', FINGERPRINT)
    await expect(store.isTrusted(ws.root, 'fs', FINGERPRINT)).resolves.toBe(true)

    await store.revokeWorkspace(ws.root)
    await expect(store.isWorkspaceTrusted(ws.root)).resolves.toBe(false)
    await expect(store.isTrusted(ws.root, 'fs', FINGERPRINT)).resolves.toBe(false)

    const before = await fs.readFile(trustFile, 'utf8')
    await store.revokeWorkspace(ws.root)
    await expect(fs.readFile(trustFile, 'utf8')).resolves.toBe(before)
  })

  it('达到 10000 条上限后拒绝新的工作区信任', async () => {
    await seed({
      workspaces: Array.from({ length: 10_000 }, (_, index) => `/w/${index}`),
      entries: [],
    })
    await expect(store.trustWorkspace(ws.root)).rejects.toThrow(/10000-entry limit/u)
  })

  it('工作区目录不存在时直接报错（信任必须绑定真实目录）', async () => {
    await expect(store.trustWorkspace(ws.abs('missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('TrustStore · 服务器指纹', () => {
  it('指纹格式非法时拒绝写入', async () => {
    await expect(store.trust(ws.root, 'fs', 'nope')).rejects.toThrow(
      /Invalid MCP configuration fingerprint/u,
    )
  })

  it('同一服务器重新信任会替换旧指纹，而不是堆积两条', async () => {
    await store.trust(ws.root, 'fs', FINGERPRINT)
    const next = 'b'.repeat(64)
    await store.trust(ws.root, 'fs', next)

    await expect(store.isTrusted(ws.root, 'fs', FINGERPRINT)).resolves.toBe(false)
    await expect(store.isTrusted(ws.root, 'fs', next)).resolves.toBe(true)

    const parsed = JSON.parse(await fs.readFile(trustFile, 'utf8')) as {
      trust: { entries: unknown[] }
    }
    expect(parsed.trust.entries).toHaveLength(1)
  })

  it('指纹不匹配、服务器名不匹配、工作区不匹配都不算信任', async () => {
    await store.trust(ws.root, 'fs', FINGERPRINT)
    await expect(store.isTrusted(ws.root, 'fs', 'c'.repeat(64))).resolves.toBe(false)
    await expect(store.isTrusted(ws.root, 'other', FINGERPRINT)).resolves.toBe(false)
    await expect(store.isTrusted(ws.root, 'fs', FINGERPRINT)).resolves.toBe(true)
  })

  it('revoke 只删除命中的服务器；无命中时不改写文件', async () => {
    await store.trust(ws.root, 'fs', FINGERPRINT)
    const before = await fs.readFile(trustFile, 'utf8')
    await store.revoke(ws.root, 'other')
    await expect(fs.readFile(trustFile, 'utf8')).resolves.toBe(before)

    await store.revoke(ws.root, 'fs')
    await expect(store.isTrusted(ws.root, 'fs', FINGERPRINT)).resolves.toBe(false)
  })

  it('条目数 + 工作区数达到上限时拒绝新条目', async () => {
    await seed({
      workspaces: ['/w'],
      entries: Array.from({ length: 9_999 }, () => ({
        workspaceRoot: '/x',
        serverName: 's',
        fingerprint: FINGERPRINT,
      })),
    })
    await expect(store.trust(ws.root, 'new', FINGERPRINT)).rejects.toThrow(/10000-entry limit/u)
  })
})

describe('MCP 启动请求 · 脱敏', () => {
  it('stdin command 里的赋值型密钥被抹掉', () => {
    const request = createMcpServerStartupRequest('srv', {
      command: 'run --token=abc123',
    })
    expect(request.command).toBe('run --token=[REDACTED]')
    expect(request.transport).toBe('stdio')
  })

  it('args：敏感开关后的值、脚本、超长参数、带 token 的 URL、Bearer 与赋值都脱敏', () => {
    const request = createMcpServerStartupRequest('srv', {
      command: 'node',
      args: [
        '--token',
        'secret-value',
        '-e',
        'require("evil")',
        'https://example.com/path?token=abc&x=1',
        'Bearer abc123',
        'password=hunter2',
        'x'.repeat(600),
        'plain-arg',
      ],
      env: { B: '2', A: '1' },
    })

    expect(request.args).toEqual([
      '--token',
      '[REDACTED]',
      '-e',
      '[REDACTED]',
      'https://example.com/path',
      'Bearer [REDACTED]',
      'password=[REDACTED]',
      '[REDACTED]',
      'plain-arg',
    ])
    expect(request.environmentKeys).toEqual(['A', 'B'])
    expect(JSON.stringify(request)).not.toContain('secret-value')
    expect(JSON.stringify(request)).not.toContain('hunter2')
  })

  it('http：凭据、query、hash 与 token 化的路径段都不出现在 URL 里', () => {
    const request = createMcpServerStartupRequest('srv', {
      transport: 'http',
      url: 'https://user:pass@example.com/api/v1/token-abc?token=secret#frag',
      headers: { 'X-B': '2', Authorization: 'Bearer zzz' },
    })
    expect(request.url).toBe('https://example.com/api/v1/[REDACTED]')
    expect(request.headerNames).toEqual(['Authorization', 'X-B'])
    expect(JSON.stringify(request)).not.toContain('secret')
    expect(JSON.stringify(request)).not.toContain('pass')
  })

  it('http：过长的路径段也按密钥处理；非法 URL 只报固定文案', () => {
    const longSegment = 'x'.repeat(25)
    expect(
      createMcpServerStartupRequest('srv', {
        transport: 'http',
        url: `https://example.com/${longSegment}/tail`,
      }).url,
    ).toBe('https://example.com/[REDACTED]/tail')

    expect(
      createMcpServerStartupRequest('srv', { transport: 'http', url: 'http://[bad' }).url,
    ).toBe('(invalid URL)')
  })

  it('指纹绑定 effective config：键顺序无关，值变化即失效', () => {
    const first = fingerprintMcpServer('srv', {
      command: 'node',
      args: ['a'],
      env: { A: '1', B: '2' },
    })
    const reordered = fingerprintMcpServer('srv', {
      env: { B: '2', A: '1' },
      args: ['a'],
      command: 'node',
    })
    const changed = fingerprintMcpServer('srv', {
      command: 'node',
      args: ['a'],
      env: { A: '1', B: '3' },
    })

    expect(first).toBe(reordered)
    expect(first).not.toBe(changed)
    expect(first).toMatch(/^[a-f0-9]{64}$/u)
  })

  it('指纹包含密钥但不把密钥写进请求对象', () => {
    const withSecret = fingerprintMcpServer('srv', {
      command: 'node',
      env: { API_TOKEN: 'super-secret' },
    })
    const withoutSecret = fingerprintMcpServer('srv', {
      command: 'node',
      env: { API_TOKEN: 'other' },
    })
    expect(withSecret).not.toBe(withoutSecret)

    const request = createMcpServerStartupRequest('srv', {
      command: 'node',
      env: { API_TOKEN: 'super-secret' },
    })
    expect(request.environmentKeys).toEqual(['API_TOKEN'])
    expect(JSON.stringify(request)).not.toContain('super-secret')
  })
})
