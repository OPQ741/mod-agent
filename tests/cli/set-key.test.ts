/**
 * `mod config set-key` 的交互分支（src/cli/set-key.ts）。
 *
 * 这个命令专门处理"不能让 Key 出现在 argv / 日志 / 截图"的路径，所以测试重点不是
 * 成功写盘，而是每条拒绝分支都把 Key 挡在外面：非法 provider、非 TTY、取消、
 * 空 Key、写盘失败，都不能回显密钥内容。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'

import { createMemoryIo } from '../../src/cli/io'
import { credentialsFilePath } from '../../src/cli/credentials'
import { executeConfigSetKey } from '../../src/cli/set-key'
import { EXIT_ERROR, EXIT_OK } from '../../src/runtime/driver'
import { createTempWorkspace, type TempWorkspace } from '../helpers'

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

/** 默认给一个可信的空工作区：不弹工作区信任提示，也不加载项目设置。 */
async function runSetKey(
  options: {
    provider?: string
    answers?: string[]
    isTty?: boolean
    includeSecretReader?: boolean
    cliSettings?: string
    homeDir?: string
  } = {},
) {
  const ws = await tempDir()
  const io = createMemoryIo({
    // 默认交互终端：这个命令的正常路径必须先有 TTY 才能走到隐藏输入
    isTty: options.isTty ?? true,
    ...(options.answers ? { answers: options.answers } : {}),
  })
  if (options.includeSecretReader === false) {
    // 模拟旧 I/O 实现没有隐藏输入能力
    delete (io as { askSecret?: unknown }).askSecret
  }

  const code = await executeConfigSetKey({
    io,
    env: {},
    cwd: ws.root,
    homeDir: options.homeDir ?? ws.root,
    trustWorkspace: true,
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.cliSettings ? { cliSettings: options.cliSettings } : {}),
  })
  return { code, io, home: options.homeDir ?? ws.root }
}

describe('executeConfigSetKey · 拒绝分支', () => {
  it('非法 --provider 直接报错，并列出可选值', async () => {
    const { code, io } = await runSetKey({ provider: 'vertex', answers: ['sk-test'] })
    expect(code).toBe(EXIT_ERROR)
    expect(io.stderrText()).toContain('--provider 只支持 anthropic | openai-compat')
    expect(io.stderrText()).toContain('vertex')
    expect(io.stdoutText()).toBe('')
  })

  it('非 TTY 不读取隐藏输入，提示改用环境变量或手工写文件', async () => {
    const { code, io } = await runSetKey({
      provider: 'anthropic',
      answers: ['sk-test'],
      isTty: false,
    })
    expect(code).toBe(EXIT_ERROR)
    expect(io.stderrText()).toContain('当前终端不支持隐藏输入')
    expect(io.stderrText()).toContain('ANTHROPIC_API_KEY')
  })

  it('I/O 没有 askSecret 时按不支持隐藏输入处理', async () => {
    const { code, io } = await runSetKey({
      provider: 'anthropic',
      answers: ['sk-test'],
      isTty: true,
      includeSecretReader: false,
    })
    expect(code).toBe(EXIT_ERROR)
    expect(io.stderrText()).toContain('当前终端不支持隐藏输入')
  })

  it('用户取消（返回 null）不改凭证，仍算正常退出', async () => {
    const { code, io, home } = await runSetKey({ provider: 'anthropic', answers: [] })
    expect(code).toBe(EXIT_OK)
    expect(io.stderrText()).toContain('已取消，未修改凭证')
    await expect(fs.stat(credentialsFilePath(home))).rejects.toThrow()
  })

  it('空白 Key 拒绝写入', async () => {
    const { code, io } = await runSetKey({ provider: 'anthropic', answers: ['   '] })
    expect(code).toBe(EXIT_ERROR)
    expect(io.stderrText()).toContain('Key 为空，未修改凭证')
  })
})

describe('executeConfigSetKey · 写入成功', () => {
  it('显式 provider 归一化后写入对应槽位，并 trim 首尾空白', async () => {
    const { code, io, home } = await runSetKey({
      provider: '  Claude  ',
      answers: ['  sk-ant-test  '],
    })
    expect(code).toBe(EXIT_OK)

    const raw = JSON.parse(await fs.readFile(credentialsFilePath(home), 'utf8')) as {
      keys?: Record<string, string>
    }
    expect(raw.keys?.anthropic).toBe('sk-ant-test')
    expect(Object.keys(raw)).toEqual(['keys'])
    expect(io.stdoutText()).toContain('✓ API Key 已写入')
    expect(io.stdoutText()).toContain('后端 anthropic')
  })

  it('没有显式 provider 时沿用 settings.provider（claude 归一化为 anthropic）', async () => {
    const { code, home } = await runSetKey({
      answers: ['sk-ant-from-settings'],
      cliSettings: '{"provider":"claude"}',
    })
    expect(code).toBe(EXIT_OK)
    const raw = JSON.parse(await fs.readFile(credentialsFilePath(home), 'utf8')) as {
      keys?: Record<string, string>
    }
    expect(raw.keys?.anthropic).toBe('sk-ant-from-settings')
  })

  it('settings.provider 与写入槽位不一致时给出告警', async () => {
    const { code, io } = await runSetKey({
      provider: 'anthropic',
      answers: ['sk-ant-test'],
      cliSettings: '{"provider":"openai"}',
    })
    expect(code).toBe(EXIT_OK)
    expect(io.stderrText()).toContain('settings.provider 是 openai')
    expect(io.stderrText()).toContain('Key 写进了 anthropic 槽')
  })

  it('写盘失败时只报路径与原因，错误信息里不出现 Key', async () => {
    const parent = await tempDir()
    const blocker = parent.abs('home-is-a-file')
    await fs.writeFile(blocker, 'not a directory')

    const secret = 'sk-should-never-appear-in-errors'
    const { code, io } = await runSetKey({
      provider: 'anthropic',
      answers: [secret],
      homeDir: blocker,
    })
    expect(code).toBe(EXIT_ERROR)
    expect(io.stderrText()).toContain('写入 ~/.mod/credentials.json 失败')
    expect(io.stderrText()).not.toContain(secret)
    expect(io.stdoutText()).not.toContain(secret)
  })

  it('成功提示固定指向 ~/.mod/credentials.json，不拼入绝对 home 路径', async () => {
    const { code, io, home } = await runSetKey({ provider: 'anthropic', answers: ['sk-ant-test'] })
    expect(code).toBe(EXIT_OK)
    expect(io.stdoutText()).toContain('~/.mod/credentials.json')
    expect(io.stdoutText()).not.toContain(home)
  })
})
