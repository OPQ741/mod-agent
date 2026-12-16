/**
 * 沙箱后端选择：只看决策，不跑真实容器。
 *
 * 这组分支决定"命令到底跑在容器里还是宿主上"，而 Docker 是否安装不该影响单测，
 * 所以全部通过 `probeDocker` / `probeRootless` 注入。重点断言：
 * 要求隔离却不满足时 **fail-closed**，只有显式关闭 failIfUnavailable 才降级。
 */

import { describe, expect, it } from 'vitest'

import {
  applyWorkspaceSandboxPolicy,
  containerUserFor,
  selectSandbox,
} from '../../src/sandbox/index'
import { createTempWorkspace, settingsWith, type TempWorkspace } from '../helpers'

const base = (overrides: Parameters<typeof settingsWith>[0]) =>
  settingsWith({
    ...overrides,
    sandbox: { image: 'node:22-alpine', ...(overrides.sandbox ?? {}) },
  })

async function select(
  settings: ReturnType<typeof settingsWith>,
  probes: { docker?: boolean; rootless?: boolean } = {},
) {
  const workspace: TempWorkspace = await createTempWorkspace('mod-sandbox-select-')
  try {
    return await selectSandbox({
      settings,
      workspaceRoot: workspace.root,
      assertCwd: (cwd) => cwd,
      probeDocker: async () => probes.docker ?? false,
      ...(probes.rootless === undefined
        ? {}
        : { probeRootless: async () => probes.rootless ?? true }),
    })
  } finally {
    await workspace.cleanup()
  }
}

describe('applyWorkspaceSandboxPolicy', () => {
  it('受信任工作区或未开启策略时原样返回', () => {
    const settings = base({ sandbox: { requireIsolationForUntrustedWorkspace: true } })
    expect(applyWorkspaceSandboxPolicy(settings, true)).toBe(settings)

    const disabled = base({})
    expect(applyWorkspaceSandboxPolicy(disabled, false)).toBe(disabled)
  })

  it('未信任工作区 + 策略开启：强制 Docker 隔离并 fail-closed', () => {
    const settings = base({ sandbox: { requireIsolationForUntrustedWorkspace: true } })
    const applied = applyWorkspaceSandboxPolicy(settings, false)
    expect(applied.sandbox).toMatchObject({
      enabled: true,
      requireIsolation: true,
      failIfUnavailable: true,
    })
    // 不修改传入对象
    expect(settings.sandbox.requireIsolation).toBe(false)
  })
})

describe('containerUserFor', () => {
  it('拿不到属主时报 root(no-uid-mapping)', () => {
    expect(containerUserFor(undefined)).toEqual({ kind: 'root', reason: 'no-uid-mapping' })
  })

  it('属主是 root 时报 root(workspace-owned-by-root)，不冒充 uid 映射', () => {
    // 2026-12-14 在 WSL 里以 root 实跑集成测试时发现：uid 0 会被写成
    // workspace-owner(0:0)，doctor 的 root 警告因此不触发
    expect(containerUserFor({ uid: 0, gid: 0 })).toEqual({
      kind: 'root',
      reason: 'workspace-owned-by-root',
    })
  })

  it('普通属主报 uid', () => {
    expect(containerUserFor({ uid: 1000, gid: 1000 })).toEqual({
      kind: 'uid',
      uid: 1000,
      gid: 1000,
    })
  })
})

describe('selectSandbox · 配置自相矛盾时拒绝启动', () => {
  it('requireRootless 必须同时 requireIsolation', async () => {
    await expect(select(base({ sandbox: { requireRootless: true } }))).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
      message: /requires sandbox.requireIsolation/u,
    })
  })

  it('requireIsolation 但 sandbox.enabled=false', async () => {
    await expect(select(base({ sandbox: { requireIsolation: true } }))).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
      message: /sandbox.enabled is false/u,
    })
  })
})

describe('selectSandbox · 关闭 / 开启 Docker', () => {
  it('未开启沙箱：受限子进程，并明确声明"没覆盖什么"', async () => {
    const selection = await select(base({}))
    expect(selection.degraded).toBe(false)
    expect(selection.coverage.join('\n')).toContain(
      'NOT covered: filesystem visibility, network egress',
    )
    expect(selection.coverage.join('\n')).toContain('default network profile: inherit')
  })

  it('开启且 Docker 可用：默认走分层沙箱（只读 git 留宿主）', async () => {
    const selection = await select(base({ sandbox: { enabled: true } }), { docker: true })
    expect(selection.degraded).toBe(false)
    expect(selection.coverage.join('\n')).toContain('tiered sandbox')
    expect(selection.coverage.join('\n')).toContain(
      'node:22-alpine (configured in settings.sandbox.image)',
    )
    expect(selection.coverage.join('\n')).toContain('NOT covered: the light tier')
  })

  it('requireIsolation + Docker 可用：所有命令进容器，不保留宿主轻档', async () => {
    const selection = await select(base({ sandbox: { enabled: true, requireIsolation: true } }), {
      docker: true,
    })
    expect(selection.coverage.join('\n')).toContain('REQUIRED isolation')
    expect(selection.coverage.join('\n')).not.toContain('tiered sandbox')
  })

  it('requireRootless 已验证：coverage 写明 rootless daemon', async () => {
    const selection = await select(
      base({ sandbox: { enabled: true, requireIsolation: true, requireRootless: true } }),
      { docker: true, rootless: true },
    )
    expect(selection.coverage.join('\n')).toContain('rootless Docker daemon verified')
  })

  it('requireRootless 但 daemon 是 rootful：拒绝，不回落到宿主', async () => {
    await expect(
      select(base({ sandbox: { enabled: true, requireIsolation: true, requireRootless: true } }), {
        docker: true,
        rootless: false,
      }),
    ).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
      message: /does not advertise the rootless security option/u,
    })
  })
})

