import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  credentialsFilePath,
  loadCredentials,
  saveCredentials,
  saveProfileCredential,
} from '../src/cli/credentials'
import { migrateLegacyCredentials } from '../src/cli/config-migration'
import { resolveProvider } from '../src/cli/provider'
import { DEFAULT_SETTINGS, userSettingsPath } from '../src/config/settings'
import { removeTempDir } from './helpers'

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

/** 模拟旧版本写出的凭证文件：provider / baseUrl 还在里面。 */
async function writeLegacyCredentials(home: string, value: unknown): Promise<void> {
  await fs.mkdir(path.join(home, '.mod'), { recursive: true })
  await fs.writeFile(credentialsFilePath(home), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function writeSettings(home: string, value: unknown): Promise<void> {
  await fs.mkdir(path.join(home, '.mod'), { recursive: true })
  await fs.writeFile(userSettingsPath(home), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
}

describe('本地凭证文件', () => {
  it('写入 ~/.mod/credentials 后可读回，且不把 Key 放进目录名或元数据', async () => {
    const home = await tempHome()
    const file = await saveCredentials({ provider: 'anthropic', apiKey: 'sk-ant-test-key' }, home)

    expect(file).toBe(credentialsFilePath(home))
    const loaded = await loadCredentials(home)
    expect(loaded.error).toBeUndefined()
    expect(loaded.values?.anthropic?.apiKey).toBe('sk-ant-test-key')

    if (process.platform !== 'win32') {
      const stat = await fs.stat(file)
      expect(stat.mode & 0o777).toBe(0o600)
    }
  })

  it('再次保存会原子覆盖、保留另一个后端的 Key，且只写 Key', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'anthropic', apiKey: 'ant-key' }, home)
    await saveCredentials({ provider: 'openai-compat', apiKey: 'oai-key' }, home)

    const loaded = await loadCredentials(home)
    expect(loaded.values?.anthropic?.apiKey).toBe('ant-key')
    expect(loaded.values?.openai?.apiKey).toBe('oai-key')

    // provider / baseUrl 的唯一归属是 settings，凭证文件里不该再出现
    const raw = await readJson(credentialsFilePath(home))
    expect(raw.provider).toBeUndefined()
    expect((raw.openai as Record<string, unknown> | undefined)?.baseUrl).toBeUndefined()
  })

  it('保存时会顺手清掉旧版本留在文件里的 provider / baseUrl', async () => {
    const home = await tempHome()
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'old-key', baseUrl: 'https://old.example/v1' },
    })

    await saveCredentials({ provider: 'anthropic', apiKey: 'ant-key' }, home)

    const loaded = await loadCredentials(home)
    expect(loaded.values?.openai?.apiKey).toBe('old-key')
    expect(loaded.values?.openai?.baseUrl).toBeUndefined()
    expect(loaded.values?.provider).toBeUndefined()
  })

  it('损坏文件只返回错误，不会把文件内容带进错误消息', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home, '.mod', 'credentials'), 'not-json sk-secret', 'utf8')

    const loaded = await loadCredentials(home)
    expect(loaded.values).toBeUndefined()
    expect(loaded.error).toBeTruthy()
    expect(loaded.error).not.toContain('sk-secret')
  })

  it('按 Profile 独立保存凭证，且不覆盖其它 Profile 或旧 Provider Key', async () => {
    const home = await tempHome()
    await saveCredentials({ provider: 'openai-compat', apiKey: 'legacy-openai-key' }, home)
    await saveProfileCredential({ credentialRef: 'deepseek', apiKey: 'deepseek-key' }, home)
    await saveProfileCredential({ credentialRef: 'siliconflow', apiKey: 'siliconflow-key' }, home)

    const loaded = await loadCredentials(home)
    expect(loaded.values?.version).toBe(2)
    expect(loaded.values?.openai?.apiKey).toBe('legacy-openai-key')
    expect(loaded.values?.profiles?.deepseek?.apiKey).toBe('deepseek-key')
    expect(loaded.values?.profiles?.siliconflow?.apiKey).toBe('siliconflow-key')

    const deepseek = await resolveProvider({
      settings: {
        ...DEFAULT_SETTINGS,
        provider: 'openai-compat',
        model: 'deepseek-chat',
        authRequired: true,
        credentialRef: 'deepseek',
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
        credentialRef: 'siliconflow',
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
      saveProfileCredential({ credentialRef: '../escape', apiKey: 'bad' }, home),
    ).rejects.toThrow(/credentialRef/)
    expect((await loadCredentials(home)).values?.openai?.apiKey).toBe('keep-me')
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

  it('还在读凭证旧字段时，提示它们下次启动会迁移', async () => {
    const home = await tempHome()
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'k', baseUrl: 'https://legacy.example/v1' },
    })

    const resolution = await resolveProvider({
      settings: { ...DEFAULT_SETTINGS },
      env: {},
      homeDir: home,
    })

    expect(resolution.id).toBe('openai-compat')
    expect(resolution.baseUrl).toBe('https://legacy.example/v1')
    const notes = resolution.notes.join('\n')
    expect(notes).toContain('provider 来自凭证文件里的废弃字段')
    expect(notes).toContain('端点是凭证文件里的废弃字段')
  })

  it('settings.baseUrl 与凭证旧端点不一致：说明 settings 覆盖了文件值', async () => {
    const home = await tempHome()
    await writeLegacyCredentials(home, {
      version: 1,
      openai: { apiKey: 'k', baseUrl: 'https://file.example/v1' },
    })

    const resolution = await resolveProvider({
      settings: {
        ...DEFAULT_SETTINGS,
        provider: 'openai-compat',
        baseUrl: 'https://settings.example/v1',
      },
      env: {},
      homeDir: home,
    })

    expect(resolution.baseUrl).toBe('https://settings.example/v1')
    const notes = resolution.notes.join('\n')
    expect(notes).toContain('settings.baseUrl 覆盖')
    expect(notes).toContain('https://file.example/v1')
  })

  it('settings.provider 与凭证文件保存的 provider 不一致：说明以哪边为准', async () => {
    const home = await tempHome()
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'k' },
    })

    const resolution = await resolveProvider({
      settings: { ...DEFAULT_SETTINGS, provider: 'anthropic' },
      env: {},
      homeDir: home,
    })

    expect(resolution.id).toBe('anthropic')
    expect(resolution.notes.join('\n')).toContain('凭证文件里保存的是 openai-compat')
  })
})

