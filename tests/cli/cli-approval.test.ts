/**
 * 审批与信任交互（`src/cli/approval.ts`）。
 *
 * 两个入口都是 fail-closed：
 * - MCP server 启动：未信任 + 非 TTY 一律不启动；"始终信任"落盘失败时也不启动；
 * - 工作区信任：没有项目设置文件时静默返回 false；非 TTY 不弹框；保存失败按未信任。
 *
 * 这些分支以前只由端到端命令间接覆盖，这里改成"临时 home + 假 IO"直测，
 * 断言既包括返回值，也包括用户看到的提示（否则拒绝会变成"没反应"）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import { createMcpStartupApprover, resolveWorkspaceTrust } from '../../src/cli/approval'
import { createMemoryIo } from '../../src/cli/io'
import type { McpServerStartupRequest } from '../../src/mcp/trust'
import { TrustStore } from '../../src/config/trust-store'
import { createTempWorkspace, type TempWorkspace } from '../helpers'

const FINGERPRINT = 'a'.repeat(64)

let home: TempWorkspace
let workspace: TempWorkspace

beforeEach(async () => {
  home = await createTempWorkspace('mod-approval-home-')
  workspace = await createTempWorkspace('mod-approval-ws-')
})

afterEach(async () => {
  await home.cleanup()
  await workspace.cleanup()
})

function request(overrides: Partial<McpServerStartupRequest> = {}): McpServerStartupRequest {
  return {
    serverName: 'fs-server',
    transport: 'stdio',
    fingerprint: FINGERPRINT,
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    environmentKeys: ['HOME', 'PATH'],
    ...overrides,
  }
}

async function trustedStore(): Promise<TrustStore> {
  const store = new TrustStore(home.root)
  await store.trust(workspace.root, 'fs-server', FINGERPRINT)
  return store
}

describe('approval · MCP 启动审批', () => {
  it('已信任：直接放行，不问人也不打印对话', async () => {
    await trustedStore()
    const io = createMemoryIo({ isTty: true, answers: [] })
    const approve = createMcpStartupApprover(io, {
      workspaceRoot: workspace.root,
      homeDir: home.root,
    })
    await expect(approve(request())).resolves.toBe(true)
    expect(io.stderrText()).toBe('')
  })

  it('未信任 + 非 TTY：拒绝，并说明两条可行路径', async () => {
    const io = createMemoryIo({ isTty: false })
    const approve = createMcpStartupApprover(io, {
      workspaceRoot: workspace.root,
      homeDir: home.root,
    })
    await expect(approve(request())).resolves.toBe(false)
    expect(io.stderrText()).toContain('非交互环境不会启动未信任的 server：fs-server')
    expect(io.stderrText()).toContain('请在交互模式下确认')
  })

  it('交互展示 stdio 的命令、参数与环境变量名，然后按 1 仅本次放行', async () => {
    const io = createMemoryIo({ isTty: true, answers: ['1'] })
    const approve = createMcpStartupApprover(io, {
      workspaceRoot: workspace.root,
      homeDir: home.root,
    })
    await expect(approve(request())).resolves.toBe(true)
    expect(io.stderrText()).toContain('传输：stdio')
    expect(io.stderrText()).toContain('命令：npx')
    expect(io.stderrText()).toContain('参数：["-y","@modelcontextprotocol/server-filesystem"]')
    expect(io.stderrText()).toContain('环境变量名：HOME, PATH')
    expect(io.stderrText()).toContain(`配置指纹：${FINGERPRINT.slice(0, 16)}`)
    // "仅本次"不落盘：下次会再问
    await expect(
      new TrustStore(home.root).isTrusted(workspace.root, 'fs-server', FINGERPRINT),
    ).resolves.toBe(false)
  })

  it('交互展示 http 的地址与请求头名；缺省请求头显示为空而不是 undefined', async () => {
    const io = createMemoryIo({ isTty: true, answers: ['3'] })
    const approve = createMcpStartupApprover(io, {
      workspaceRoot: workspace.root,
      homeDir: home.root,
    })
    await approve(
      request({
        transport: 'http',
        url: 'https://mcp.example.com/rpc',
        headerNames: ['Authorization'],
      }),
    )
    expect(io.stderrText()).toContain('地址：https://mcp.example.com/rpc')
    expect(io.stderrText()).toContain('请求头名称：Authorization')

    const bare = createMemoryIo({ isTty: true, answers: ['3'] })
    await createMcpStartupApprover(bare, {
      workspaceRoot: workspace.root,
      homeDir: home.root,
    })(request({ transport: 'http', url: 'not a url' }))
    expect(bare.stderrText()).toContain('地址：not a url')
    expect(bare.stderrText()).toContain('请求头名称：\n')
    expect(bare.stderrText()).not.toContain('undefined')
  })

  it('选择 2 会保存长期信任；同一配置第二次不再询问', async () => {
    const first = createMemoryIo({ isTty: true, answers: ['2'] })
    const approve = createMcpStartupApprover(first, {
      workspaceRoot: workspace.root,
      homeDir: home.root,
    })
    await expect(approve(request())).resolves.toBe(true)
    expect(first.stderrText()).toContain('已保存 fs-server 的配置指纹')

    const second = createMemoryIo({ isTty: true, answers: [] })
    await expect(
      createMcpStartupApprover(second, { workspaceRoot: workspace.root, homeDir: home.root })(
        request(),
      ),
    ).resolves.toBe(true)
    expect(second.stderrText()).toBe('')
  })

  it('默认值 / 3 / 乱码都按拒绝；乱码额外提示无法识别', async () => {
    for (const answer of ['', '3']) {
      const io = createMemoryIo({ isTty: true, answers: [answer] })
      await expect(
        createMcpStartupApprover(io, { workspaceRoot: workspace.root, homeDir: home.root })(
          request(),
        ),
      ).resolves.toBe(false)
    }
    const junk = createMemoryIo({ isTty: true, answers: ['yes'] })
    await expect(
      createMcpStartupApprover(junk, { workspaceRoot: workspace.root, homeDir: home.root })(
        request(),
      ),
    ).resolves.toBe(false)
    expect(junk.stderrText()).toContain('无法识别 "yes"，按拒绝处理')
  })

  it('信任记录损坏：提示后仍可临时放行，但"始终信任"必须失败且不启动', async () => {
    await fs.mkdir(path.join(home.root, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home.root, '.mod', 'settings.json'), '{broken', 'utf8')

    const temp = createMemoryIo({ isTty: true, answers: ['1'] })
    await expect(
      createMcpStartupApprover(temp, { workspaceRoot: workspace.root, homeDir: home.root })(
        request(),
      ),
    ).resolves.toBe(true)
    expect(temp.stderrText()).toContain('无法读取信任记录')
    expect(temp.stderrText()).toContain('只能临时允许')

    const always = createMemoryIo({ isTty: true, answers: ['2'] })
    await expect(
      createMcpStartupApprover(always, { workspaceRoot: workspace.root, homeDir: home.root })(
        request(),
      ),
    ).resolves.toBe(false)
    expect(always.stderrText()).toContain('信任记录不可用，未保存长期信任；server 不会启动')
  })
})

describe('approval · 工作区信任', () => {
  async function writeProjectSettings(name = '.mod/settings.json'): Promise<void> {
    const target = path.join(workspace.root, name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, '{}', 'utf8')
  }

  it('已信任的工作区直接返回 true，不要求项目设置存在', async () => {
    await new TrustStore(home.root).trustWorkspace(workspace.root)
    const io = createMemoryIo({ isTty: false })
    await expect(
      resolveWorkspaceTrust(io, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(true)
    expect(io.stderrText()).toBe('')
  })

  it('--trust-workspace（explicitTrust）保存信任并返回 true', async () => {
    const io = createMemoryIo({ isTty: false })
    await expect(
      resolveWorkspaceTrust(io, {
        workspaceRoot: workspace.root,
        homeDir: home.root,
        explicitTrust: true,
      }),
    ).resolves.toBe(true)
    expect(io.stderrText()).toContain('已信任当前工作区。')
    await expect(new TrustStore(home.root).isWorkspaceTrusted(workspace.root)).resolves.toBe(true)
  })

  it('没有项目设置文件且未显式信任：静默 false（不打扰普通仓库）', async () => {
    const io = createMemoryIo({ isTty: true, answers: [] })
    await expect(
      resolveWorkspaceTrust(io, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(false)
    expect(io.stderrText()).toBe('')
  })

  it('有项目设置 + 非 TTY：拒绝加载，并提示 --trust-workspace', async () => {
    await writeProjectSettings()
    const io = createMemoryIo({ isTty: false })
    await expect(
      resolveWorkspaceTrust(io, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(false)
    expect(io.stderrText()).toContain('团队/项目设置未加载')
    expect(io.stderrText()).toContain('--trust-workspace')
  })

  it('交互选择 1 = 仅本次加载；选择 2 = 保存信任；两者都列出命中的文件', async () => {
    await writeProjectSettings('.mod/settings.json')
    await writeProjectSettings('settings.local.json')

    const once = createMemoryIo({ isTty: true, answers: ['1'] })
    await expect(
      resolveWorkspaceTrust(once, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(true)
    expect(once.stderrText()).toContain(`  - ${path.join('.mod', 'settings.json')}`)
    expect(once.stderrText()).toContain('  - settings.local.json')
    expect(once.stderrText()).toContain('它们仍不能绕过 MCP 单独启动审批。')
    expect(once.stderrText()).toContain('仅对本次运行有效，下次启动仍会询问')
    await expect(new TrustStore(home.root).isWorkspaceTrusted(workspace.root)).resolves.toBe(false)

    const always = createMemoryIo({ isTty: true, answers: ['2'] })
    await expect(
      resolveWorkspaceTrust(always, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(true)
    expect(always.stderrText()).toContain('已保存当前工作区信任。')
    expect(always.stderrText()).toContain('~/.mod/settings.json')
    await expect(new TrustStore(home.root).isWorkspaceTrusted(workspace.root)).resolves.toBe(true)
  })

  it('全角数字 "２" 按 2 处理（中文输入法下仍能保存长期信任）', async () => {
    await writeProjectSettings()
    const io = createMemoryIo({ isTty: true, answers: ['２'] })
    await expect(
      resolveWorkspaceTrust(io, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(true)
    expect(io.stderrText()).toContain('已保存当前工作区信任。')
    await expect(new TrustStore(home.root).isWorkspaceTrusted(workspace.root)).resolves.toBe(true)
  })

  it('3 / 回车 / 乱码都按不加载（fail-closed），乱码要给出明确提示', async () => {
    await writeProjectSettings()
    for (const answer of ['3', '', 'x']) {
      const io = createMemoryIo({ isTty: true, answers: [answer] })
      await expect(
        resolveWorkspaceTrust(io, { workspaceRoot: workspace.root, homeDir: home.root }),
        `answer=${answer}`,
      ).resolves.toBe(false)
      if (answer === 'x') expect(io.stderrText()).toContain('无法识别 "x"')
      else expect(io.stderrText()).not.toContain('无法识别')
    }
  })

  it('信任记录损坏：提示不可用；选择 2 时明确不保存、不加载', async () => {
    await writeProjectSettings()
    await fs.mkdir(path.join(home.root, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home.root, '.mod', 'settings.json'), '{oops', 'utf8')

    const io = createMemoryIo({ isTty: true, answers: ['2'] })
    await expect(
      resolveWorkspaceTrust(io, { workspaceRoot: workspace.root, homeDir: home.root }),
    ).resolves.toBe(false)
    expect(io.stderrText()).toContain('无法读取信任记录')
    expect(io.stderrText()).toContain('信任记录不可用，未保存长期信任；项目设置不会加载。')
  })

  it('explicitTrust 但信任记录损坏：保存失败，按未信任处理', async () => {
    await fs.mkdir(path.join(home.root, '.mod'), { recursive: true })
    await fs.writeFile(path.join(home.root, '.mod', 'settings.json'), '{oops', 'utf8')
    const io = createMemoryIo({ isTty: false })
    await expect(
      resolveWorkspaceTrust(io, {
        workspaceRoot: workspace.root,
        homeDir: home.root,
        explicitTrust: true,
      }),
    ).resolves.toBe(false)
    expect(io.stderrText()).toContain('无法保存信任记录')
  })

  it('工作区路径必须是可 realpath 的真实目录（不存在时不静默当已信任）', async () => {
    const io = createMemoryIo({ isTty: false })
    await expect(
      resolveWorkspaceTrust(io, {
        workspaceRoot: path.join(workspace.root, 'missing-dir'),
        homeDir: home.root,
        explicitTrust: true,
      }),
    ).resolves.toBe(false)
    expect(io.stderrText()).toBeDefined()
  })
})

describe('approval · 交互审批 prompter 的 TUI 无关性', () => {
  it('每次询问都重新读 stdin；参数哈希进提示', async () => {
    const io = createMemoryIo({ isTty: true, answers: ['1', '3'] })
    const { createInteractivePrompter } = await import('../../src/cli/approval')
    const prompt = createInteractivePrompter(io)
    const first = await prompt({
      approvalId: 'a1',
      tool: 'command.run',
      parameterHash: 'hash-1',
      reason: '写盘',
    })
    expect(first).toMatchObject({ decision: 'allowed', sessionScope: false, by: 'user' })
    expect(io.stderrText()).toContain('指纹  hash-1 · 参数变化后会重新确认')
    expect(io.stderrText()).toContain('原因  写盘')

    const second = await prompt({
      approvalId: 'a2',
      tool: 'repo.write_file',
      parameterHash: 'h2',
      reason: '',
    })
    expect(second).toMatchObject({ decision: 'denied', by: 'user' })
    expect(io.stderrText()).toContain('原因  未说明')
  })

  it('审批提示带操作摘要、中文原因和截短指纹', async () => {
    const io = createMemoryIo({ isTty: true, answers: ['1'] })
    const { createInteractivePrompter } = await import('../../src/cli/approval')
    const resolution = await createInteractivePrompter(io)({
      approvalId: 'a',
      tool: 'repo.edit_file',
      parameterHash: '0123456789abcdef0123456789abcdef',
      reason: 'Default mode requires interactive confirmation',
      detail: 'src/a.ts',
    })
    expect(resolution.decision).toBe('allowed')
    const stderr = io.stderrText()
    expect(stderr).toContain('需要批准：repo.edit_file · src/a.ts')
    expect(stderr).toContain('默认权限档位下，这项操作需要你确认')
    expect(stderr).toContain('指纹  01234567… · 参数变化后会重新确认')
    expect(stderr).not.toContain('0123456789abcdef0123456789abcdef')
  })

  it('原因缺失时不拼出 undefined', async () => {
    const io = createMemoryIo({ isTty: true, answers: ['2'] })
    const { createInteractivePrompter } = await import('../../src/cli/approval')
    const resolution = await createInteractivePrompter(io)({
      approvalId: 'a',
      tool: 't',
      parameterHash: 'h',
      reason: '',
    })
    expect(resolution.sessionScope).toBe(true)
    expect(io.stderrText()).not.toContain('undefined')
  })

  it('IO 提供 select 时走方向键菜单，默认项为拒绝', async () => {
    const base = createMemoryIo({ isTty: true })
    const select = vi.fn(async () => '2')
    const io = { ...base, select }
    const { createInteractivePrompter } = await import('../../src/cli/approval')
    const resolution = await createInteractivePrompter(io)({
      approvalId: 'menu',
      tool: 'repo.edit_file',
      parameterHash: 'abcdef0123456789',
      reason: '写盘',
    })
    expect(resolution).toMatchObject({ decision: 'allowed', sessionScope: true, by: 'user' })
    expect(select).toHaveBeenCalledWith('请选择处理方式', expect.any(Array), 2)
    expect(base.stderrText()).toContain('需要批准：repo.edit_file')
    expect(base.stderrText()).not.toContain('选择 [1/2/3，默认 3]')
  })
})