describe('selectSandbox · Docker 不可用', () => {
  it('默认 fail-closed：开沙箱但 Docker 不可用时拒绝执行', async () => {
    await expect(
      select(base({ sandbox: { enabled: true } }), { docker: false }),
    ).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
      message: /refusing to run unsandboxed (fail-closed)/u,
    })
  })

  it('显式 failIfUnavailable=false：降级到受限子进程并标记 degraded', async () => {
    const selection = await select(base({ sandbox: { enabled: true, failIfUnavailable: false } }), {
      docker: false,
    })
    expect(selection.degraded).toBe(true)
    expect(selection.coverage[0]).toBe(
      'DEGRADED: Docker unavailable, fell back to restricted subprocess',
    )
  })

  it('requireIsolation 时即使 failIfUnavailable=false 也拒绝（隔离要求不能降级）', async () => {
    await expect(
      select(
        base({ sandbox: { enabled: true, requireIsolation: true, failIfUnavailable: false } }),
        { docker: false },
      ),
    ).rejects.toMatchObject({ message: /Required OS-level isolation is unavailable/u })
  })

  it('requireRootless + failIfUnavailable=false 仍拒绝，且文案指向 rootless', async () => {
    await expect(
      select(
        base({
          sandbox: {
            enabled: true,
            requireIsolation: true,
            requireRootless: true,
            failIfUnavailable: false,
          },
        }),
        { docker: false },
      ),
    ).rejects.toMatchObject({ message: /Required rootless Docker isolation is unavailable/u })
  })
})

/**
 * 事实描述只做"读现成配置"，不启容器；这里断言的是"doctor 看到的那五个字段
 * 与 exec 拼 argv 用的是同一批值"——限额基线、挂载拼法、容器用户都要同源。
 */
describe('describeIsolation · 后端自述隔离事实', () => {
  async function factsFor(settings: ReturnType<typeof settingsWith>) {
    const workspace: TempWorkspace = await createTempWorkspace('mod-sandbox-facts-')
    try {
      const selection = await selectSandbox({
        settings,
        workspaceRoot: workspace.root,
        assertCwd: (cwd) => cwd,
        probeDocker: async () => true,
      })
      return { facts: await selection.backend.describeIsolation?.(), root: workspace.root }
    } finally {
      await workspace.cleanup()
    }
  }

  it('受限子进程自述：宿主执行、无网络隔离、无容器限额', async () => {
    const { facts, root } = await factsFor(base({}))
    expect(facts).toMatchObject({
      backend: 'restricted-subprocess',
      mount: root,
      network: 'inherit',
      containerUser: { kind: 'host' },
    })
    expect(facts?.image).toBeUndefined()
    expect(facts?.limits).toBeUndefined()
  })

  it('Docker 自述五项，且容器用户与 --user 的判断一致', async () => {
    const { facts } = await factsFor(
      base({
        sandbox: {
          enabled: true,
          requireIsolation: true,
          cpus: 0.5,
          memory: '512m',
          pidsLimit: 128,
        },
      }),
    )
    expect(facts).toMatchObject({
      backend: 'docker',
      image: 'node:22-alpine',
      network: 'none',
      limits: { cpus: 0.5, memory: '512m', pids: 128 },
    })
    // 挂载源在 Windows 上会被映射成守护进程路径（WSL 是 /mnt/c/…），这里只锁"目标固定"
    expect(facts?.mount).toMatch(/:\/workspace:rw$/u)
    // win32 拿不到工作区属主，因此没有 --user：事实必须报 root，不能假装按属主运行
    expect(facts?.containerUser.kind).toBe(process.platform === 'win32' ? 'root' : 'uid')
  })

  it('限额未配置时自述保守基线 1 CPU / 2g / 256', async () => {
    const { facts } = await factsFor(base({ sandbox: { enabled: true, requireIsolation: true } }))
    expect(facts?.limits).toEqual({ cpus: 1, memory: '2g', pids: 256 })
  })

  it('分层档按重档自述，并把宿主 Git 轻档写进 note', async () => {
    const { facts } = await factsFor(base({ sandbox: { enabled: true } }))
    expect(facts).toMatchObject({
      backend: 'tiered-light-isolated',
      image: 'node:22-alpine',
      network: 'none',
    })
    expect(facts?.note).toContain('只读 Git 检查仍在宿主执行')
  })
})
