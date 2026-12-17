import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  credentialsFilePath,
  loadCredentials,
  saveCredentials,
  saveProfileCredential,
} from '../../src/cli/credentials'
import { resolveProvider } from '../../src/cli/provider'
import { DEFAULT_SETTINGS } from '../../src/config/settings'
import { removeTempDir } from '../helpers'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) await removeTempDir(dir)
  }
})

async function tempHome(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mod-cred-')))
  temps.push(dir)
  return dir
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
}

describe('本地凭证文件', () => {
  it('写入 ~/.mod/credentials.json 后可读回，且不把 Key 放进目录名或元数据', async () => {
    const home = await tempHome()
    const file = await saveCredentials({ provider: 'anthropic', apiKey: 'sk-ant-test-key' }, home)

    expect(file).toBe(credentialsFilePath(home))
    const loaded = await loadCredentials(home)
    expect(loaded.error).toBeUndefined()
    expect(loaded.values?.anthropic).toBe('sk-ant-test-key')

    if (process.platform !== 'win32') {
      const stat = await fs.stat(file)
      expect(stat.mode & 0o777).toBe(0o600)
    }
  })

  it('保存只写 Key，不写 provider 或 baseUrl', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'anthropic', apiKey: 'ant-key' }, home)
    await saveCredentials({ provider: 'openai-compat', apiKey: 'oai-key' }, home)

    const loaded = await loadCredentials(home)
    expect(loaded.values?.anthropic).toBe('ant-key')
    expect(loaded.values?.['openai-compat']).toBe('oai-key')

    const raw = await readJson(credentialsFilePath(home))
    expect(raw).toEqual({ anthropic: 'ant-key', 'openai-compat': 'oai-key' })
    expect(JSON.stringify(raw)).not.toContain('baseUrl')
  })

  it('损坏文件只返回错误，不会把文件内容带进错误消息', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home, '.mod', 'credentials.json'), 'not-json sk-secret', 'utf8')

    const loaded = await loadCredentials(home)
    expect(loaded.values).toBeUndefined()
    expect(loaded.error).toBeTruthy()
    expect(loaded.error).not.toContain('sk-secret')
  })

  it('按 Profile 独立保存凭证，且不覆盖其它 Profile 或 Provider Key', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'openai-compat', apiKey: 'provider-openai-key' }, home)
    await saveProfileCredential({ profileId: 'deepseek', apiKey: 'deepseek-key' }, home)
    await saveProfileCredential({ profileId: 'siliconflow', apiKey: 'siliconflow-key' }, home)

    const loaded = await loadCredentials(home)
    expect(loaded.values?.['openai-compat']).toBe('provider-openai-key')
    expect(loaded.values?.deepseek).toBe('deepseek-key')
    expect(loaded.values?.siliconflow).toBe('siliconflow-key')

    const deepseek = await resolveProvider({
      settings: {
        ...DEFAULT_SETTINGS,
        provider: 'openai-compat',
        model: 'deepseek-chat',
        authRequired: true,
        activeProfile: 'deepseek',
        profiles: {
          deepseek: { provider: 'openai-compat', model: 'deepseek-chat' },
        },
      },
      env: {},
      homeDir: home,
    })
    const siliconflow = await resolveProvider({
      settings: {
        ...DEFAULT_SETTINGS,
        provider: 'openai-compat',
        model: 'Qwen',
        authRequired: true,
        activeProfile: 'siliconflow',
        profiles: {
          siliconflow: { provider: 'openai-compat', model: 'Qwen' },
        },
      },
      env: {},
      homeDir: home,
    })

    expect(deepseek.credentialsPresent).toBe(true)
    expect(deepseek.credentialSource).toBe('profile')
    expect(siliconflow.credentialsPresent).toBe(true)
    expect(siliconflow.credentialSource).toBe('profile')
  })

  it('拒绝无效 Profile 凭证引用并保留已有凭证文件', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'openai-compat', apiKey: 'keep-me' }, home)
    await expect(
      saveProfileCredential({ profileId: '../escape', apiKey: 'bad' }, home),
    ).rejects.toThrow(/槽位/)
    expect((await loadCredentials(home)).values?.['openai-compat']).toBe('keep-me')
  })

  it('Provider 级凭证更新遇到损坏文件时拒绝覆盖，避免丢失其它 Profile Key', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    const file = credentialsFilePath(home)
    await fs.writeFile(file, '{broken', 'utf8')

    await expect(
      saveCredentials({ provider: 'openai-compat', apiKey: 'new-key' }, home),
    ).rejects.toThrow(/无法安全更新/)
    expect(await fs.readFile(file, 'utf8')).toBe('{broken')
  })

  it('环境变量凭证优先于本地文件', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'anthropic', apiKey: 'file-key' }, home)

    const resolution = await resolveProvider({
      settings: { ...DEFAULT_SETTINGS },
      env: { ANTHROPIC_API_KEY: 'env-key' },
      homeDir: home,
    })

    expect(resolution.credentialsPresent).toBe(true)
    expect(resolution.credentialSource).toBe('env')
  })

  it('provider 与端点都来自 settings，凭证文件只提供 Key', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'openai-compat', apiKey: 'file-openai-key' }, home)

    const resolution = await resolveProvider({
      // 模型名容易被误判成 anthropic，settings.provider 必须优先
      settings: {
        ...DEFAULT_SETTINGS,
        provider: 'openai-compat',
        baseUrl: 'http://localhost:11434/v1',
      },
      env: {},
      homeDir: home,
    })

    expect(resolution.id).toBe('openai-compat')
    expect(resolution.baseUrl).toBe('http://localhost:11434/v1')
    expect(resolution.credentialsPresent).toBe(true)
    expect(resolution.credentialSource).toBe('file')
  })
})
