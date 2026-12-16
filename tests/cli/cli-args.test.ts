/**
 * 命令行参数工具（`src/cli/args.ts`）的边界用例。
 *
 * 这些函数都在"命令注册"与"实际执行"之间，出错时表现为"看起来生效了、其实没生效"
 * 或"错误提示把密钥抄了一遍"，很难从端到端输出里定位。因此这里直接测纯函数：
 * - `-C` 被子命令吞掉时仍能解析出工作区；
 * - `--base-url` 拒绝内嵌凭证、非 http(s) 与非法 URL；
 * - 预算参数拒绝 NaN / 0 / 负数，且小数向下取整；
 * - 失败分流对"缺凭证 / 缺模型"给整段说明，其余压成一行错误码。
 */

import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  applyModelOverrides,
  buildBudgetOverride,
  defaultStateFile,
  findResumableTask,
  isCommanderError,
  readVersion,
  reportFailure,
  resolveCwd,
} from '../../src/cli/args'
import { createMemoryIo } from '../../src/cli/io'
import type { CliSession } from '../../src/cli/session'
import { AppError } from '../../src/shared/errors'
import { settingsWith } from '../helpers'

/** 只实现 resolveCwd 用到的那一小部分 commander 契约。 */
function commandWith(opts: { cwd?: string }): { opts: () => { cwd?: string } } {
  return { opts: () => opts }
}

function sessionWithTasks(tasks: unknown[]): CliSession {
  return {
    runtime: { store: { listTasks: async () => tasks } },
  } as unknown as CliSession
}

describe('cli/args · resolveCwd', () => {
  const fallback = path.join(path.sep, 'fallback')

  it('子命令自己的 -C 优先', () => {
    expect(resolveCwd({ cwd: '/own' }, commandWith({ cwd: '/global' }) as never, fallback)).toBe(
      '/own',
    )
  })

  it('子命令没有 -C 时取 program.opts()（commander 会把它放到根命令上）', () => {
    expect(resolveCwd({}, commandWith({ cwd: '/global' }) as never, fallback)).toBe('/global')
  })

  it('两处都没有时回落到调用方给的默认目录', () => {
    expect(resolveCwd({}, commandWith({}) as never, fallback)).toBe(fallback)
  })

  it('非对象或 cwd 不是字符串时不被当成目录（防止 [object Object] 当路径用）', () => {
    expect(resolveCwd(undefined, commandWith({}) as never, fallback)).toBe(fallback)
    expect(resolveCwd({ cwd: 42 }, commandWith({}) as never, fallback)).toBe(fallback)
  })
})

describe('cli/args · defaultStateFile', () => {
  it('状态库固定落在 ~/.mod，不写进工作区', () => {
    const file = defaultStateFile('/repo', { HOME: '/home/me' })
    expect(file).toBe(path.join('/home/me', '.mod', 'state.sqlite'))
    expect(file.startsWith('/repo')).toBe(false)
  })

  it('homeDir 入参优先于环境变量', () => {
    expect(
      defaultStateFile('/repo', { HOME: '/env/home', USERPROFILE: '/env/win' }, '/explicit'),
    ).toBe(path.join('/explicit', '.mod', 'state.sqlite'))
  })

  it('HOME 缺失时退回 USERPROFILE（Windows）', () => {
    expect(defaultStateFile('/repo', { USERPROFILE: 'C:\\Users\\me' })).toBe(
      path.join('C:\\Users\\me', '.mod', 'state.sqlite'),
    )
  })
})

describe('cli/args · findResumableTask', () => {
  const root = path.join(path.sep, 'repo')

  it('只挑同一工作区里未终结的任务，取最近更新的一条', async () => {
    const session = sessionWithTasks([
      { id: 'old', workspaceRoot: root, status: 'paused', updatedAt: '2026-12-01T00:00:00Z' },
      { id: 'new', workspaceRoot: root, status: 'executing', updatedAt: '2026-12-11T00:00:00Z' },
      { id: 'done', workspaceRoot: root, status: 'completed', updatedAt: '2026-12-12T00:00:00Z' },
      {
        id: 'other',
        workspaceRoot: path.join(path.sep, 'other'),
        status: 'paused',
        updatedAt: '2026-12-13T00:00:00Z',
      },
    ])
    await expect(findResumableTask(session, root)).resolves.toBe('new')
  })

  it('四个终态都不算可恢复（completed / failed / cancelled / expired）', async () => {
    const session = sessionWithTasks([
      { id: 'a', workspaceRoot: root, status: 'completed', updatedAt: '1' },
      { id: 'b', workspaceRoot: root, status: 'failed', updatedAt: '2' },
      { id: 'c', workspaceRoot: root, status: 'cancelled', updatedAt: '3' },
      { id: 'd', workspaceRoot: root, status: 'expired', updatedAt: '4' },
    ])
    await expect(findResumableTask(session, root)).resolves.toBeUndefined()
  })

  it('工作区按 resolve 后比较：相对路径与尾斜杠不产生假匹配', async () => {
    const session = sessionWithTasks([
      { id: 'same', workspaceRoot: `${root}${path.sep}`, status: 'paused', updatedAt: '1' },
    ])
    await expect(findResumableTask(session, root)).resolves.toBe('same')
  })
})

