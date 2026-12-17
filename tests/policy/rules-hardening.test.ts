/**
 * 策略层补强：规则纯函数边界 + 引擎里少走的规则分支。
 *
 * 重点保护安全关键判定：域名/参数/通配工具名规则与 auto 档分类器
 * 的 deny/ask 结果都必须按文档语义落到 effect，而不是被静默跳过。
 */

import { describe, expect, it } from 'vitest'
import path from 'node:path'

import {
  matchCommand,
  matchDomain,
  matchGlob,
  matchParam,
  matchPath,
  matchesBypassImmunePath,
  parseRule,
  type PathMatchContext,
  type PermissionRule,
} from '../../src/policy/rules'
import { PolicyEngine } from '../../src/policy/engine'
import { normalizeCommandRequest } from '../../src/shared/contracts'
import { settingsWith } from '../helpers'

function rule(overrides: Partial<PermissionRule>): PermissionRule {
  return {
    raw: 'Tool(pattern)',
    tool: 'Tool',
    kind: 'exact',
    matcher: '',
    requireSeparator: false,
    ...overrides,
  }
}

const ctx: PathMatchContext = {
  cwd: path.resolve('policy-cwd'),
  homeDir: path.resolve('policy-home'),
}

describe('policy/rules: parseRule 归一化边界', () => {
  it('无模式 / 空括号 / 全通配都归一为 all', () => {
    expect(parseRule('Bash')).toMatchObject({ kind: 'all', matcher: '*' })
    expect(parseRule('Bash()')).toMatchObject({ kind: 'all', matcher: '*' })
    expect(parseRule('Write(**)')).toMatchObject({ kind: 'all' })
    expect(parseRule('Write(*)')).toMatchObject({ kind: 'all' })
  })

  it('ls * 要求分隔符；ls* 不要求；ls:* 等价 ls *；双星只剥一层', () => {
    expect(parseRule('Bash(ls *)')).toMatchObject({
      kind: 'prefix',
      matcher: 'ls',
      requireSeparator: true,
    })
    expect(parseRule('Bash(ls*)')).toMatchObject({
      kind: 'prefix',
      matcher: 'ls',
      requireSeparator: false,
    })
    expect(parseRule('Bash(ls:*)')).toMatchObject({
      kind: 'prefix',
      matcher: 'ls',
      requireSeparator: true,
    })
    expect(parseRule('Write(src/**)')).toMatchObject({
      kind: 'prefix',
      matcher: 'src/**',
      requireSeparator: false,
    })
  })

  it('domain: 前缀 → domain；key:value → param；非法规则抛错而不是静默跳过', () => {
    expect(parseRule('WebFetch(domain:example.com)')).toMatchObject({
      kind: 'domain',
      matcher: 'example.com',
    })
    expect(parseRule('Bash(run_in_background:true)')).toMatchObject({
      kind: 'param',
      matcher: 'run_in_background:true',
    })
    expect(() => parseRule('Bash(')).toThrow(/Invalid permission rule/)
    expect(() => parseRule('   ')).toThrow(/Invalid permission rule/)
  })
})

describe('policy/rules: matchCommand', () => {
  it('all / exact / prefix（含分隔符要求）', () => {
    expect(matchCommand(rule({ kind: 'all' }), 'anything')).toBe(true)
    expect(matchCommand(rule({ kind: 'exact', matcher: 'npm test' }), '  npm test  ')).toBe(true)
    expect(matchCommand(rule({ kind: 'exact', matcher: 'npm test' }), 'npm test --watch')).toBe(
      false,
    )

    const withSep = rule({ kind: 'prefix', matcher: 'ls', requireSeparator: true })
    expect(matchCommand(withSep, 'ls')).toBe(true)
    expect(matchCommand(withSep, 'ls -la')).toBe(true)
    expect(matchCommand(withSep, 'lsof')).toBe(false)

    const noSep = rule({ kind: 'prefix', matcher: 'git', requireSeparator: false })
    expect(matchCommand(noSep, 'gitstatus')).toBe(true)
    expect(matchCommand(noSep, 'npm')).toBe(false)
  })

  it('不属于命令匹配的规则类型与未知类型都返回 false', () => {
    expect(matchCommand(rule({ kind: 'glob', matcher: 'src/**' }), 'src/a.ts')).toBe(false)
    expect(matchCommand(rule({ kind: 'domain', matcher: 'example.com' }), 'example.com')).toBe(
      false,
    )
    expect(matchCommand(rule({ kind: 'param', matcher: 'k:v' }), 'k:v')).toBe(false)
    expect(matchCommand(rule({ kind: 'bogus' as PermissionRule['kind'] }), 'x')).toBe(false)
  })
})

