import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../../src/config/settings'
import {
  formatDoctorReport,
  formatSandboxUnavailableReport,
  styleDoctorReport,
} from '../../src/cli/doctor'
import { createPalette } from '../../src/cli/ui/shared/color'
import { stripAnsi } from '../../src/cli/ui/shared/text'
import type { DoctorReport } from '../../src/runtime/runtime'
import type { SandboxIsolationFacts } from '../../src/sandbox/types'
import type { ProviderAuth } from '../../src/cli/provider'

const auth: ProviderAuth = {
  id: 'anthropic',
  credentialsPresent: true,
  authRequired: true,
  credentialSource: 'env',
  notes: [],
}

function report(backend: string, degraded = false, facts?: SandboxIsolationFacts): DoctorReport {
  return {
    workspaceRoot: '/workspace',
    node: '22.0.0',
    platform: 'linux',
    storeKind: 'memory',
    sandbox: { backend, degraded, coverage: [], ...(facts ? { facts } : {}) },
    tools: [],
    mcpServers: [],
    discoveredChecks: [],
    settingsLayers: { allowRules: 0, denyRules: 0, askRules: 0 },
    policyVersion: 'test',
  }
}

describe('doctor sandbox safety messaging', () => {
  it('warns that restricted subprocess is not an OS sandbox', () => {
    const output = formatDoctorReport(report('restricted-subprocess'), auth, DEFAULT_SETTINGS)
    expect(output).toContain('当前不是 OS 级沙箱')
    expect(output).toContain('sandbox.enabled')
    expect(output).toContain('sandbox.requireIsolation=true')
    expect(output).toContain('未启用 OS 级隔离')
  })

  it('distinguishes the host git tier from isolated container commands', () => {
    const output = formatDoctorReport(report('tiered-light-isolated'), auth, {
      ...DEFAULT_SETTINGS,
      sandbox: { ...DEFAULT_SETTINGS.sandbox, enabled: true },
    })
    expect(output).toContain('只读 Git 检查在宿主机运行')
  })

  it('warns when an explicitly enabled sandbox has degraded', () => {
    const output = formatDoctorReport(report('restricted-subprocess', true), auth, DEFAULT_SETTINGS)
    expect(output).toContain('沙箱已降级')
  })
})

describe('doctor sandbox isolation facts', () => {
  const dockerSettings = {
    ...DEFAULT_SETTINGS,
    sandbox: { ...DEFAULT_SETTINGS.sandbox, enabled: true, requireIsolation: true },
  }

  it('打印镜像 / 挂载 / 网络档 / 容器用户 / 限额五项', () => {
    const output = formatDoctorReport(
      report('docker', false, {
        backend: 'docker',
        image: 'node:22-alpine',
        mount: '/work/repo:/workspace:rw',
        network: 'none',
        containerUser: { kind: 'uid', uid: 501, gid: 20 },
        limits: { cpus: 0.5, memory: '512m', pids: 128 },
      }),
      auth,
      dockerSettings,
    )
    expect(output).toContain('镜像        node:22-alpine')
    expect(output).toContain('挂载        /work/repo:/workspace:rw')
    expect(output).toContain('网络        none')
    expect(output).toContain('容器用户    workspace-owner(501:20)')
    expect(output).toContain('限额        cpus=0.5 · memory=512m · pids=128')
  })

  it('容器内是 root 时必须给出警告，且说明其余隔离仍生效', () => {
    const output = formatDoctorReport(
      report('docker', false, {
        backend: 'docker',
        image: 'node:22-alpine',
        mount: 'C:\\work\\repo:/workspace:rw',
        network: 'none',
        containerUser: { kind: 'root', reason: 'no-uid-mapping' },
        limits: { cpus: 1, memory: '2g', pids: 256 },
      }),
      auth,
      dockerSettings,
    )
    expect(output).toContain('容器用户    root(no-uid-mapping)')
    expect(output).toContain('容器内以 root 运行')
    expect(output).toContain('仍生效')
  })

  it('宿主后端不假装有容器限额', () => {
    const output = formatDoctorReport(
      report('restricted-subprocess', false, {
        backend: 'restricted-subprocess',
        mount: '/workspace',
        network: 'inherit',
        containerUser: { kind: 'host' },
      }),
      auth,
      DEFAULT_SETTINGS,
    )
    expect(output).toContain('镜像        (宿主执行，无容器镜像)')
    expect(output).toContain('限额        (宿主执行，无容器限额)')
    expect(output).not.toContain('root(no-uid-mapping)')
  })
})

describe('doctor when the sandbox backend cannot be selected', () => {
  it('不伪造 coverage：报原因、结论与两条修复路径', () => {
    const output = formatSandboxUnavailableReport({
      workspaceRoot: 'C:\\repo',
      node: 'v22.23.2',
      platform: 'win32',
      settings: {
        ...DEFAULT_SETTINGS,
        sandbox: { ...DEFAULT_SETTINGS.sandbox, enabled: true, requireIsolation: true },
      },
      message: 'Required OS-level isolation is unavailable because Docker is not available',
    })
    expect(output).toContain('沙箱        unavailable（后端选择失败）')
    expect(output).toContain('隔离策略    强制 OS 级隔离')
    expect(output).toContain('fail-closed')
    expect(output).toContain('启动 Docker')
    expect(output).toContain('sandbox.requireIsolation')
    // 起不来的后端没有资格自述隔离
    expect(output).not.toContain('镜像')
    expect(output).not.toContain('容器用户')
  })
})

describe('doctor search engine', () => {
  it('rg 可用时报告版本，并说明 .gitignore 生效', () => {
    const output = formatDoctorReport(
      { ...report('restricted-subprocess'), search: { engine: 'ripgrep', version: '14.1.1' } },
      auth,
      DEFAULT_SETTINGS,
    )
    expect(output).toContain('检索        ripgrep 14.1.1（.gitignore 生效）')
  })

  it('回退内置索引时说明原因与修复方式', () => {
    const output = formatDoctorReport(
      { ...report('restricted-subprocess'), search: { engine: 'builtin' } },
      auth,
      DEFAULT_SETTINGS,
    )
    expect(output).toContain('检索        内置 walk（rg 不可用')
    expect(output).toContain('安装 ripgrep 后自动切回')
  })
})

describe('doctor 终端样式', () => {
  it('彩色模式克制着色：无逐行图标、关键状态有色，纯文本内容不变；关闭颜色时原样返回', () => {
    const plain = formatDoctorReport(report('restricted-subprocess'), auth, DEFAULT_SETTINGS)
    const palette = createPalette(true)
    const styled = styleDoctorReport(plain, palette)
    expect(styled).toContain('\x1b[')
    expect(styled).not.toContain('📁')
    expect(styled).not.toContain('🤖')
    expect(styled).toContain('\x1b[32m')
    expect(styled).toContain('\x1b[33m')
    expect(stripAnsi(styled)).toContain('当前不是 OS 级沙箱')
    expect(stripAnsi(styled)).toContain('模型后端')
    expect(styleDoctorReport(plain, createPalette(false))).toBe(plain)
  })
})