describe('cli/args · applyModelOverrides', () => {
  const base = settingsWith({})

  it('没有任何覆盖时返回原对象，不做无意义的拷贝', () => {
    expect(applyModelOverrides(base, {})).toEqual({ ok: true, settings: base })
  })

  it('provider 接受大小写、别名与带后缀的写法', () => {
    const anthropic = applyModelOverrides(base, { provider: ' Claude ' })
    expect(anthropic).toMatchObject({ ok: true })
    if (anthropic.ok) expect(anthropic.settings.provider).toBe('anthropic')

    const compat = applyModelOverrides(base, { provider: 'OpenAI' })
    expect(compat).toMatchObject({ ok: true })
    if (compat.ok) expect(compat.settings.provider).toBe('openai-compat')
  })

  it('未知 provider 明确拒绝并列出可选值', () => {
    const result = applyModelOverrides(base, { provider: 'gemini' })
    expect(result).toEqual({
      ok: false,
      error: '--provider 非法：gemini（可选 anthropic | openai-compat）',
    })
  })

  it('baseUrl 去掉尾部斜杠，并写入 settings', () => {
    const result = applyModelOverrides(base, { baseUrl: ' https://api.example.com/v1/// ' })
    expect(result).toMatchObject({ ok: true })
    if (result.ok) expect(result.settings.baseUrl).toBe('https://api.example.com/v1')
  })

  it('baseUrl 拒绝空串、非 http(s)、非法 URL', () => {
    expect(applyModelOverrides(base, { baseUrl: '   ' })).toEqual({
      ok: false,
      error: '--base-url 不能为空',
    })
    expect(applyModelOverrides(base, { baseUrl: 'ftp://example.com' })).toEqual({
      ok: false,
      error: '--base-url 必须是 http(s) 地址',
    })
    expect(applyModelOverrides(base, { baseUrl: 'not a url' })).toEqual({
      ok: false,
      error: '--base-url 不是合法地址（需要 http(s) URL）',
    })
  })

  it('baseUrl 内嵌 user:pass 一律拒绝，且错误信息不回显原文', () => {
    const embedded = 'https://user:secret@example.com/v1'
    const result = applyModelOverrides(base, { baseUrl: embedded })
    expect(result).toEqual({
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials.json',
    })
    expect(JSON.stringify(result)).not.toContain('secret')
  })

  it('只有用户名没有密码同样拒绝（URL 解析后 username 非空）', () => {
    const result = applyModelOverrides(base, { baseUrl: 'https://user@example.com' })
    expect(result.ok).toBe(false)
  })

  it('model 去空白后必须非空', () => {
    expect(applyModelOverrides(base, { model: '   ' })).toEqual({
      ok: false,
      error: '--model 不能为空',
    })
    const ok = applyModelOverrides(base, { model: ' claude-sonnet-4 ' })
    expect(ok).toMatchObject({ ok: true })
    if (ok.ok) expect(ok.settings.model).toBe('claude-sonnet-4')
  })

  it('三项同时给出时依次叠加，前一项失败即整体失败', () => {
    const result = applyModelOverrides(base, {
      provider: 'openai',
      baseUrl: 'https://gw.example.com',
      model: 'gpt-4o-mini',
    })
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.settings).toMatchObject({
      provider: 'openai-compat',
      baseUrl: 'https://gw.example.com',
      model: 'gpt-4o-mini',
    })

    const failed = applyModelOverrides(base, {
      provider: 'openai',
      baseUrl: '',
      model: 'gpt-4o-mini',
    })
    expect(failed.ok).toBe(false)
  })
})