describe('旧配置迁移', () => {
  it('把凭证文件里的 provider / baseUrl 搬到 settings，并从凭证文件删除', async () => {
    const home = await tempHome()
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'oai-key', baseUrl: 'https://legacy.example/v1' },
    })

    const result = await migrateLegacyCredentials(home)
    expect(result.changed).toBe(true)
    expect(result.notes.join('\n')).toContain('迁移到 ~/.mod/settings.json')

    const settings = await readJson(userSettingsPath(home))
    expect(settings.provider).toBe('openai-compat')
    expect(settings.baseUrl).toBe('https://legacy.example/v1')

    const creds = await readJson(credentialsFilePath(home))
    expect(creds.provider).toBeUndefined()
    expect((creds.openai as Record<string, unknown>).apiKey).toBe('oai-key')
    expect((creds.openai as Record<string, unknown>).baseUrl).toBeUndefined()
  })

  it('settings 已有值时不覆盖，只补空缺并清掉旧字段', async () => {
    const home = await tempHome()
    await writeSettings(home, { provider: 'anthropic', baseUrl: 'https://mine.example' })
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'oai-key', baseUrl: 'https://legacy.example/v1' },
    })

    await migrateLegacyCredentials(home)

    const settings = await readJson(userSettingsPath(home))
    expect(settings.provider).toBe('anthropic')
    expect(settings.baseUrl).toBe('https://mine.example')
    const creds = await readJson(credentialsFilePath(home))
    expect(creds.provider).toBeUndefined()
  })

  it('端点只在其所属后端就是生效后端时才搬；另一个后端的端点留在凭证文件，不静默丢弃', async () => {
    const home = await tempHome()
    await writeSettings(home, { provider: 'anthropic' })
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'oai-key', baseUrl: 'https://legacy.example/v1' },
    })

    const result = await migrateLegacyCredentials(home)

    const settings = await readJson(userSettingsPath(home))
    expect(settings.provider).toBe('anthropic')
    expect(settings.baseUrl).toBeUndefined()

    // settings 只有一个全局 baseUrl，装不下 openai 的端点；它必须留在原处
    const creds = await readJson(credentialsFilePath(home))
    expect(creds.provider).toBeUndefined()
    expect((creds.openai as Record<string, unknown>).baseUrl).toBe('https://legacy.example/v1')
    expect(result.notes.join('\n')).toContain('暂未迁移')
  })

  it('settings 解析失败时既不写也不删，运行行为保持不变', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(userSettingsPath(home), '{ broken', 'utf8')
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'oai-key', baseUrl: 'https://legacy.example/v1' },
    })

    const result = await migrateLegacyCredentials(home)
    expect(result.changed).toBe(false)
    expect(result.notes.join('\n')).toContain('解析失败')

    expect(await fs.readFile(userSettingsPath(home), 'utf8')).toBe('{ broken')
    const creds = await readJson(credentialsFilePath(home))
    expect(creds.provider).toBe('openai-compat')
  })

  it('重复执行是幂等的', async () => {
    const home = await tempHome()
    await writeLegacyCredentials(home, {
      version: 1,
      provider: 'openai-compat',
      openai: { apiKey: 'k', baseUrl: 'https://legacy.example/v1' },
    })

    expect((await migrateLegacyCredentials(home)).changed).toBe(true)
    const second = await migrateLegacyCredentials(home)
    expect(second.changed).toBe(false)
    expect(second.notes).toEqual([])
  })
})