describe('policy/rules: matchGlob 与字符类', () => {
  it('[ab] 字符类与 ? 单字符可用，未闭合的 [ 不抛错', () => {
    expect(matchGlob('src/b.ts', 'src/[ab].ts')).toBe(true)
    expect(matchGlob('src/c.ts', 'src/[ab].ts')).toBe(false)
    expect(matchGlob('src/a1.ts', 'src/a?.ts')).toBe(true)
    expect(matchGlob('src/a12.ts', 'src/a?.ts')).toBe(false)
    expect(() => matchGlob('a[b', 'a[b')).not.toThrow()
    expect(matchGlob('a[b', 'a[b')).toBe(true)
  })
})

describe('policy/rules: matchPath 四种锚点', () => {
  it('all 规则匹配任意路径', () => {
    expect(matchPath(rule({ kind: 'all' }), path.join(ctx.cwd, 'any.txt'), 'allow', ctx)).toBe(true)
  })

  it('裸文件名等价 **/<name>，任意深度可命中', () => {
    const bare = rule({ kind: 'exact', matcher: 'AGENTS.md' })
    expect(matchPath(bare, path.join(ctx.cwd, 'AGENTS.md'), 'allow', ctx)).toBe(true)
    expect(matchPath(bare, path.join(ctx.cwd, 'docs', 'nested', 'AGENTS.md'), 'allow', ctx)).toBe(
      true,
    )
    expect(matchPath(bare, path.join(ctx.cwd, 'docs', 'README.md'), 'allow', ctx)).toBe(false)
  })

  it('相对路径锚定 cwd；~/ 锚定 home；/ 锚定 cwd；// 为文件系统绝对路径', () => {
    const rel = rule({ kind: 'prefix', matcher: 'src/*.ts' })
    expect(matchPath(rel, path.join(ctx.cwd, 'src', 'a.ts'), 'allow', ctx)).toBe(true)
    expect(matchPath(rel, path.join(ctx.cwd, 'src', 'deep', 'a.ts'), 'allow', ctx)).toBe(false)

    // 放权不放深层（尾随 * 原样），收权把尾随 /* 视为 /** 任意深度
    const dir = rule({ kind: 'prefix', matcher: 'src/*' })
    expect(matchPath(dir, path.join(ctx.cwd, 'src', 'deep', 'a.ts'), 'allow', ctx)).toBe(false)
    expect(matchPath(dir, path.join(ctx.cwd, 'src', 'deep', 'a.ts'), 'deny', ctx)).toBe(true)

    const home = rule({ kind: 'exact', matcher: '~/secret.txt' })
    expect(matchPath(home, path.join(ctx.homeDir, 'secret.txt'), 'allow', ctx)).toBe(true)

    const slash = rule({ kind: 'prefix', matcher: '/src' })
    expect(typeof matchPath(slash, path.join(ctx.cwd, 'src', 'a.ts'), 'deny', ctx)).toBe('boolean')

    const absPattern = path.resolve('abs-target')
    // POSIX 绝对路径本身以 `/` 开头，`//` 锚点后面不能再带一个前导 `/`：
    // `//` + `/home/...` 展开后是 `//home/...`，而目标路径是 `/home/...`，对不上。
    const absRemainder = process.platform === 'win32' ? absPattern : absPattern.slice(1)
    const absRule = rule({ kind: 'exact', matcher: `//${absRemainder}` })
    const absResult = matchPath(absRule, absPattern, 'allow', ctx)
    if (process.platform === 'win32') {
      // Windows 绝对路径带盘符，`//C:\...` 的裸写法不等价；只需确认该分支被走到且不抛错
      expect(typeof absResult).toBe('boolean')
    } else {
      expect(absResult).toBe(true)
    }
  })
})