describe('cli/args · buildBudgetOverride', () => {
  it('没有预算参数时返回 undefined（而不是空对象）', () => {
    expect(buildBudgetOverride({})).toBeUndefined()
  })

  it('maxRounds 必须是正有限数，小数向下取整', () => {
    expect(buildBudgetOverride({ maxRounds: '7.9' })).toEqual({ maxRounds: 7 })
    expect(() => buildBudgetOverride({ maxRounds: '0' })).toThrow('--max-rounds 非法：0')
    expect(() => buildBudgetOverride({ maxRounds: '-3' })).toThrow('--max-rounds 非法：-3')
    expect(() => buildBudgetOverride({ maxRounds: 'abc' })).toThrow('--max-rounds 非法：abc')
  })

  it('maxCost 允许 0（明确表示"不允许花钱"），拒绝负数与 NaN', () => {
    expect(buildBudgetOverride({ maxCost: '0' })).toEqual({ maxCostUsd: 0 })
    expect(buildBudgetOverride({ maxCost: '1.25' })).toEqual({ maxCostUsd: 1.25 })
    expect(() => buildBudgetOverride({ maxCost: '-0.1' })).toThrow('--max-cost 非法：-0.1')
    expect(() => buildBudgetOverride({ maxCost: 'x' })).toThrow('--max-cost 非法：x')
  })

  it('两项一起给出时合并成一个 partial', () => {
    expect(buildBudgetOverride({ maxRounds: '3', maxCost: '0.5' })).toEqual({
      maxRounds: 3,
      maxCostUsd: 0.5,
    })
  })
})

describe('cli/args · reportFailure', () => {
  it('普通 Error：压成一行，不带错误码', () => {
    const io = createMemoryIo()
    expect(reportFailure(io, new Error('disk full'))).toBe(1)
    expect(io.stderrText()).toBe('[失败] disk full\n')
  })

  it('非 Error 值也能给出可读文本', () => {
    const io = createMemoryIo()
    reportFailure(io, 'boom')
    expect(io.stderrText()).toBe('[失败] boom\n')
  })

  it('缺模型：整段说明直接给用户，不压成错误码', () => {
    const io = createMemoryIo()
    const err = new AppError('INVALID_INPUT', '未指定模型；请用 --model 或 mod models use', {
      details: { reason: 'missing_model' },
    })
    expect(reportFailure(io, err)).toBe(1)
    expect(io.stderrText()).toBe('未指定模型；请用 --model 或 mod models use\n')
  })

  it('缺凭证：保留完整引导，不加 [失败] 前缀', () => {
    const io = createMemoryIo()
    const err = new AppError('MODEL_AUTH_FAILED', '缺少 ANTHROPIC_API_KEY，运行 mod set-key', {
      details: { reason: 'missing_credentials' },
    })
    reportFailure(io, err)
    expect(io.stderrText()).toBe('缺少 ANTHROPIC_API_KEY，运行 mod set-key\n')
  })

  it('鉴权失败（非缺凭证）：带错误码并给 /doctor 提示', () => {
    const io = createMemoryIo()
    reportFailure(io, new AppError('MODEL_AUTH_FAILED', 'HTTP 401'))
    expect(io.stderrText()).toContain('[失败] MODEL_AUTH_FAILED HTTP 401')
    expect(io.stderrText()).toContain('运行 /doctor')
  })

  it('其它 AppError：带错误码一行', () => {
    const io = createMemoryIo()
    reportFailure(io, new AppError('PATCH_CONFLICT', 'file changed'))
    expect(io.stderrText()).toBe('[失败] PATCH_CONFLICT file changed\n')
  })
})

describe('cli/args · isCommanderError / readVersion', () => {
  it('只认 exitCode 为数字的对象', () => {
    expect(isCommanderError({ exitCode: 2, code: 'unknownOption' })).toBe(true)
    expect(isCommanderError({ exitCode: '2' })).toBe(false)
    expect(isCommanderError(null)).toBe(false)
    expect(isCommanderError(new Error('x'))).toBe(false)
  })

  it('版本号来自构建期注入，与 package.json 一致且非空', () => {
    expect(readVersion()).toBeTruthy()
    expect(readVersion()).not.toBe('0.0.0-dev')
    expect(readVersion()).toMatch(/^\d+\.\d+\.\d+/u)
  })
})
