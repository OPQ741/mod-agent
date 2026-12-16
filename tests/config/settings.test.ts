/**
 * 分层配置：合并语义 + 加载/写入的失败路径。
 *
 * 这里的 bug 很难从界面上看出来（配置"看起来生效了"），所以直接断言最终值：
 * 数组跨层并集、标量取最 specific 层、损坏的 managed 层拒绝启动、
 * 未信任工作区不读仓库提交的配置、凭证字段只警告不读取。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_SETTINGS,
  HttpUrlSchema,
  applyScalarSettingsPatch,
  displaySettingsPath,
  isArrayKey,
  loadSettings,
  mergeSettings,
  readSettingsFile,
  saveUserSettings,
  userSettingsPath,
  type SettingsLayer,
} from '../../src/config/settings'
import { createTempWorkspace, type TempWorkspace } from '../helpers'

let ws: TempWorkspace
let home: string
const savedManaged = process.env['MOD_AGENT_MANAGED_SETTINGS']

beforeEach(async () => {
  ws = await createTempWorkspace('mod-settings-')
  home = ws.abs('home')
  await fs.mkdir(home, { recursive: true })
  delete process.env['MOD_AGENT_MANAGED_SETTINGS']
})

afterEach(async () => {
  if (savedManaged === undefined) delete process.env['MOD_AGENT_MANAGED_SETTINGS']
  else process.env['MOD_AGENT_MANAGED_SETTINGS'] = savedManaged
  await ws.cleanup()
})

const layer = (name: SettingsLayer['name'], values: SettingsLayer['values']): SettingsLayer => ({
  name,
  source: name,
  values,
})

describe('SettingsSchema · 端点与凭证字段', () => {
  it('只接受 http(s)，且拒绝内嵌用户名/密码', () => {
    expect(HttpUrlSchema.parse('https://example.com/v1')).toBe('https://example.com/v1')
    expect(HttpUrlSchema.parse('http://localhost:11434')).toBe('http://localhost:11434')
    expect(HttpUrlSchema.safeParse('ftp://example.com').success).toBe(false)
    expect(HttpUrlSchema.safeParse('https://user:pass@example.com').success).toBe(false)
  })

  it('model 会 trim；空字符串与非法 credentialRef 被拒', () => {
    const parsed = mergeSettings([layer('user', { model: '  gpt  ' })])
    expect(parsed.model).toBe('gpt')

    expect(() => mergeSettings([layer('user', { model: '   ' })])).toThrow()
    expect(() => mergeSettings([layer('user', { credentialRef: 'bad/ref' })])).toThrow()
  })
})

describe('mergeSettings · 数组并集、标量覆盖', () => {
  it('层的顺序无关：先按 managed > cli > team > user > project 排', () => {
    const merged = mergeSettings([
      layer('project', {
        model: 'project-model',
        permissions: { allow: ['Bash(ls)'], ask: [], deny: [] },
      }),
      layer('managed', {
        model: 'managed-model',
        permissions: { allow: ['Read'], ask: [], deny: ['Bash(rm)'] },
      }),
    ])
    expect(merged.model).toBe('managed-model')
    // 高层数组在前
    expect(merged.permissions.allow).toEqual(['Read', 'Bash(ls)'])
    expect(merged.permissions.deny).toEqual(['Bash(rm)'])
  })

  it('数组键跨层并集并按字符串去重；非数组值也能进并集', () => {
    const merged = mergeSettings([
      layer('user', {
        excludeDirs: ['node_modules', 'custom'],
        envAllowlist: ['FOO'],
      }),
      layer('team', {
        excludeDirs: ['custom', 'team-only'],
        envAllowlist: ['FOO', 'BAR'],
      }),
    ])
    expect(merged.excludeDirs).toEqual(['custom', 'team-only', 'node_modules'])
    expect(merged.envAllowlist).toEqual(['FOO', 'BAR'])
  })

  it('嵌套对象逐键合并：permissions 里数组并集、标量下标量优先', () => {
    const merged = mergeSettings([
      layer('user', { permissions: { allow: ['B'], ask: [], deny: [] } }),
      layer('team', { permissions: { allow: ['A'], ask: ['Bash(git push)'], deny: [] } }),
    ])
    expect(merged.permissions.allow).toEqual(['A', 'B'])
    expect(merged.permissions.ask).toEqual(['Bash(git push)'])
  })

  it('mcpServers 是对象映射：同名 server 深浅合并，不同名都保留', () => {
    const merged = mergeSettings([
      layer('user', {
        mcpServers: {
          a: { command: 'node', args: ['a.js'] },
          b: { transport: 'http', url: 'https://b.example.com' },
        },
      }),
      layer('team', {
        mcpServers: { a: { command: 'node', env: { TOKEN: 'x' } } },
      }),
    ])
    const stdio = merged.mcpServers['a']
    expect(stdio && 'command' in stdio ? stdio.command : undefined).toBe('node')
    const http = merged.mcpServers['b']
    expect(http && 'url' in http ? http.url : undefined).toBe('https://b.example.com')
  })

  it('没有任何层时就是默认值；未知键被 schema 丢弃', () => {
    expect(mergeSettings([])).toEqual(DEFAULT_SETTINGS)
    // 未知键不会进入结果（由 loadSettings 负责警告）
    expect(mergeSettings([layer('user', { unknownKey: 1 } as never)])).toEqual(DEFAULT_SETTINGS)
  })

  it('isArrayKey 只认白名单里的点分路径', () => {
    expect(isArrayKey('permissions.allow')).toBe(true)
    expect(isArrayKey('sandbox.allowedDomains')).toBe(true)
    expect(isArrayKey('model')).toBe(false)
    expect(isArrayKey('permissions')).toBe(false)
  })
})

describe('loadSettings · 层优先级与失败关闭', () => {
  it('managed 层坏了拒绝启动，而不是静默降级', async () => {
    const file = ws.abs('managed.json')
    await ws.write('managed.json', '{bad json')
    process.env['MOD_AGENT_MANAGED_SETTINGS'] = file
    await expect(loadSettings({ cwd: ws.root, homeDir: home })).rejects.toThrow(
      /Managed settings could not be parsed/u,
    )
  })

  it('managed 层有效时优先级最高（覆盖 cli / user）', async () => {
    process.env['MOD_AGENT_MANAGED_SETTINGS'] = ws.abs('managed.json')
    await ws.write('managed.json', JSON.stringify({ model: 'managed-model' }))
    const loaded = await loadSettings({
      cwd: ws.root,
      homeDir: home,
      cliSettings: JSON.stringify({ model: 'cli-model' }),
    })
    expect(loaded.settings.model).toBe('managed-model')
    expect(loaded.layers.map((item) => item.name)).toEqual(['managed', 'cli'])
  })

  it('--settings 支持内联 JSON 与文件路径；坏了只警告', async () => {
    const inline = await loadSettings({
      cwd: ws.root,
      homeDir: home,
      cliSettings: JSON.stringify({ permissionMode: 'plan' }),
    })
    expect(inline.settings.permissionMode).toBe('plan')

    await ws.write('cli.json', JSON.stringify({ model: 'from-file' }))
    const file = await loadSettings({
      cwd: ws.root,
      homeDir: home,
      cliSettings: ws.abs('cli.json'),
    })
    expect(file.settings.model).toBe('from-file')

    const broken = await loadSettings({ cwd: ws.root, homeDir: home, cliSettings: '{bad' })
    expect(broken.warnings.join('\n')).toContain('--settings could not be parsed')
  })

  it('未信任工作区：跳过 team/project 层并给出可操作提示', async () => {
    await ws.write('.mod/settings.json', JSON.stringify({ model: 'team-model' }))
    await ws.write('settings.local.json', JSON.stringify({ model: 'local-model' }))

    const skipped = await loadSettings({ cwd: ws.root, homeDir: home, workspaceTrusted: false })
    expect(skipped.settings.model).toBeUndefined()
    expect(skipped.warnings).toHaveLength(2)
    expect(skipped.warnings.join('\n')).toContain('--trust-workspace')

    const trusted = await loadSettings({ cwd: ws.root, homeDir: home, workspaceTrusted: true })
    expect(trusted.layers.map((item) => item.name)).toEqual(['team', 'project'])
    expect(trusted.settings.model).toBe('team-model')
  })

  it('user 层不依赖工作区信任；team/project 的坏文件只警告', async () => {
    await fs.mkdir(path.join(home, '.mod'), { recursive: true })
    await fs.writeFile(
      path.join(home, '.mod', 'settings.json'),
      JSON.stringify({ model: 'user-model' }),
    )
    await ws.write('.mod/settings.json', JSON.stringify({ baseUrl: 'ftp://nope' }))

    const loaded = await loadSettings({ cwd: ws.root, homeDir: home, workspaceTrusted: true })
    expect(loaded.settings.model).toBe('user-model')
    expect(loaded.warnings.join('\n')).toContain('Skipped')
    expect(loaded.warnings.join('\n')).toContain('baseUrl')
  })

  it('未知字段与凭证字段分别警告，且凭证字段不会被当成配置', async () => {
    await ws.write(
      '.mod/settings.json',
      JSON.stringify({ model: 'm', apiKey: 'sk-x', typoField: true }),
    )
    const loaded = await loadSettings({ cwd: ws.root, homeDir: home, workspaceTrusted: true })
    const text = loaded.warnings.join('\n')
    expect(text).toContain('疑似凭证字段 apiKey')
    expect(text).toContain('未知配置字段')
    expect(loaded.settings).not.toHaveProperty('apiKey')
  })
})

describe('saveUserSettings / applyScalarSettingsPatch', () => {
  it('首次写入建目录并落盘，内容是可解析的配置', async () => {
    const file = await saveUserSettings({ model: 'saved-model' }, home)
    expect(file).toBe(userSettingsPath(home))
    await expect(readSettingsFile(file)).resolves.toMatchObject({
      ok: true,
      value: { model: 'saved-model' },
    })
  })

  it('对象递归合并：补一个字段不会抹掉已有嵌套配置', async () => {
    await saveUserSettings(
      { model: 'first', sandbox: { enabled: true, allowedDomains: ['a.com'] } },
      home,
    )
    await saveUserSettings({ sandbox: { networkMode: 'full' } }, home)

    const parsed = await readSettingsFile(userSettingsPath(home))
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        model: 'first',
        sandbox: { enabled: true, networkMode: 'full', allowedDomains: ['a.com'] },
      },
    })
  })

  it('sandbox 资源上限走同一份 schema：memory 容量串与 cpus 上界会被校验', async () => {
    await expect(saveUserSettings({ sandbox: { memory: '2 GB' } }, home)).rejects.toThrow(
      /校验失败/u,
    )
    await expect(saveUserSettings({ sandbox: { cpus: 0 } }, home)).rejects.toThrow(/校验失败/u)
    // `--memory 0` 等于"不限制"，比默认更宽松，必须拒绝
    await expect(saveUserSettings({ sandbox: { memory: '0g' } }, home)).rejects.toThrow(/校验失败/u)
    await saveUserSettings({ sandbox: { cpus: 4, memory: '8g', pidsLimit: 2048 } }, home)
    const parsed = await readSettingsFile(userSettingsPath(home))
    expect(parsed).toMatchObject({
      ok: true,
      value: { sandbox: { cpus: 4, memory: '8g', pidsLimit: 2048 } },
    })
  })

  it('写入前用同一份 schema 校验：坏补丁直接拒绝，不留下半份文件', async () => {
    await expect(saveUserSettings({ baseUrl: 'ftp://bad' }, home)).rejects.toThrow(/校验失败/u)
    await expect(fs.stat(userSettingsPath(home))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('已有文件损坏时拒绝覆盖（先读后写，不能把坏文件当空对象）', async () => {
    const file = userSettingsPath(home)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{bad', 'utf8')
    await expect(saveUserSettings({ model: 'x' }, home)).rejects.toThrow(/无法解析现有/u)
  })

  it('applyScalarSettingsPatch 只同步四个标量，不动其余配置', () => {
    const base = { ...DEFAULT_SETTINGS, model: 'old' }
    const next = applyScalarSettingsPatch(base, {
      model: 'new',
      provider: 'openai-compat',
      baseUrl: 'https://example.com',
      authRequired: false,
      // 非标量补丁不应影响本次运行的内存配置
      permissionMode: 'auto',
    })

    expect(next.model).toBe('new')
    expect(next.provider).toBe('openai-compat')
    expect(next.baseUrl).toBe('https://example.com')
    expect(next.authRequired).toBe(false)
    expect(next.permissionMode).toBe(DEFAULT_SETTINGS.permissionMode)
  })

  it('路径辅助函数固定指向 ~/.mod/settings.json', () => {
    expect(userSettingsPath('/home/u')).toBe(path.join('/home/u', '.mod', 'settings.json'))
    expect(displaySettingsPath()).toBe('~/.mod/settings.json')
  })
})
