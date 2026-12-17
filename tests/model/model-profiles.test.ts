import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ModelProfileSchema,
  ModelProfilesSchema,
  defaultBaseUrl,
  profileAuthStyle,
  profileBaseUrl,
} from '../../src/model/profiles'
import {
  DEFAULT_SETTINGS,
  activeProfileSettingsPatch,
  applyProfileToSettings,
  loadModelProfiles,
  loadSettings,
  saveModelProfiles,
  saveUserSettings,
} from '../../src/config/settings'
import { removeTempDir } from '../helpers'

const tempDirs: string[] = []
async function tempHome(): Promise<string> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mod-models-')))
  tempDirs.push(home)
  return home
}
afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()
    if (dir) await removeTempDir(dir)
  }
})

const validProfile = {
  name: 'DeepSeek Chat',
  provider: 'openai-compat',
  model: 'deepseek-chat',
  baseUrl: 'https://api.deepseek.com/v1',
} as const

describe('model profiles', () => {
  it('校验协议、模型 ID、HTTP(S) 端点并拒绝未知字段', () => {
    expect(ModelProfileSchema.safeParse(validProfile).success).toBe(true)
    expect(
      ModelProfileSchema.safeParse({ ...validProfile, apiKey: 'must-not-be-here' }).success,
    ).toBe(false)
    expect(ModelProfileSchema.safeParse({ ...validProfile, credentialRef: 'legacy' }).success).toBe(
      false,
    )
    expect(
      ModelProfileSchema.safeParse({ ...validProfile, baseUrl: 'ftp://example.com' }).success,
    ).toBe(false)
    expect(
      ModelProfileSchema.safeParse({
        ...validProfile,
        baseUrl: 'https://api.example.com/v1?token=secret',
      }).success,
    ).toBe(false)
    expect(
      ModelProfileSchema.safeParse({ ...validProfile, provider: 'custom-brand' }).success,
    ).toBe(false)
  })

  it('档案键必须是合法 ID', () => {
    expect(ModelProfilesSchema.safeParse({ deepseek: validProfile }).success).toBe(true)
    expect(ModelProfilesSchema.safeParse({ '../escape': validProfile }).success).toBe(false)
  })

  it('省略 baseUrl / authStyle 时按协议推导默认值', () => {
    const claude = ModelProfileSchema.parse({
      provider: 'anthropic',
      model: 'claude-sonnet-4',
    })
    expect(claude.baseUrl).toBeUndefined()
    expect(profileBaseUrl(claude)).toBe(defaultBaseUrl('anthropic'))
    expect(profileAuthStyle(claude)).toBe('x-api-key')

    const local = ModelProfileSchema.parse({ provider: 'openai-compat', model: 'qwen' })
    expect(profileBaseUrl(local)).toBe('https://api.openai.com/v1')
    expect(profileAuthStyle(local)).toBe('bearer')
  })

  it('原子持久化到 settings.json 的对象映射，并读取当前指针', async () => {
    const home = await tempHome()
    await saveModelProfiles({ deepseek: validProfile }, home)
    await saveUserSettings({ activeProfile: 'deepseek' }, home)
    const loaded = await loadModelProfiles(home)
    expect(Object.keys(loaded.profiles)).toEqual(['deepseek'])
    expect(loaded.profiles.deepseek?.model).toBe('deepseek-chat')
    expect(loaded.activeProfile).toBe('deepseek')
    const persisted = await fs.readFile(path.join(home, '.mod', 'settings.json'), 'utf8')
    expect(persisted).toContain('"profiles"')
    expect(persisted).not.toContain('apiKey')
  })

  it('activeProfile 把档案投影成生效配置，只写指针不复制连接字段', async () => {
    const home = await tempHome()
    await saveModelProfiles(
      {
        deepseek: {
          ...validProfile,
          authRequired: true,
          allowPrivateNetwork: true,
          contextWindowTokens: 64_000,
          pricing: { inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.8 },
        },
      },
      home,
    )
    await saveUserSettings(activeProfileSettingsPatch('deepseek'), home)

    const raw = JSON.parse(
      await fs.readFile(path.join(home, '.mod', 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(raw.activeProfile).toBe('deepseek')
    expect(raw.profiles).toEqual({
      deepseek: {
        ...validProfile,
        authRequired: true,
        allowPrivateNetwork: true,
        contextWindowTokens: 64_000,
        pricing: { inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.8 },
      },
    })
    // 顶层不再重复存一份 model/provider/baseUrl
    expect(raw.model).toBeUndefined()
    expect(raw.provider).toBeUndefined()
    expect(raw.baseUrl).toBeUndefined()
    expect(raw.credentialRef).toBeUndefined()

    const cwd = path.join(home, 'work')
    await fs.mkdir(cwd)
    const loaded = await loadSettings({ cwd, homeDir: home })
    expect(loaded.warnings).toEqual([])
    expect(loaded.settings.provider).toBe('openai-compat')
    expect(loaded.settings.model).toBe('deepseek-chat')
    expect(loaded.settings.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(loaded.settings.limits.contextWindowTokens).toBe(64_000)
    expect(loaded.settings.pricing).toEqual({ inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.8 })
    expect(raw).not.toHaveProperty('credentialRef')
  })

  it('切换档案时不会把上一个档案的附加 query/鉴权风格带过去', () => {
    const base = {
      ...DEFAULT_SETTINGS,
      extraQuery: { 'api-version': '2024-02-01' },
      extraHeaders: { 'x-gateway-route': 'team-a' },
      pricing: { inputUsdPerMTok: 1, outputUsdPerMTok: 2 },
      limits: { ...DEFAULT_SETTINGS.limits, contextWindowTokens: 32_000 },
    }
    const next = applyProfileToSettings(
      base,
      ModelProfileSchema.parse({ provider: 'anthropic', model: 'claude-sonnet-4' }),
    )
    expect(next.provider).toBe('anthropic')
    expect(next.baseUrl).toBe('https://api.anthropic.com')
    expect(next.authRequired).toBe(true)
    expect(next.extraQuery).toBeUndefined()
    expect(next.extraHeaders).toBeUndefined()
    expect(next.pricing).toBeUndefined()
    expect(next.limits.contextWindowTokens).toBeUndefined()
  })

  it('activeProfile 指向不存在的档案时给出警告', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(
      path.join(home, '.mod', 'settings.json'),
      JSON.stringify({ activeProfile: 'missing', profiles: {} }),
      'utf8',
    )
    const loaded = await loadSettings({ cwd: home, homeDir: home })
    expect(loaded.warnings.join('\n')).toContain('activeProfile "missing" 不在 profiles 中')
  })

  it('损坏文件给出明确错误，不静默退回空对象', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home, '.mod', 'settings.json'), '{broken', 'utf8')
    await expect(loadModelProfiles(home)).rejects.toThrow(/不是合法 JSON/)
  })
})
