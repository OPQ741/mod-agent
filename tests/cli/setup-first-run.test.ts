/**
 * 首次运行引导的分支（src/cli/setup.ts）。
 *
 * 成功路径已由 CLI 端到端用例覆盖；这里补的是"输入不合法 / 用户取消 / 写盘失败"
 * 这些真实用户最容易碰到的分叉，重点是任何一条都不回显 API Key。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'

import { createMemoryIo, type CliIo } from '../../src/cli/io'
import { credentialsFilePath } from '../../src/cli/credentials'
import { runFirstRunSetup } from '../../src/cli/setup'
import { createTempWorkspace, settingsWith, type TempWorkspace } from '../helpers'

const tempDirs: TempWorkspace[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const ws = tempDirs.pop()
    if (ws) await ws.cleanup()
  }
})

async function tempDir(): Promise<TempWorkspace> {
  const ws = await createTempWorkspace()
  tempDirs.push(ws)
  return ws
}

async function runSetup(options: {
  answers: string[]
  settings?: Parameters<typeof settingsWith>[0]
  defaultProvider?: 'anthropic' | 'openai-compat'
  includeSecretReader?: boolean
  homeDir?: string
}) {
  const ws = await tempDir()
  const io: CliIo & { stdoutText(): string; stderrText(): string } = createMemoryIo({
    isTty: true,
    answers: options.answers,
  })
  if (options.includeSecretReader === false) delete io.askSecret

  const result = await runFirstRunSetup({
    io,
    settings: settingsWith(options.settings ?? {}),
    env: {},
    mode: 'edit',
    defaultProvider: options.defaultProvider ?? 'anthropic',
    homeDir: options.homeDir ?? ws.root,
  })
  return { result, io, home: options.homeDir ?? ws.root }
}

describe('runFirstRunSetup · 取消与跳过', () => {
  it('输入结束（Ctrl-D）→ 不写任何文件，返回 undefined', async () => {
    const { result, io, home } = await runSetup({ answers: [] })
    expect(result).toBeUndefined()
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
    expect(io.stdoutText()).toContain('首次运行：未检测到模型凭证')
  })

  it('选择 0 → 打印跳过提示，不写文件', async () => {
    const { result, io, home } = await runSetup({ answers: ['0'] })
    expect(result).toBeUndefined()
    expect(io.stdoutText()).toContain('已跳过配置')
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
  })

  it('直接回车 → 采用默认 provider，并继续要 Key', async () => {
    const { result, io, home } = await runSetup({
      answers: ['', 'sk-ant-default', 'claude-model'],
      defaultProvider: 'anthropic',
    })
    expect(result?.patch.provider).toBe('anthropic')
    expect(result?.patch.model).toBe('claude-model')
    const raw = JSON.parse(await fs.readFile(credentialsFilePath(home), 'utf8')) as {
      keys?: Record<string, string>
    }
    expect(raw.keys?.anthropic).toBe('sk-ant-default')
    expect(io.stdoutText()).not.toContain('sk-ant-default')
  })

  it('连续三次无法识别 → 跳过，不进入 Key 输入', async () => {
    const { result, io } = await runSetup({ answers: ['x', 'y', 'z'] })
    expect(result).toBeUndefined()
    expect(io.stderrText()).toContain('输入无效，已跳过配置')
  })

  it('非法输入后改选 2 → 继续 OpenAI 分支', async () => {
    const { result, io } = await runSetup({
      answers: ['x', '2', 'sk-openai', '', ''],
    })
    expect(result?.patch.provider).toBe('openai-compat')
    expect(result?.patch.baseUrl).toBe('https://api.openai.com/v1')
    expect(io.stderrText()).toContain('请输入 1、2 或 0')
  })
})

describe('runFirstRunSetup · 隐藏输入能力', () => {
  it('I/O 没有 askSecret → 明确拒绝，不落盘', async () => {
    const { result, io, home } = await runSetup({ answers: ['1'], includeSecretReader: false })
    expect(result).toBeUndefined()
    expect(io.stderrText()).toContain('不支持隐藏输入')
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
  })

  it('askSecret 返回 null（取消）→ 不发 Key、不写文件', async () => {
    const { result, io, home } = await runSetup({ answers: ['1'] })
    expect(result).toBeUndefined()
    expect(io.stderrText()).toContain('已取消首次配置')
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
  })

  it('空白 Key → 视为跳过，不写文件', async () => {
    const { result, io, home } = await runSetup({ answers: ['1', '   '] })
    expect(result).toBeUndefined()
    expect(io.stdoutText()).toContain('已跳过配置')
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
  })
})

describe('runFirstRunSetup · Base URL 与模型', () => {
  it('Base URL 空回车 → 写默认 OpenAI 地址', async () => {
    const { result } = await runSetup({
      answers: ['2', 'sk-openai', '', ''],
    })
    expect(result?.patch.baseUrl).toBe('https://api.openai.com/v1')
  })

  it('非 http(s) 协议被拒，随后输入合法地址才继续', async () => {
    const { result, io } = await runSetup({
      answers: ['2', 'sk-openai', 'ftp://example.com', 'http://localhost:1234/v1', ''],
    })
    expect(result?.patch.baseUrl).toBe('http://localhost:1234/v1')
    expect(io.stderrText()).toContain('Base URL 必须是 http(s) 地址')
  })

  it('内嵌用户名/密码被拒，不允许把凭证拼进 URL', async () => {
    const { result, io } = await runSetup({
      answers: ['2', 'sk-openai', 'http://user:pass@example.com/v1', ''],
    })
    expect(result?.patch.baseUrl).toBe('https://api.openai.com/v1')
    expect(io.stderrText()).toContain('Base URL 不能包含用户名或密码')
  })

  it('连续三次非法 Base URL → 取消，不写凭证', async () => {
    const { result, io, home } = await runSetup({
      answers: ['2', 'sk-openai', 'ftp://a', 'not a url', 'http://u:p@b'],
    })
    expect(result).toBeUndefined()
    expect(io.stderrText()).toContain('Base URL 无效')
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
  })

  it('模型留空 → 输出"未指定"，不写 model 字段', async () => {
    const { result, io } = await runSetup({ answers: ['1', 'sk-ant', ''] })
    expect(result?.patch.model).toBeUndefined()
    expect(io.stdoutText()).toContain('未指定')
  })
})

describe('runFirstRunSetup · 写盘与配置不一致', () => {
  it('凭证写盘失败 → 只报路径与原因，错误里不出现 Key', async () => {
    const parent = await tempDir()
    const blocker = parent.abs('home-is-a-file')
    await fs.writeFile(blocker, 'not a directory')

    const secret = 'sk-never-print-me'
    const { result, io } = await runSetup({
      answers: ['1', secret, ''],
      homeDir: blocker,
    })
    expect(result).toBeUndefined()
    expect(io.stderrText()).toContain('写入 ~/.mod/credentials.json 失败')
    expect(io.stderrText()).not.toContain(secret)
    expect(io.stdoutText()).not.toContain(secret)
  })

  it('settings 写盘失败 → Key 已保存，提示手动补 provider/baseUrl', async () => {
    const home = await tempDir()
    await fs.mkdir(home.abs('.mod/settings.json'), { recursive: true })

    const { result, io } = await runSetup({
      answers: ['1', 'sk-ant-ok', ''],
      homeDir: home.root,
    })
    expect(result).toBeDefined()
    expect(io.stderrText()).toContain('写入 ~/.mod/settings.json 失败')
    expect(io.stderrText()).toContain('Key 已保存')
    const raw = JSON.parse(await fs.readFile(credentialsFilePath(home.root), 'utf8')) as {
      keys?: Record<string, string>
    }
    expect(raw.keys?.anthropic).toBe('sk-ant-ok')
  })

  it('写完后配置仍解析到另一个需要凭证的后端 → 明确报错并返回 undefined', async () => {
    const { result, io } = await runSetup({
      answers: ['1', 'sk-ant-only', ''],
      settings: { provider: 'openai-compat', model: 'gpt-4o', authRequired: true },
    })
    expect(result).toBeUndefined()
    expect(io.stderrText()).toContain('当前后端 openai-compat 仍读不到凭证')
  })
})
