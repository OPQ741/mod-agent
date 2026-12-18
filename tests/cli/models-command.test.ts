/**
 * `mod models` 子命令（`src/cli/models-command.ts`）。
 *
 * 模型档案是"连接配置 + 凭证槽位"的唯一入口，出错代价高：
 * - 写错档案会让后续所有任务用错端点；
 * - 价格只填一半会被当成 0，成本统计从此失真；
 * - set-key 必须拒绝命令行明文、拒绝非 TTY，且空 Key 不能落盘。
 *
 * 这里用临时 homeDir 真写文件，验证"文件内容"而不只是"命令没报错"。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { registerModelCommands } from '../../src/cli/models-command'
import { createMemoryIo } from '../../src/cli/io'
import { loadCredentials } from '../../src/cli/credentials'
import { loadModelProfiles, loadSettings } from '../../src/config/settings'
import { profileAuthRequired } from '../../src/model/profiles'
import { createTempWorkspace, type TempWorkspace } from '../helpers'

const http = vi.hoisted(() => ({ getMcpHttp: vi.fn(), postMcpHttp: vi.fn() }))
vi.mock('../../src/mcp/http-security', () => ({
  getMcpHttp: http.getMcpHttp,
  postMcpHttp: http.postMcpHttp,
}))

let home: TempWorkspace

beforeEach(async () => {
  home = await createTempWorkspace('mod-models-home-')
})

afterEach(async () => {
  await home.cleanup()
})

interface RunOptions {
  isTty?: boolean
  answers?: string[]
  env?: NodeJS.ProcessEnv
  rootOptions?: string[]
}

async function run(args: string[], options: RunOptions = {}) {
  const exitCodes: number[] = []
  const io = createMemoryIo({
    isTty: options.isTty ?? false,
    ...(options.answers ? { answers: options.answers } : {}),
  })
  const program = new Command()
  if (options.rootOptions) {
    program.option('--provider <provider>').option('--model <model>').option('--base-url <url>')
  }
  registerModelCommands(program, {
    io,
    env: options.env ?? {},
    homeDir: home.root,
    setExitCode: (code) => exitCodes.push(code),
  })
  await program.parseAsync(['node', 'mod', ...(options.rootOptions ?? []), ...args])
  return { io, exitCodes }
}

async function addProfile(args: string[] = [], options: RunOptions = {}) {
  return run(
    [
      'models',
      'add',
      '--id',
      'gw',
      '--provider',
      'openai-compat',
      '--model',
      'gpt-4o',
      '--base-url',
      'https://gw.example.com',
      ...args,
    ],
    options,
  )
}

async function settingsJson(): Promise<Record<string, unknown>> {
  return JSON.parse(
    await fs.readFile(path.join(home.root, '.mod', 'settings.json'), 'utf8'),
  ) as Record<string, unknown>
}

describe('models · list', () => {
  it('没有档案时给创建入口，不打印空表头', async () => {
    const { io, exitCodes } = await run(['models', 'list'])
    expect(io.stdoutText()).toBe('尚无模型档案。使用 mod models add 创建一个。\n')
    expect(exitCodes).toEqual([])
  })

  it('有档案时输出制表格式的表头与每行摘要', async () => {
    await addProfile()
    const { io } = await run(['models', 'list'])
    expect(io.stdoutText()).toContain('ID                  PROVIDER         MODEL  BASE URL')
    expect(io.stdoutText()).toContain('gw')
    expect(io.stdoutText()).toContain('openai-compat')
    expect(io.stdoutText()).toContain('gpt-4o')
  })

  it('档案文件损坏时只报错并置退出码，不打印半截列表', async () => {
    await fs.mkdir(path.join(home.root, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home.root, '.mod', 'settings.json'), '{bad json', 'utf8')
    const { io, exitCodes } = await run(['models', 'list'])
    expect(io.stderrText()).toContain('不是合法 JSON')
    expect(exitCodes).toEqual([1])
  })
})

describe('models · add', () => {
  it('缺少 provider / model / base-url 时拒绝，并说明三件套', async () => {
    const { io, exitCodes } = await run(['models', 'add', '--id', 'gw', '--model', 'gpt-4o'])
    expect(io.stderrText()).toContain('必须提供 --provider、--model 和 --base-url')
    expect(exitCodes).toEqual([1])
    await expect(loadModelProfiles(home.root)).resolves.toEqual({ profiles: {} })
  })

  it('--auth 只接受 required / optional', async () => {
    const { io, exitCodes } = await addProfile(['--auth', 'loud'])
    expect(io.stderrText()).toContain('--auth 只能是 required 或 optional')
    expect(exitCodes).toEqual([1])
  })

  it('价格必须成对提供：只填一半就报错，避免伪填 0', async () => {
    const { io, exitCodes } = await addProfile(['--input-price', '3'])
    expect(io.stderrText()).toContain('--input-price 与 --output-price 必须同时提供')
    expect(exitCodes).toEqual([1])
  })

  it('成功写入档案：档案 ID 即凭证槽位，baseUrl 仅在非默认时落盘', async () => {
    const { io } = await addProfile([
      '--name',
      '主力网关',
      '--context-window',
      '128000',
      '--input-price',
      '3',
      '--output-price',
      '15',
    ])
    expect(io.stdoutText()).toContain('已保存模型档案 gw（凭证槽位 gw）')
    expect(io.stdoutText()).toContain('mod models set-key gw')
    const file = await loadModelProfiles(home.root)
    expect(Object.keys(file.profiles)).toEqual(['gw'])
    expect(file.profiles.gw).toMatchObject({
      provider: 'openai-compat',
      model: 'gpt-4o',
      baseUrl: 'https://gw.example.com',
      name: '主力网关',
      contextWindowTokens: 128000,
      pricing: { inputUsdPerMTok: 3, outputUsdPerMTok: 15 },
    })
    expect(file.profiles.gw).not.toHaveProperty('id')
    expect(file.profiles.gw).not.toHaveProperty('credentialRef')
  })

  it('同 id 已存在时默认拒绝；--force 覆盖为一条而不是追加', async () => {
    await addProfile()
    const dup = await addProfile()
    expect(dup.io.stderrText()).toContain('档案 gw 已存在；更新请加 --force')
    expect(dup.exitCodes).toEqual([1])

    await addProfile(['--force', '--model', 'gpt-4.1'])
    const file = await loadModelProfiles(home.root)
    expect(Object.keys(file.profiles)).toEqual(['gw'])
    expect(file.profiles.gw?.model).toBe('gpt-4.1')
  })

  it('anthropic 档案省略默认连接字段，生效力时仍强制要求认证', async () => {
    await run([
      'models',
      'add',
      '--id',
      'claude',
      '--provider',
      'anthropic',
      '--model',
      'claude-sonnet-4',
      '--base-url',
      'https://api.anthropic.com',
    ])
    const file = await loadModelProfiles(home.root)
    const claude = file.profiles.claude
    expect(claude).toBeDefined()
    expect(claude).not.toHaveProperty('authRequired')
    expect(claude).not.toHaveProperty('baseUrl')
    expect(claude).not.toHaveProperty('authStyle')
    expect(profileAuthRequired(claude!)).toBe(true)
  })

  it('provider / model / base-url 可来自根命令的全局选项，且方括号别名被归一化', async () => {
    const { io } = await run(['models', 'add', '--id', 'global'], {
      rootOptions: [
        '--provider',
        'openai',
        '--model',
        'gpt-4o-mini',
        '--base-url',
        'https://g.example.com',
      ],
    })
    expect(io.stdoutText()).toContain('已保存模型档案 global')
    const file = await loadModelProfiles(home.root)
    // `openai` 是根命令的别名，落盘必须是协议名 `openai-compat`；
    // 否则下一次 `models test` 会按错误分支拼端点。
    expect(file.profiles.global).toMatchObject({ provider: 'openai-compat', model: 'gpt-4o-mini' })
  })

  it('全局 provider 非法时给 --provider 的明确提示，而不是笼统的"档案无效"', async () => {
    const { io, exitCodes } = await run(['models', 'add', '--id', 'bad'], {
      rootOptions: ['--provider', 'gemini', '--model', 'm', '--base-url', 'https://g.example.com'],
    })
    expect(io.stderrText()).toContain('--provider 非法：gemini（可选 anthropic | openai-compat）')
    // 不能退化成 Zod 的 "Invalid enum value" —— 用户看不懂，也定位不到是哪个参数
    expect(io.stderrText()).not.toContain('Invalid enum')
    expect(exitCodes).toEqual([1])
    await expect(loadModelProfiles(home.root)).resolves.toEqual({ profiles: {} })
  })

  it('非法 baseUrl（带 query 或非 http）由 schema 拦下，档案不落盘', async () => {
    const { io, exitCodes } = await run([
      'models',
      'add',
      '--id',
      'bad',
      '--provider',
      'openai-compat',
      '--model',
      'm',
      '--base-url',
      'ftp://example.com',
    ])
    expect(io.stderrText()).toContain('模型档案无效或保存失败')
    expect(exitCodes).toEqual([1])
    await expect(loadModelProfiles(home.root)).resolves.toEqual({ profiles: {} })
  })
})

describe('models · set-key', () => {
  it('档案不存在时报错', async () => {
    const { io, exitCodes } = await run(['models', 'set-key', 'nope'], { isTty: true })
    expect(io.stderrText()).toContain('找不到模型档案：nope')
    expect(exitCodes).toEqual([1])
  })

  it('非 TTY 拒绝隐藏输入，不写凭证', async () => {
    await addProfile()
    const { io, exitCodes } = await run(['models', 'set-key', 'gw'], { isTty: false })
    expect(io.stderrText()).toContain('当前终端不支持隐藏输入')
    expect(exitCodes).toEqual([1])
    const credentials = await loadCredentials(home.root)
    expect(credentials.values).toBeUndefined()
  })

  it('Ctrl-D（null）视为取消，不改凭证', async () => {
    await addProfile()
    const { io } = await run(['models', 'set-key', 'gw'], { isTty: true, answers: [] })
    expect(io.stdoutText()).toContain('已取消，未修改凭证。')
  })

  it('空白 Key 不落盘', async () => {
    await addProfile()
    const { io, exitCodes } = await run(['models', 'set-key', 'gw'], {
      isTty: true,
      answers: ['   '],
    })
    expect(io.stderrText()).toContain('Key 不能为空，未修改凭证。')
    expect(exitCodes).toEqual([1])
    const credentials = await loadCredentials(home.root)
    expect(credentials.values).toBeUndefined()
  })

  it('成功写入 profile 专属凭证，且不覆盖另一个槽位', async () => {
    await addProfile()
    await run([
      'models',
      'add',
      '--id',
      'other',
      '--provider',
      'openai-compat',
      '--model',
      'm',
      '--base-url',
      'https://o.example.com',
    ])
    await run(['models', 'set-key', 'gw'], { isTty: true, answers: ['  sk-gw-key  '] })
    await run(['models', 'set-key', 'other'], { isTty: true, answers: ['sk-other-key'] })

    const credentials = await loadCredentials(home.root)
    expect(credentials.values).toEqual({
      gw: 'sk-gw-key',
      other: 'sk-other-key',
    })
  })
})

describe('models · edit', () => {
  it('档案不存在时报错', async () => {
    const { io, exitCodes } = await run(['models', 'edit', 'nope', '--model', 'x'])
    expect(io.stderrText()).toContain('找不到模型档案：nope')
    expect(exitCodes).toEqual([1])
  })

  it('非法 --auth 被拒绝，原档案保持不变', async () => {
    await addProfile()
    const { io, exitCodes } = await run(['models', 'edit', 'gw', '--auth', 'maybe'])
    expect(io.stderrText()).toContain('编辑模型档案失败：--auth 只能是 required 或 optional')
    expect(exitCodes).toEqual([1])
    const file = await loadModelProfiles(home.root)
    expect(file.profiles.gw?.model).toBe('gpt-4o')
  })

  it('当前档案没有价格时只补一个价格会拒绝（另一半无从推断）', async () => {
    await addProfile()
    const { io, exitCodes } = await run(['models', 'edit', 'gw', '--output-price', '15'])
    expect(io.stderrText()).toContain('当前档案没有完整价格信息')
    expect(exitCodes).toEqual([1])
  })

  it('已有价格时允许只改一侧，另一侧沿用旧值', async () => {
    await addProfile(['--input-price', '3', '--output-price', '15'])
    await run(['models', 'edit', 'gw', '--input-price', '5'])
    const file = await loadModelProfiles(home.root)
    expect(file.profiles.gw?.pricing).toEqual({ inputUsdPerMTok: 5, outputUsdPerMTok: 15 })
  })

  it('未提供的字段保持不变；--public-only 与 --allow-private-network 互斥生效', async () => {
    await addProfile(['--allow-private-network', '--context-window', '32000'])
    await run(['models', 'edit', 'gw', '--name', '新名字', '--public-only'])
    const file = await loadModelProfiles(home.root)
    expect(file.profiles.gw).toMatchObject({
      model: 'gpt-4o',
      name: '新名字',
      contextWindowTokens: 32000,
    })
    expect(file.profiles.gw).not.toHaveProperty('allowPrivateNetwork')

    await run(['models', 'edit', 'gw', '--allow-private-network'])
    const reopened = await loadModelProfiles(home.root)
    expect(reopened.profiles.gw?.allowPrivateNetwork).toBe(true)
  })

  it('切到 anthropic 时自动要求认证（不落盘默认值），即使之前是 optional', async () => {
    await addProfile()
    await run(['models', 'edit', 'gw', '--provider', 'anthropic'])
    const file = await loadModelProfiles(home.root)
    const gw = file.profiles.gw
    expect(gw).not.toHaveProperty('authRequired')
    expect(profileAuthRequired(gw!)).toBe(true)
  })

  it('edit 的 provider 也接受全局选项别名（claude → anthropic）', async () => {
    await addProfile()
    await run(['models', 'edit', 'gw'], {
      rootOptions: ['--provider', 'claude'],
    })
    const file = await loadModelProfiles(home.root)
    expect(file.profiles.gw).toMatchObject({ provider: 'anthropic' })
    expect(file.profiles.gw).not.toHaveProperty('authRequired')
    // 只改 provider 时其余字段保持不变
    expect(file.profiles.gw?.model).toBe('gpt-4o')
  })
})

describe('models · remove / use', () => {
  it('删除不存在的档案报错；删除成功不动 API Key', async () => {
    await addProfile()
    await run(['models', 'set-key', 'gw'], { isTty: true, answers: ['sk-1'] })

    const missing = await run(['models', 'remove', 'nope'])
    expect(missing.io.stderrText()).toContain('找不到模型档案：nope')

    const ok = await run(['models', 'remove', 'gw'])
    expect(ok.io.stdoutText()).toContain('已删除模型档案 gw。不会删除 API Key。')
    const credentials = await loadCredentials(home.root)
    expect(credentials.values?.gw).toBe('sk-1')
  })

  it('use 把档案写成用户级默认配置（settings.json），并打印落盘路径', async () => {
    await addProfile(['--context-window', '64000', '--input-price', '2', '--output-price', '8'])
    const { io } = await run(['models', 'use', 'gw'])
    expect(io.stdoutText()).toContain('已启用 gw：openai-compat / gpt-4o')
    expect(io.stdoutText()).toContain('用户配置已更新：')

    const settings = await settingsJson()
    // 只写指针，不再把档案内容复制到顶层
    expect(settings).toMatchObject({ activeProfile: 'gw' })
    expect(settings).not.toHaveProperty('model')
    expect(settings).not.toHaveProperty('provider')
    expect(settings).not.toHaveProperty('baseUrl')
    expect(settings).not.toHaveProperty('credentialRef')
    expect(settings).not.toHaveProperty('pricing')
    expect(settings).not.toHaveProperty('limits')

    const loaded = await loadSettings({ cwd: home.root, homeDir: home.root })
    expect(loaded.settings).toMatchObject({
      activeProfile: 'gw',
      model: 'gpt-4o',
      provider: 'openai-compat',
      baseUrl: 'https://gw.example.com',
      limits: { contextWindowTokens: 64000 },
      pricing: { inputUsdPerMTok: 2, outputUsdPerMTok: 8 },
    })
  })

  it('use 不存在的档案报错', async () => {
    const { io, exitCodes } = await run(['models', 'use', 'nope'])
    expect(io.stderrText()).toContain('找不到模型档案：nope')
    expect(exitCodes).toEqual([1])
  })
})

describe('models · test（不联网）', () => {
  it('档案不存在时报错，不发请求', async () => {
    const { io, exitCodes } = await run(['models', 'test', 'nope'])
    expect(io.stderrText()).toContain('找不到模型档案：nope')
    expect(exitCodes).toEqual([1])
    expect(http.getMcpHttp).not.toHaveBeenCalled()
  })
})

describe('models · test 的连通性判定', () => {
  function response(status: number, body: string) {
    return {
      status,
      statusText: String(status),
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: body,
    }
  }

  async function testProfile(id = 'gw', options: RunOptions = {}) {
    return run(['models', 'test', id], options)
  }

  it('端点推导：baseUrl 已以 /v1 结尾时只补 /models，并丢掉 query/hash', async () => {
    await run([
      'models',
      'add',
      '--id',
      'gw',
      '--provider',
      'openai-compat',
      '--model',
      'gpt-4o',
      '--base-url',
      'https://gw.example.com/openai/v1',
    ])
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] })),
    )
    const { io } = await testProfile()
    expect(io.stdoutText()).toContain('端点：https://gw.example.com/openai/v1/models')
  })

  it('非 /v1 结尾时补 /v1/models', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] })),
    )
    const { io } = await testProfile()
    expect(io.stdoutText()).toContain('端点：https://gw.example.com/v1/models')
  })

  it('401/403 归为鉴权失败，并给出退出码', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(response(401, ''))
    const { io, exitCodes } = await testProfile()
    expect(io.stdoutText()).toContain('HTTP 401：鉴权失败')
    expect(exitCodes).toEqual([1])
  })

  it('404/405 说明端点不提供标准列表，不据此判定推理不可用', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(response(404, ''))
    const { io, exitCodes } = await testProfile()
    expect(io.stdoutText()).toContain('端点未提供标准 /models 列表接口')
    expect(exitCodes).toEqual([1])
  })

  it('其它状态码只报 HTTP 状态', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(response(500, ''))
    const { io } = await testProfile()
    expect(io.stdoutText()).toContain('HTTP 500：模型列表请求失败')
  })

  it('列表里没有该模型名时仍然算连接成功，但提示可能是别名', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4.1' }] })),
    )
    const { io, exitCodes } = await testProfile()
    expect(io.stdoutText()).toContain('列表中未发现模型 gpt-4o')
    expect(io.stdoutText()).toContain('模型列表：')
    expect(exitCodes).toEqual([])
  })

  it('响应不是 JSON 或 data 不是数组时，不崩溃也不假装拿到了列表', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(response(200, 'not json'))
    const { io, exitCodes } = await testProfile()
    expect(io.stdoutText()).toContain('模型列表接口连接成功')
    expect(io.stdoutText()).not.toContain('模型列表：')
    expect(exitCodes).toEqual([])

    http.getMcpHttp.mockResolvedValueOnce(response(200, JSON.stringify({ data: 'nope' })))
    const second = await testProfile()
    expect(second.io.stdoutText()).toContain('模型列表接口连接成功')
  })

  it('data 数组里混入非对象项时只跳过坏项', async () => {
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }, null, { noId: true }, 'str'] })),
    )
    const { io } = await testProfile()
    expect(io.stdoutText()).toContain('模型列表：\n  - gpt-4o')
  })

  it('超时与普通连接失败给出不同文案', async () => {
    await addProfile()
    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    http.getMcpHttp.mockRejectedValueOnce(timeout)
    const { io } = await testProfile()
    expect(io.stdoutText()).toContain('连接超时（10 秒）')

    http.getMcpHttp.mockRejectedValueOnce(new Error('dns failure'))
    const second = await testProfile()
    expect(second.io.stdoutText()).toContain('连接失败：dns failure')
  })

  it('anthropic 档案：缺 Key 时明确要 env / set-key / credentials 三者之一', async () => {
    await run([
      'models',
      'add',
      '--id',
      'claude',
      '--provider',
      'anthropic',
      '--model',
      'claude-sonnet-4',
      '--base-url',
      'https://api.anthropic.com',
    ])
    const { io, exitCodes } = await run(['models', 'test', 'claude'])
    expect(io.stdoutText()).toContain('未找到 ANTHROPIC_API_KEY')
    expect(io.stdoutText()).toContain('claude / anthropic')
    expect(exitCodes).toEqual([1])
    expect(http.getMcpHttp).not.toHaveBeenCalled()
  })

  it('anthropic 档案：Key 来自环境变量时放进 x-api-key 与 anthropic-version', async () => {
    await run([
      'models',
      'add',
      '--id',
      'claude',
      '--provider',
      'anthropic',
      '--model',
      'claude-sonnet-4',
      '--base-url',
      'https://api.anthropic.com',
    ])
    http.getMcpHttp.mockResolvedValueOnce(response(200, JSON.stringify({ data: [] })))
    await run(['models', 'test', 'claude'], { env: { ANTHROPIC_API_KEY: 'sk-ant-env' } })
    expect(http.getMcpHttp).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({ 'x-api-key': 'sk-ant-env', 'anthropic-version': '2023-06-01' }),
      expect.any(AbortSignal),
      false,
    )
  })

  it('openai-compat 档案：Key 来自 profile 凭证时用 Bearer；凭证明文不打印', async () => {
    await addProfile(['--auth', 'required'])
    await run(['models', 'set-key', 'gw'], { isTty: true, answers: ['sk-profile-secret'] })
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] })),
    )
    const { io } = await testProfile()
    expect(http.getMcpHttp).toHaveBeenCalledWith(
      'https://gw.example.com/v1/models',
      expect.objectContaining({ authorization: 'Bearer sk-profile-secret' }),
      expect.any(AbortSignal),
      false,
    )
    expect(io.stdoutText()).not.toContain('sk-profile-secret')
  })

  it('凭证文件损坏时明确说是凭证读取失败，而不是网络问题', async () => {
    await addProfile(['--auth', 'required'])
    await fs.mkdir(path.join(home.root, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home.root, '.mod', 'credentials.json'), '{oops', 'utf8')
    const { io } = await testProfile()
    expect(io.stdoutText()).toContain('凭证文件读取失败：不是合法的 JSON')
    expect(http.getMcpHttp).not.toHaveBeenCalled()
  })

  it('allowPrivateNetwork 会透传给 HTTP 层（仅该档案显式开启时）', async () => {
    await addProfile(['--allow-private-network', '--auth', 'optional'])
    http.getMcpHttp.mockResolvedValueOnce(response(200, '{}'))
    await testProfile()
    expect(http.getMcpHttp).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.any(AbortSignal),
      true,
    )
  })
})

describe('models · presets', () => {
  it('--preset 补齐 provider/model/base-url/鉴权，且不需再手写这三项', async () => {
    const { io, exitCodes } = await run(['models', 'add', '--id', 'ds', '--preset', 'deepseek'])
    expect(exitCodes).toEqual([])
    expect(io.stdoutText()).toContain('已保存模型档案 ds')

    const file = await loadModelProfiles(home.root)
    const profile = file.profiles.ds
    expect(profile).toMatchObject({
      provider: 'openai-compat',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      authRequired: true,
    })
    // bearer 是 openai-compat 的默认鉴权风格，不落盘
    expect(profile).not.toHaveProperty('authStyle')
  })

  it('显式参数覆盖预设（换模型不换服务商）', async () => {
    await run([
      'models',
      'add',
      '--id',
      'ds',
      '--preset',
      'deepseek',
      '--model',
      'deepseek-reasoner',
    ])
    const file = await loadModelProfiles(home.root)
    expect(file.profiles.ds?.model).toBe('deepseek-reasoner')
    expect(file.profiles.ds?.baseUrl).toBe('https://api.deepseek.com/v1')
  })

  it('ollama 预设不带 Key 也允许，且自动放开本机私网访问', async () => {
    await run(['models', 'add', '--id', 'local', '--preset', 'ollama'])
    const file = await loadModelProfiles(home.root)
    const local = file.profiles.local
    expect(local).toMatchObject({ authStyle: 'none', allowPrivateNetwork: true })
    expect(local).not.toHaveProperty('authRequired')
  })

  it('未知预设直接报错并列出可选值，不落盘半个档案', async () => {
    const { io, exitCodes } = await run(['models', 'add', '--id', 'x', '--preset', 'azure'])
    expect(exitCodes).toEqual([1])
    expect(io.stderrText()).toContain('未知预设：azure')
    expect(io.stderrText()).toContain('deepseek')
    await expect(loadModelProfiles(home.root)).resolves.toMatchObject({ profiles: {} })
  })

  it('models presets 列出预设与用法提示', async () => {
    const { io } = await run(['models', 'presets'])
    expect(io.stdoutText()).toContain('PRESET')
    expect(io.stdoutText()).toContain('https://api.deepseek.com/v1')
    expect(io.stdoutText()).toContain('--preset')
  })
})

describe('models · test --probe', () => {
  function response(status: number, body: string) {
    return {
      status,
      statusText: String(status),
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      text: body,
    }
  }

  it('默认不探测：只打 /models，不产生推理费用', async () => {
    http.postMcpHttp.mockClear()
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] })),
    )
    await run(['models', 'test', 'gw'])
    expect(http.postMcpHttp).not.toHaveBeenCalled()
  })

  it('--probe 打通工具调用时报告通过，并把请求发到 chat/completions', async () => {
    http.postMcpHttp.mockClear()
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] })),
    )
    http.postMcpHttp.mockResolvedValueOnce(
      response(
        200,
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'ping', arguments: '{}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      ),
    )
    const { io, exitCodes } = await run(['models', 'test', 'gw', '--probe'])
    expect(exitCodes).toEqual([])
    expect(io.stdoutText()).toContain('工具调用探测通过')
    expect(http.postMcpHttp).toHaveBeenCalledWith(
      'https://gw.example.com/v1/chat/completions',
      expect.objectContaining({ 'content-type': 'application/json' }),
      expect.stringContaining('"ping"'),
      expect.any(AbortSignal),
      false,
    )
    // 探测请求不带 max_tokens：字段名各家不同，别让参数问题掩盖工具调用能力
    const body = JSON.parse(
      (http.postMcpHttp.mock.calls[0] as unknown as [string, unknown, string])[2],
    ) as Record<string, unknown>
    expect(body).not.toHaveProperty('max_tokens')
  })

  it('模型只回文本不调工具时判失败：这正是"能连上但干不了活"的那种后端', async () => {
    http.postMcpHttp.mockClear()
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] })),
    )
    http.postMcpHttp.mockResolvedValueOnce(
      response(
        200,
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
      ),
    )
    const { io, exitCodes } = await run(['models', 'test', 'gw', '--probe'])
    expect(exitCodes).toEqual([1])
    expect(io.stdoutText()).toContain('没有发起工具调用')
  })

  it('端点不提供 /models 但工具调用可用时，以探测结果为准判成功', async () => {
    http.postMcpHttp.mockClear()
    await addProfile()
    http.getMcpHttp.mockResolvedValueOnce(response(404, 'not found'))
    http.postMcpHttp.mockResolvedValueOnce(
      response(
        200,
        JSON.stringify({
          choices: [{ message: { tool_calls: [{ function: { name: 'ping' } }] } }],
        }),
      ),
    )
    const { io, exitCodes } = await run(['models', 'test', 'gw', '--probe'])
    expect(exitCodes).toEqual([])
    expect(io.stdoutText()).toContain('工具调用探测通过')
  })

  it('anthropic --probe：从 content 的 tool_use 块里取工具名，忽略其它块与坏项', async () => {
    http.getMcpHttp.mockClear()
    http.postMcpHttp.mockClear()
    await run([
      'models',
      'add',
      '--id',
      'claude',
      '--provider',
      'anthropic',
      '--model',
      'claude-sonnet-4',
      '--base-url',
      'https://api.anthropic.com',
    ])
    await run(['models', 'set-key', 'claude'], { isTty: true, answers: ['sk-ant-probe'] })
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] })),
    )
    http.postMcpHttp.mockResolvedValueOnce(
      response(
        200,
        JSON.stringify({
          content: [
            { type: 'text', text: '正在调用工具' },
            { type: 'tool_use', id: 'tu_1', name: 'ping', input: { value: 'ok' } },
            { type: 'tool_use', id: 'tu_2', input: {} },
            null,
          ],
        }),
      ),
    )
    const { io, exitCodes } = await run(['models', 'test', 'claude', '--probe'])
    expect(exitCodes).toEqual([])
    expect(io.stdoutText()).toContain('工具调用探测通过')
    expect(io.stdoutText()).toContain('模型正确调用了 ping 工具')
    expect(http.postMcpHttp).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/messages',
      expect.objectContaining({ 'x-api-key': 'sk-ant-probe' }),
      expect.stringContaining('"ping"'),
      expect.any(AbortSignal),
      false,
    )
  })

  it('anthropic --probe：content 不是数组或没有可用 tool_use 时判为未发起工具调用', async () => {
    http.postMcpHttp.mockClear()
    await run([
      'models',
      'add',
      '--id',
      'claude',
      '--provider',
      'anthropic',
      '--model',
      'claude-sonnet-4',
      '--base-url',
      'https://api.anthropic.com',
    ])
    await run(['models', 'set-key', 'claude'], { isTty: true, answers: ['sk-ant-probe'] })
    http.getMcpHttp.mockResolvedValueOnce(
      response(200, JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] })),
    )
    http.postMcpHttp.mockResolvedValueOnce(response(200, JSON.stringify({ content: 'nope' })))
    const { io, exitCodes } = await run(['models', 'test', 'claude', '--probe'])
    expect(exitCodes).toEqual([1])
    expect(io.stdoutText()).toContain('没有发起工具调用')
  })
})
