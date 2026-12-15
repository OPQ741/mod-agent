import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ModelProfileSchema,
  ModelProfilesFileSchema,
  loadModelProfiles,
  profileToSettingsPatch,
  saveModelProfiles,
} from '../src/model/profiles'
import { saveUserSettings } from '../src/config/settings'
import { removeTempDir } from './helpers'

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
  id: 'deepseek',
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

  it('拒绝重复 ID 和错误的版本号', () => {
    expect(
      ModelProfilesFileSchema.safeParse({ version: 1, profiles: [validProfile, validProfile] })
        .success,
    ).toBe(false)
    expect(ModelProfilesFileSchema.safeParse({ version: 2, profiles: [] }).success).toBe(false)
  })

  it('原子持久化并读取模型档案', async () => {
    const home = await tempHome()
    await saveModelProfiles({ version: 1, profiles: [validProfile] }, home)
    const loaded = await loadModelProfiles(home)
    expect(loaded.profiles).toHaveLength(1)
    expect(loaded.profiles[0]?.model).toBe('deepseek-chat')
    const persisted = await fs.readFile(path.join(home, '.mod', 'models.json'), 'utf8')
    expect(persisted).not.toContain('apiKey')
  })

  it('启用 Profile 只更新用户 settings，不把凭证写进去', async () => {
    const home = await tempHome()
    await saveModelProfiles(
      {
        version: 1,
        profiles: [
          ModelProfileSchema.parse({
            ...validProfile,
            authRequired: true,
            allowPrivateNetwork: true,
          }),
        ],
      },
      home,
    )
    await saveUserSettings(
      profileToSettingsPatch(
        ModelProfileSchema.parse({
          ...validProfile,
          authRequired: true,
          allowPrivateNetwork: true,
          contextWindowTokens: 64_000,
          pricing: { inputUsdPerMTok: 0.2, outputUsdPerMTok: 0.8 },
        }),
      ),
      home,
    )
    const raw = await fs.readFile(path.join(home, '.mod', 'settings.json'), 'utf8')
    const settings = JSON.parse(raw) as Record<string, unknown>
    expect(settings.provider).toBe('openai-compat')
    expect(settings.model).toBe('deepseek-chat')
    expect(settings.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(settings.authRequired).toBe(true)
    expect(settings.credentialRef).toBe('deepseek')
    const profiles = await loadModelProfiles(home)
    expect(profiles.profiles[0]?.allowPrivateNetwork).toBe(true)
    expect(raw).not.toContain('apiKey')
  })

  it('画像转设置只做映射，不碰磁盘', () => {
    const patch = profileToSettingsPatch(
      ModelProfileSchema.parse({
        ...validProfile,
        contextWindowTokens: 32_000,
        pricing: { inputUsdPerMTok: 1, outputUsdPerMTok: 2 },
      }),
    )
    expect(patch).toMatchObject({
      model: 'deepseek-chat',
      provider: 'openai-compat',
      baseUrl: 'https://api.deepseek.com/v1',
      credentialRef: 'deepseek',
      limits: { contextWindowTokens: 32_000 },
      pricing: { inputUsdPerMTok: 1, outputUsdPerMTok: 2 },
    })
    // 没有 contextWindowTokens 时不应凭空造一个空 limits 对象
    const bare = profileToSettingsPatch(ModelProfileSchema.parse({ ...validProfile }))
    expect('limits' in bare).toBe(false)
  })

  it('损坏文件给出明确错误，不静默退回空列表', async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home, '.mod', 'models.json'), '{broken', 'utf8')
    await expect(loadModelProfiles(home)).rejects.toThrow(/不是合法 JSON/)
  })
})