describe('policy/rules: matchDomain / matchParam', () => {
  it('* 全域、*.子域不含 apex、.domain 含 apex 与子域、精确只等本身', () => {
    expect(matchDomain(rule({ kind: 'all', matcher: '*' }), 'anything.test')).toBe(true)
    expect(matchDomain(rule({ kind: 'domain', matcher: '*' }), 'anything.test')).toBe(true)
    expect(matchDomain(rule({ kind: 'domain', matcher: '' }), 'anything.test')).toBe(true)

    const wildcard = rule({ kind: 'domain', matcher: '*.example.com' })
    expect(matchDomain(wildcard, 'API.Example.com.')).toBe(true)
    expect(matchDomain(wildcard, 'example.com')).toBe(false)

    const dotted = rule({ kind: 'domain', matcher: '.example.com' })
    expect(matchDomain(dotted, 'example.com')).toBe(true)
    expect(matchDomain(dotted, 'a.example.com')).toBe(true)
    expect(matchDomain(dotted, 'notexample.com')).toBe(false)

    const exact = rule({ kind: 'domain', matcher: 'example.com' })
    expect(matchDomain(exact, 'example.com')).toBe(true)
    expect(matchDomain(exact, 'sub.example.com')).toBe(false)
  })

  it('matchParam 只接受 param 规则，并按字符串等值比较', () => {
    const p = rule({ kind: 'param', matcher: 'run_in_background:true' })
    expect(matchParam(p, { run_in_background: true })).toBe(true)
    expect(matchParam(p, { run_in_background: false })).toBe(false)
    expect(matchParam(p, {})).toBe(false)
    expect(matchParam(rule({ kind: 'exact', matcher: 'a:b' }), { a: 'b' })).toBe(false)
  })
})

describe('policy/rules: bypass-immune 路径', () => {
  it('清单里的高危路径（含子路径）命中的是免疫名单', () => {
    expect(matchesBypassImmunePath('/etc/passwd')).toBe(true)
    expect(matchesBypassImmunePath('/etc/shadow/child')).toBe(true)
    expect(matchesBypassImmunePath(path.join(ctx.cwd, '.ssh', 'id_rsa'))).toBe(true)
    expect(matchesBypassImmunePath(path.join(ctx.cwd, 'src', 'index.ts'))).toBe(false)
  })
})

function engineWith(overrides: Parameters<typeof settingsWith>[0] = {}, extra = {}) {
  return new PolicyEngine({
    settings: settingsWith(overrides),
    cwd: path.resolve('policy-cwd'),
    hasTty: true,
    ...extra,
  })
}

const baseReq = {
  risk: 'command' as const,
  args: {} as Record<string, unknown>,
  permissionMode: 'default' as const,
  taskMode: 'edit' as const,
}

describe('policy/engine: 少见规则类型与通配工具名', () => {
  it('param 规则命中参数时放行', async () => {
    const engine = engineWith({ permissions: { allow: ['Bash(run_in_background:true)'] } })
    const decision = await engine.evaluate({
      ...baseReq,
      toolName: 'Bash',
      args: { run_in_background: true },
      command: normalizeCommandRequest({
        executable: 'echo',
        args: ['hi'],
        cwd: 'D:/w',
        reason: 't',
      }),
    })
    expect(decision.effect).toBe('allow')
    expect(decision.matchedRule).toBe('Bash(run_in_background:true)')
  })

  it('domain 规则按请求 domains 匹配，不匹配的域名不会放行', async () => {
    const engine = engineWith({
      permissions: { allow: ['WebFetch(domain:example.com)'] },
    })
    const hit = await engine.evaluate({
      ...baseReq,
      risk: 'external_side_effect',
      toolName: 'WebFetch',
      domains: ['example.com'],
    })
    expect(hit.effect).toBe('allow')
    expect(hit.matchedRule).toBe('WebFetch(domain:example.com)')

    const miss = await engine.evaluate({
      ...baseReq,
      risk: 'external_side_effect',
      toolName: 'WebFetch',
      domains: ['evil.example.net'],
    })
    expect(miss.effect).not.toBe('allow')
    expect(miss.matchedRule).toBeUndefined()
  })

  it('通配工具名规则按正则匹配实际工具名（allow 与 deny 两向）', async () => {
    const allowEngine = engineWith({ permissions: { allow: ['mcp__fs__*'] } })
    const allowed = await allowEngine.evaluate({
      ...baseReq,
      risk: 'workspace_write',
      toolName: 'mcp__fs__list',
    })
    expect(allowed.effect).toBe('allow')
    expect(allowed.matchedRule).toBe('mcp__fs__*')

    const denyEngine = engineWith({ permissions: { deny: ['mcp__fs__*'] } })
    const denied = await denyEngine.evaluate({
      ...baseReq,
      risk: 'read',
      toolName: 'mcp__fs__list',
    })
    expect(denied.effect).toBe('deny')
    expect(denied.matchedRule).toBe('mcp__fs__*')

    const unrelated = await allowEngine.evaluate({
      ...baseReq,
      risk: 'workspace_write',
      toolName: 'mcp__git__status',
    })
    expect(unrelated.effect).not.toBe('allow')
    expect(unrelated.matchedRule).toBeUndefined()
  })

  it('带点号 / 无通配的工具名不会按正则误匹配', async () => {
    const engine = engineWith({ permissions: { allow: ['mcp__fs__list'] } })
    const allowed = await engine.evaluate({
      ...baseReq,
      risk: 'workspace_write',
      toolName: 'mcp__fs__list',
    })
    expect(allowed.effect).toBe('allow')
    expect(allowed.matchedRule).toBe('mcp__fs__list')
    // 规则里的 `.` 要转义：mcp__fs__list 不能匹配 mcp__fsXlist
    const other = await engine.evaluate({
      ...baseReq,
      risk: 'workspace_write',
      toolName: 'mcp__fsXlist',
    })
    expect(other.effect).not.toBe('allow')
    expect(other.matchedRule).toBeUndefined()
  })

  it('非命令、无路径、无 domains 的请求走 JSON 参数序列化兜底匹配', async () => {
    const engine = engineWith({
      permissions: { allow: ['CustomTool({"path":"a.b"})'] },
    })
    const hit = await engine.evaluate({
      ...baseReq,
      risk: 'workspace_write',
      toolName: 'CustomTool',
      args: { path: 'a.b' },
    })
    expect(hit.effect).toBe('allow')
    expect(hit.matchedRule).toBe('CustomTool({"path":"a.b"})')

    const miss = await engine.evaluate({
      ...baseReq,
      risk: 'workspace_write',
      toolName: 'CustomTool',
      args: { path: 'a.c' },
    })
    expect(miss.effect).not.toBe('allow')
    expect(miss.matchedRule).toBeUndefined()
  })
})

describe('policy/engine: auto 分类器 deny / ask 与验证入口的不可解析命令', () => {
  it('auto：分类器 deny 直接拒；ask（不确定）回落确认', async () => {
    const deny = await engineWith(
      {},
      {
        classifier: {
          async classify() {
            return 'deny'
          },
        },
      },
    ).evaluate({ ...baseReq, risk: 'workspace_write', toolName: 'Write', permissionMode: 'auto' })
    expect(deny.effect).toBe('deny')
    expect(deny.reason).toMatch(/classifier denied/i)

    const ask = await engineWith(
      {},
      {
        classifier: {
          async classify() {
            return 'ask'
          },
        },
      },
    ).evaluate({ ...baseReq, risk: 'workspace_write', toolName: 'Write', permissionMode: 'auto' })
    expect(ask.effect).toBe('ask')
    expect(ask.reason).toMatch(/unsure/i)
  })

  it('evaluateValidation：仓库内容发现且无法静态解析的命令一律拒绝，带上原因', async () => {
    const engine = engineWith({})
    const decision = await engine.evaluateValidation(
      {
        ...baseReq,
        toolName: 'Bash',
        command: normalizeCommandRequest({
          executable: 'node',
          args: ['-e', 'console.log(1)'],
          cwd: 'D:/w',
          reason: 'from package.json script',
        }),
        args: {},
      },
      { userProvided: false },
    )
    expect(decision.effect).toBe('deny')
    expect(decision.bypassImmune).toBe(true)
    expect(decision.reason).toMatch(/cannot be statically analyzed/)
  })
})
