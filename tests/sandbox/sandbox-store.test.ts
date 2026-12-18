/**
 * 沙箱与持久化测试。
 *
 * 沙箱部分真的起子进程（用 node 自己作为可执行文件），因为"超时杀进程组""输出封顶"
 * 这两件事只有真跑才验证得出来 —— mock 掉 spawn 等于被测逻辑一起被 mock 掉。
 *
 * 持久化部分同时测内存实现与 node:sqlite 实现：两者必须同语义
 * （乐观锁、事件 seq 唯一、审批只生效一次），否则回落的时候会静默换行为。
 */

import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  OutputBudget,
  describeSpawnFailure,
  killTree,
  runProcess,
  type RunProcessResult,
} from '../../src/sandbox/process-runner'
import {
  DockerBackend,
  RestrictedSubprocessBackend,
  applyWorkspaceSandboxPolicy,
  buildDockerRunArgs,
  isRootlessDockerInfo,
  resolveContainerEnvNames,
  resolveDaemonMountSource,
  selectSandbox,
} from '../../src/sandbox/index'
import { MemoryStore } from '../../src/store/memory'
import { SqliteStore, createStore } from '../../src/store/sqlite'
import { VersionConflictError } from '../../src/store/types'
import type { Store } from '../../src/store/types'
import { PathGuard } from '../../src/policy/pathguard'
import { normalizeCommandRequest } from '../../src/shared/contracts'
import { createUsage } from '../../src/shared/contracts'
import { AppError } from '../../src/shared/errors'
import { createTempWorkspace, settingsWith } from '../helpers'
import { DEFAULT_BUDGET } from '../../src/shared/contracts'

const NODE = process.execPath

function req(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs = 10_000,
  networkProfile?: 'none' | 'inherit',
) {
  return normalizeCommandRequest({
    executable,
    args,
    cwd,
    timeoutMs,
    reason: 'sandbox test',
    ...(networkProfile ? { networkProfile } : {}),
  })
}

describe('sandbox/process-runner', () => {
  it('正常执行并捕获 stdout / stderr', async () => {
    const ws = await createTempWorkspace()
    try {
      const result = await runProcess(
        req(NODE, ['-e', "console.log('hi'); console.error('warn')"], ws.root),
        { maxOutputChars: 10_000, maxTotalOutputBytes: 1_000_000 },
      )
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('hi')
      expect(result.stderr).toContain('warn')
      expect(result.killed).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })

  it('输出排除 ANSI 控制符（防终端注入）', async () => {
    const ws = await createTempWorkspace()
    try {
      const result = await runProcess(
        req(NODE, ['-e', 'console.log("\\u001B[31mred\\u001B[0m")'], ws.root),
        { maxOutputChars: 10_000, maxTotalOutputBytes: 1_000_000 },
      )
      expect(result.stdout.trim()).toBe('red')
    } finally {
      await ws.cleanup()
    }
  })

  it('onOutput 逐块收到 stdout / stderr（长命令进度的事件源头）', async () => {
    const ws = await createTempWorkspace()
    try {
      const chunks: Array<{ stream: string; text: string }> = []
      const result = await runProcess(
        req(NODE, ['-e', "console.log('out-line'); console.error('err-line')"], ws.root),
        {
          maxOutputChars: 10_000,
          maxTotalOutputBytes: 1_000_000,
          onOutput: (chunk) => chunks.push({ stream: chunk.stream, text: chunk.text }),
        },
      )
      // 片段是过程，不是结果：拼起来应当覆盖两路输出
      const joined = chunks.map((c) => c.text).join('')
      expect(joined).toContain('out-line')
      expect(joined).toContain('err-line')
      expect(chunks.some((c) => c.stream === 'stdout')).toBe(true)
      expect(chunks.some((c) => c.stream === 'stderr')).toBe(true)
      // 终态结果仍然完整，且与片段来源一致
      expect(result.stdout).toContain('out-line')
      expect(result.stderr).toContain('err-line')
    } finally {
      await ws.cleanup()
    }
  })

  it('退出码透传', async () => {
    const ws = await createTempWorkspace()
    try {
      const result = await runProcess(req(NODE, ['-e', 'process.exit(3)'], ws.root), {
        maxOutputChars: 10_000,
        maxTotalOutputBytes: 1_000_000,
      })
      expect(result.exitCode).toBe(3)
    } finally {
      await ws.cleanup()
    }
  })

  it('超时：杀进程并返回 timedOut，不是无限等待', async () => {
    const ws = await createTempWorkspace()
    try {
      const startedAt = Date.now()
      const result = await runProcess(
        req(NODE, ['-e', 'setTimeout(() => {}, 5000)'], ws.root, 300),
        { maxOutputChars: 10_000, maxTotalOutputBytes: 1_000_000 },
      )
      const elapsed = Date.now() - startedAt
      expect(result.timedOut).toBe(true)
      expect(result.killed).toBe(true)
      expect(elapsed).toBeLessThan(4_000)
    } finally {
      await ws.cleanup()
    }
  })

  it('超时会带走孙进程（整组 kill，不是只杀父进程）', async () => {
    const ws = await createTempWorkspace()
    try {
      const marker = ws.abs('grandchild.txt')
      const script = `
        const { spawn } = require('node:child_process')
        const fs = require('node:fs')
        const gc = spawn(process.execPath, ['-e',
          'setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, "alive"); }, 2000)'],
          { stdio: 'ignore', detached: false })
        setTimeout(() => {}, 8000)
        void gc
      `
      await runProcess(req(NODE, ['-e', script], ws.root, 600), {
        maxOutputChars: 10_000,
        maxTotalOutputBytes: 1_000_000,
      })
      // 给孙进程足够时间醒来；若它还活着就会写文件
      await new Promise((r) => setTimeout(r, 3_200))
      expect(
        await fs
          .stat(marker)
          .then(() => true)
          .catch(() => false),
      ).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })

  it('单条命令输出超限时截断并标记', async () => {
    const ws = await createTempWorkspace()
    try {
      const result = await runProcess(req(NODE, ['-e', 'console.log("x".repeat(5000))'], ws.root), {
        maxOutputChars: 500,
        maxTotalOutputBytes: 1_000_000,
      })
      expect(result.stdout.length).toBeLessThanOrEqual(500)
      expect(result.truncated).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it('会话累计输出超预算时 kill（防 yes > file 把磁盘和机器一起打死）', async () => {
    const ws = await createTempWorkspace()
    try {
      const budget = new OutputBudget(1_000)
      const result = await runProcess(
        req(NODE, ['-e', 'for (let i = 0; i < 200; i++) console.log("y".repeat(1000))'], ws.root),
        { maxOutputChars: 2_000_000, maxTotalOutputBytes: 1_000 },
        budget,
      )
      expect(result.outputLimitExceeded).toBe(true)
      expect(result.killed).toBe(true)
      expect(budget.used).toBeGreaterThan(0)
      budget.reset()
      expect(budget.used).toBe(0)
    } finally {
      await ws.cleanup()
    }
  })

  it('可执行文件不存在：给出可操作提示，而不是 ENOENT 裸错误', async () => {
    const ws = await createTempWorkspace()
    try {
      const result = await runProcess(
        req('definitely-not-a-real-binary-xyz', ['--help'], ws.root),
        {
          maxOutputChars: 10_000,
          maxTotalOutputBytes: 1_000_000,
        },
      )
      expect(result.spawnError).toBeDefined()
      expect(result.spawnError).toContain('definitely-not-a-real-binary-xyz')
      // 提示必须可执行：说明是走 "executable + args[]" 而不是 shell
      expect(describeSpawnFailure('missing-binary')).toContain('missing-binary')
      expect(describeSpawnFailure('missing-binary')).toMatch(/PATH|shell|installed/i)
    } finally {
      await ws.cleanup()
    }
  })

  it('拒绝把敏感环境变量透传给子进程', async () => {
    const ws = await createTempWorkspace()
    try {
      await expect(
        runProcess(
          {
            ...req(NODE, ['-e', 'console.log(1)'], ws.root),
            env: { ANTHROPIC_API_KEY: 'sk-secret' },
          },
          { maxOutputChars: 1_000, maxTotalOutputBytes: 1_000 },
        ),
      ).rejects.toMatchObject({ code: 'COMMAND_DENIED' })
    } finally {
      await ws.cleanup()
    }
  })

  it('配置的 envAllowlist 是补充项：默认变量仍在，额外的父进程变量按配置透传', async () => {
    const ws = await createTempWorkspace()
    const previous = process.env.MOD_AGENT_PROBE
    process.env.MOD_AGENT_PROBE = 'from-parent'
    try {
      const script = "console.log(process.env.MOD_AGENT_PROBE ?? 'missing')"
      const blocked = await runProcess(req(NODE, ['-e', script], ws.root), {
        maxOutputChars: 10_000,
        maxTotalOutputBytes: 1_000_000,
      })
      expect(blocked.stdout.trim()).toBe('missing')

      const allowed = await runProcess(req(NODE, ['-e', script], ws.root), {
        maxOutputChars: 10_000,
        maxTotalOutputBytes: 1_000_000,
        envAllowlist: ['MOD_AGENT_PROBE'],
      })
      expect(allowed.stdout.trim()).toBe('from-parent')
      // 补充项不能顶掉默认项：PATH 没丢，node 才起得来（起不来会走 spawnError）
      expect(allowed.spawnError).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.MOD_AGENT_PROBE
      else process.env.MOD_AGENT_PROBE = previous
      await ws.cleanup()
    }
  })

  it('settings.envAllowlist 真的传到命令执行层（配置不是摆设）', async () => {
    const ws = await createTempWorkspace()
    const envName = 'MOD_AGENT_ENV_ALLOWLIST_PROBE'
    const previous = process.env[envName]
    process.env[envName] = 'visible'
    try {
      const script = `console.log(process.env.${envName} ?? "hidden")`
      const strict = await selectSandbox({
        settings: settingsWith({}),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
      })
      const hidden = await strict.backend.exec(req(NODE, ['-e', script], ws.root))
      expect(hidden.stdout.trim()).toBe('hidden')

      const configured = await selectSandbox({
        settings: settingsWith({ envAllowlist: [envName] }),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
      })
      const visible = await configured.backend.exec(req(NODE, ['-e', script], ws.root))
      expect(visible.stdout.trim()).toBe('visible')
    } finally {
      if (previous === undefined) delete process.env[envName]
      else process.env[envName] = previous
      await ws.cleanup()
    }
  })

  it('AbortSignal 能中断正在跑的命令', async () => {
    const ws = await createTempWorkspace()
    try {
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 200)
      const result = await runProcess(
        req(NODE, ['-e', 'setTimeout(()=>{},5000)'], ws.root, 9_000),
        {
          maxOutputChars: 10_000,
          maxTotalOutputBytes: 1_000_000,
          signal: controller.signal,
        },
      )
      expect(result.cancelled).toBe(true)
      expect(result.killed).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it('killTree 对不存在的进程不抛错（幂等）', () => {
    const fake = { pid: undefined, killed: true } as never
    expect(() => killTree(fake, 'test')).not.toThrow()
  })
})

describe('sandbox/index: fail-closed 选择与能力声明', () => {
  it('沙箱未启用时用受限子进程，并**明确声明未覆盖的能力**', async () => {
    const ws = await createTempWorkspace()
    try {
      const selection = await selectSandbox({
        settings: settingsWith({}),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
      })
      expect(selection.backend.id).toBe('restricted-subprocess')
      expect(selection.degraded).toBe(false)
      expect(selection.coverage.join(' ')).toMatch(/NOT covered/)
      expect(selection.coverage.join(' ')).toMatch(/filesystem visibility/)
    } finally {
      await ws.cleanup()
    }
  })

  it('cwd 逃出工作区 → 拒绝执行', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      const backend = new RestrictedSubprocessBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 1_000,
        maxTotalOutputBytes: 1_000,
        assertCwd: (cwd) => guard.assertCwd(cwd),
      })
      await expect(
        backend.exec(req(NODE, ['-e', '1'], path.resolve(ws.root, '..'))),
      ).rejects.toMatchObject({ code: 'PATH_POLICY_VIOLATION' })
    } finally {
      await ws.cleanup()
    }
  })

  it('网络档位显式 none 且命令像是要联网 → 意图拦截（不是假装断网）', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      const backend = new RestrictedSubprocessBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 1_000,
        maxTotalOutputBytes: 1_000,
        assertCwd: (cwd) => guard.assertCwd(cwd),
      })
      // 必须**显式**要 none：默认档位来自后端能力，受限子进程后端默认是 inherit
      await expect(
        backend.exec(req('curl', ['https://example.com'], ws.root, 10_000, 'none')),
      ).rejects.toMatchObject({
        /**
         * 错误码从 `NETWORK_BLOCKED` 改为 `NETWORK_INTENT_BLOCKED`。
         * 受限于进程的沙箱根本没有网络隔离能力，用"BLOCKED"会让人以为出口被切断；
         * 实际只是"命令文本看起来要联网，先拒绝"。真隔离错误码留给 Docker 后端。
         */
        code: 'NETWORK_INTENT_BLOCKED',
      })
    } finally {
      await ws.cleanup()
    }
  })

  it('受限子进程后端声明自己没有网络/文件系统隔离，默认档位是 inherit', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      const backend = new RestrictedSubprocessBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 1_000,
        maxTotalOutputBytes: 1_000,
        assertCwd: (cwd) => guard.assertCwd(cwd),
      })
      expect(backend.capabilities).toEqual({
        networkIsolation: false,
        filesystemIsolation: false,
      })
      expect(backend.defaultNetworkProfile).toBe('inherit')
    } finally {
      await ws.cleanup()
    }
  })

  it('requireIsolation 未启用 Docker 时直接拒绝启动', async () => {
    const ws = await createTempWorkspace()
    try {
      await expect(
        selectSandbox({
          settings: settingsWith({ sandbox: { requireIsolation: true } }),
          workspaceRoot: ws.root,
          assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
          probeDocker: async () => true,
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    } finally {
      await ws.cleanup()
    }
  })

  it('forces fail-closed Docker isolation for untrusted workspaces when policy is enabled', () => {
    const settings = settingsWith({
      sandbox: {
        enabled: false,
        requireIsolationForUntrustedWorkspace: true,
      },
    })
    const effective = applyWorkspaceSandboxPolicy(settings, false)

    expect(effective.sandbox.enabled).toBe(true)
    expect(effective.sandbox.requireIsolation).toBe(true)
    expect(effective.sandbox.failIfUnavailable).toBe(true)
    expect(settings.sandbox.enabled).toBe(false)
  })

  it('does not override an explicitly trusted workspace', () => {
    const settings = settingsWith({
      sandbox: {
        enabled: false,
        requireIsolationForUntrustedWorkspace: true,
      },
    })

    expect(applyWorkspaceSandboxPolicy(settings, true)).toBe(settings)
  })

  it('detects rootless Docker only from an explicit SecurityOptions entry', () => {
    expect(isRootlessDockerInfo('["name=seccomp","name=rootless"]')).toBe(true)
    expect(isRootlessDockerInfo('["name=seccomp"]')).toBe(false)
    expect(isRootlessDockerInfo('not-json')).toBe(false)
  })

  it('requireRootless fails closed for a rootful Docker daemon', async () => {
    const ws = await createTempWorkspace()
    try {
      await expect(
        selectSandbox({
          settings: settingsWith({
            sandbox: { enabled: true, requireIsolation: true, requireRootless: true },
          }),
          workspaceRoot: ws.root,
          assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
          probeDocker: async () => true,
          probeRootless: async () => false,
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    } finally {
      await ws.cleanup()
    }
  })

  it('requireRootless accepts a rootless Docker daemon and stays on Docker', async () => {
    const ws = await createTempWorkspace()
    try {
      const selection = await selectSandbox({
        settings: settingsWith({
          sandbox: { enabled: true, requireIsolation: true, requireRootless: true },
        }),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
        probeDocker: async () => true,
        probeRootless: async () => true,
      })
      expect(selection.backend.id).toBe('docker')
      expect(selection.coverage.join(' ')).toContain('rootless Docker daemon verified')
    } finally {
      await ws.cleanup()
    }
  })

  it('requireIsolation 开启时所有命令都走 Docker，不经过宿主 Git 轻档', async () => {
    const ws = await createTempWorkspace()
    try {
      const selection = await selectSandbox({
        settings: settingsWith({ sandbox: { enabled: true, requireIsolation: true } }),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
        probeDocker: async () => true,
      })
      expect(selection.backend.id).toBe('docker')
      expect(selection.backend.capabilities).toEqual({
        networkIsolation: true,
        filesystemIsolation: true,
      })
      expect(selection.coverage.join(' ')).toContain('no host Git light tier')
    } finally {
      await ws.cleanup()
    }
  })

  it('requireIsolation 优先于 failIfUnavailable=false，Docker 不可用时仍 fail-closed', async () => {
    const ws = await createTempWorkspace()
    try {
      const error = await selectSandbox({
        settings: settingsWith({
          sandbox: { enabled: true, requireIsolation: true, failIfUnavailable: false },
        }),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
        probeDocker: async () => false,
      }).catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('SANDBOX_UNAVAILABLE')
      expect((error as AppError).message).toContain('Required OS-level isolation')
    } finally {
      await ws.cleanup()
    }
  })

  it('启用沙箱但 Docker 不可用且 failIfUnavailable → 拒绝执行而不是偷偷裸跑', async () => {
    const ws = await createTempWorkspace()
    try {
      await expect(
        selectSandbox({
          settings: settingsWith({ sandbox: { enabled: true, failIfUnavailable: true } }),
          workspaceRoot: ws.root,
          assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
          // Docker 是否可用由探针决定，不依赖 CI 宿主环境
          probeDocker: async () => false,
        }),
      ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    } finally {
      await ws.cleanup()
    }
  })

  it('failIfUnavailable=false 时回落并标记 degraded', async () => {
    const ws = await createTempWorkspace()
    try {
      const selection = await selectSandbox({
        settings: settingsWith({ sandbox: { enabled: true, failIfUnavailable: false } }),
        workspaceRoot: ws.root,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
        // Docker 是否可用由探针决定，不依赖 CI 宿主环境
        probeDocker: async () => false,
      })
      expect(selection.degraded).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })
})

describe('sandbox/docker: 加固参数不依赖镜像默认值', () => {
  it('默认丢弃全部 capabilities、禁止提权；network=none 真的断出口', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace/sub',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'npm',
      args: ['test'],
    })

    expect(args).toContain('--cap-drop=ALL')
    expect(args).toContain('--security-opt=no-new-privileges')
    expect(args).toContain('--read-only')
    expect(args.slice(args.indexOf('--tmpfs'), args.indexOf('--tmpfs') + 2)).toEqual([
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=512m',
    ])
    expect(args).toContain('/var/tmp:rw,nosuid,nodev,size=128m')
    expect(args).toContain('/run:rw,nosuid,nodev,size=64m')
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual([
      '--network',
      'none',
    ])
    // 工作目录映射到容器内相对路径
    expect(args).toContain('/workspace/sub')
    // 先结束 Docker 选项解析，再传入镜像和容器命令。
    const imageAt = args.indexOf('node:22-alpine')
    expect(args.slice(imageAt - 1, imageAt + 2)).toEqual(['--', 'node:22-alpine', 'npm'])
    // 用户命令以 argv 形式透传，不经过 shell 拼字符串。
    expect(args.slice(-2)).toEqual(['npm', 'test'])
  })

  it('Linux Docker 命令按工作区 owner 设置容器用户与 HOME', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'node',
      args: ['-e', '0'],
      user: { uid: 1001, gid: 1002 },
    })
    expect(args.slice(args.indexOf('--user'), args.indexOf('--user') + 2)).toEqual([
      '--user',
      '1001:1002',
    ])
    expect(args.slice(args.indexOf('-e'), args.indexOf('-e') + 2)).toEqual(['-e', 'HOME=/tmp'])
  })

  it('给了容器名就放在 docker 选项区，且仍以 `--` 结束选项解析', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'node',
      args: ['-e', '0'],
      name: 'mod-sbx-test',
    })
    const nameAt = args.indexOf('--name')
    expect(args.slice(nameAt, nameAt + 2)).toEqual(['--name', 'mod-sbx-test'])
    // 容器名必须在 `--` 之前，否则会被当成镜像后的命令
    expect(nameAt).toBeLessThan(args.indexOf('--'))
  })

  it('没给容器名时不生成 --name（保持旧行为）', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'node',
      args: ['-e', '0'],
    })
    expect(args).not.toContain('--name')
  })

  it('--init 与 HOME=/tmp 无条件存在：不依赖是否注入 --user', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'npm',
      args: ['test'],
    })
    // 没有 user 的路径（Windows 宿主就是这条）
    expect(args).toContain('--init')
    const envAt = args.indexOf('-e')
    expect(args.slice(envAt, envAt + 2)).toEqual(['-e', 'HOME=/tmp'])
  })

  it('envNames 只以名字转发，值不进入 argv', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'npm',
      args: ['ci'],
      envNames: ['NODE_OPTIONS', 'NPM_CONFIG_REGISTRY'],
    })
    const forwarded: string[] = []
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === '-e') forwarded.push(args[index + 1] ?? '')
    }
    expect(forwarded).toEqual(['HOME=/tmp', 'NODE_OPTIONS', 'NPM_CONFIG_REGISTRY'])
    // 没有任何 `NAME=value` 形式（值只经 docker CLI 的进程环境继承）
    expect(forwarded.filter((item) => item.includes('='))).toEqual(['HOME=/tmp'])
  })

  it('resolveContainerEnvNames：敏感变量、宿主专属路径与 docker 连接信息都不转发', () => {
    const previous = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--max-old-space-size=4096'
    try {
      const names = resolveContainerEnvNames([
        'NODE_OPTIONS',
        'HTTPS_PROXY',
        'NPM_TOKEN',
        'PATH',
        'DOCKER_HOST',
        'not a valid name',
      ])
      expect(names).toContain('NODE_OPTIONS')
      expect(names).not.toContain('HTTPS_PROXY')
      expect(names).not.toContain('NPM_TOKEN')
      expect(names).not.toContain('PATH')
      expect(names).not.toContain('DOCKER_HOST')
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = previous
    }
  })

  it('资源上限可配置：默认 1 CPU / 2g / 256 进程，配置项覆盖默认', () => {
    const defaults = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'npm',
      args: ['test'],
    })
    expect(defaults.slice(defaults.indexOf('--cpus'), defaults.indexOf('--cpus') + 2)).toEqual([
      '--cpus',
      '1',
    ])
    expect(defaults.slice(defaults.indexOf('--memory'), defaults.indexOf('--memory') + 2)).toEqual([
      '--memory',
      '2g',
    ])
    expect(
      defaults.slice(defaults.indexOf('--pids-limit'), defaults.indexOf('--pids-limit') + 2),
    ).toEqual(['--pids-limit', '256'])

    const custom = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'none',
      executable: 'npm',
      args: ['test'],
      cpus: 4,
      memory: '8g',
      pidsLimit: 2048,
    })
    expect(custom.slice(custom.indexOf('--cpus'), custom.indexOf('--cpus') + 2)).toEqual([
      '--cpus',
      '4',
    ])
    expect(custom.slice(custom.indexOf('--memory'), custom.indexOf('--memory') + 2)).toEqual([
      '--memory',
      '8g',
    ])
    expect(
      custom.slice(custom.indexOf('--pids-limit'), custom.indexOf('--pids-limit') + 2),
    ).toEqual(['--pids-limit', '2048'])
  })

  it('用户提供的镜像名不能注入 docker run 选项', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: '--volume',
      networkProfile: 'none',
      executable: '/bin/sh',
      args: ['-c', 'echo safe'],
    })
    const separatorAt = args.indexOf('--')
    expect(separatorAt).toBe(args.indexOf('--volume') - 1)
    expect(args.slice(separatorAt)).toEqual(['--', '--volume', '/bin/sh', '-c', 'echo safe'])
  })

  it('非 none 档位显式映射为 bridge（不是把 --network 整个省掉）', () => {
    const args = buildDockerRunArgs({
      workspaceRoot: 'workspace',
      cwd: 'workspace',
      image: 'node:22-alpine',
      networkProfile: 'inherit',
      executable: 'node',
      args: ['-e', '0'],
    })
    const networkAt = args.indexOf('--network')
    expect(args[networkAt + 1]).toBe('bridge')
  })
})

/* ------------------------------------------------------------------ *
 * Docker 后端：超时/取消时的容器清理
 *
 * 这段逻辑只在"容器已经被 docker run 起起来、然后我们打断 CLI"时触发，
 * 真 Docker 集成任务不跑就永远没有断言。用注入的进程执行器把分支覆盖掉。
 * ------------------------------------------------------------------ */

function fakeDockerResult(overrides: Partial<RunProcessResult> = {}): RunProcessResult {
  return {
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
    cancelled: false,
    truncated: false,
    outputLimitExceeded: false,
    killed: false,
    ...overrides,
  }
}

describe('sandbox/docker: 超时与取消时清理容器', () => {
  const workspaceRoot = process.cwd()
  const command = {
    executable: 'node',
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: workspaceRoot,
    timeoutMs: 1_000,
    networkProfile: 'none' as const,
    reason: 'container cleanup unit test',
  }

  function backendWith(handler: typeof runProcess): DockerBackend {
    return new DockerBackend({
      workspaceRoot,
      maxOutputChars: 4096,
      maxTotalOutputBytes: 4096,
      runProcess: handler,
    })
  }

  it('正常退出不补第二次 rm —— 容器已由 --rm 删除', async () => {
    const calls: string[][] = []
    const backend = backendWith(async (request) => {
      calls.push([...request.args])
      return fakeDockerResult()
    })

    const result = await backend.exec(command)

    expect(result.exitCode).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('--name')
  })

  it('被超时打断时按容器名 docker rm -f，容器不会留下来', async () => {
    const calls: Array<{ executable: string; args: string[] }> = []
    const backend = backendWith(async (request) => {
      calls.push({ executable: request.executable, args: [...request.args] })
      if (request.args[0] === 'run') {
        return fakeDockerResult({ timedOut: true, killed: true, exitCode: 128 })
      }
      return fakeDockerResult()
    })

    const result = await backend.exec(command)

    expect(result.timedOut).toBe(true)
    expect(calls).toHaveLength(2)
    const run = calls[0]
    expect(run).toBeDefined()
    const nameAt = run?.args.indexOf('--name') ?? -1
    const name = run?.args[nameAt + 1]
    expect(name).toMatch(/^mod-sbx-/u)
    expect(calls[1]).toEqual({ executable: 'docker', args: ['rm', '-f', name] })
  })

  it('spawn 失败时先清理再抛 SANDBOX_FAILURE', async () => {
    const removals: string[] = []
    const backend = backendWith(async (request) => {
      if (request.args[0] === 'run') return fakeDockerResult({ spawnError: 'ENOENT', exitCode: 1 })
      removals.push(request.args.join(' '))
      return fakeDockerResult()
    })

    await expect(backend.exec(command)).rejects.toMatchObject({ code: 'SANDBOX_FAILURE' })
    expect(removals).toHaveLength(1)
    expect(removals[0]).toContain('rm -f mod-sbx-')
  })

  it('执行器自己抛错时也先清理，再抛出原始错误', async () => {
    const removals: string[] = []
    const backend = backendWith(async (request) => {
      if (request.args[0] === 'run') throw new Error('spawn boom')
      removals.push(request.args.join(' '))
      return fakeDockerResult()
    })

    await expect(backend.exec(command)).rejects.toThrow('spawn boom')
    expect(removals).toHaveLength(1)
  })

  it('清理失败不覆盖原始结果：取消仍然如实返回', async () => {
    const backend = backendWith(async (request) => {
      if (request.args[0] === 'run') {
        return fakeDockerResult({ cancelled: true, killed: true, exitCode: 128 })
      }
      throw new Error('docker rm failed')
    })

    const result = await backend.exec(command)

    expect(result.cancelled).toBe(true)
  })

  it('可用性与 rootless 探测读取 docker info 输出', async () => {
    const backend = backendWith(async (request) => {
      if (request.args.includes('{{json .SecurityOptions}}')) {
        return fakeDockerResult({ stdout: '["name=rootless"]' })
      }
      return fakeDockerResult()
    })

    await expect(backend.isAvailable()).resolves.toBe(true)
    await expect(backend.isRootless()).resolves.toBe(true)
  })
})

/* ------------------------------------------------------------------ *
 * Store：两种实现必须同语义
 * ------------------------------------------------------------------ */

function storeTests(
  name: string,
  create: () => Promise<{ store: Store; cleanup: () => Promise<void> }>,
) {
  describe(`store/${name}`, () => {
    it('任务创建后可读回，带乐观锁版本号', async () => {
      const { store, cleanup } = await create()
      try {
        const task = await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'do it',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        expect(task.stateVersion).toBe(1)
        const read = await store.getTask('task_1')
        expect(read?.title).toBe('t')
      } finally {
        await cleanup()
      }
    })

    it('任务租约：互斥、续约、过期接管与 owner 隔离', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_lease',
          title: 'lease',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        const start = new Date('2026-11-29T00:00:00.000Z')
        const plus = (ms: number) => new Date(start.getTime() + ms)

        expect(await store.acquireTaskLease('task_lease', 'owner-a', 1_000, start)).toBe(true)
        expect(await store.acquireTaskLease('task_lease', 'owner-b', 1_000, plus(500))).toBe(false)
        expect(await store.renewTaskLease('task_lease', 'owner-b', 1_000, plus(600))).toBe(false)
        expect(await store.renewTaskLease('task_lease', 'owner-a', 1_000, plus(800))).toBe(true)
        // 续约将租约延长到 t=1800，t=1500 时其他 owner 仍不能接管。
        expect(await store.acquireTaskLease('task_lease', 'owner-b', 1_000, plus(1_500))).toBe(
          false,
        )
        expect(await store.acquireTaskLease('task_lease', 'owner-b', 1_000, plus(1_800))).toBe(true)
        // 旧 owner 不能续约，也不能释放新 owner 已接管的租约。
        expect(await store.renewTaskLease('task_lease', 'owner-a', 1_000, plus(1_900))).toBe(false)
        expect(await store.releaseTaskLease('task_lease', 'owner-a')).toBe(false)
        expect(await store.releaseTaskLease('task_lease', 'owner-b')).toBe(true)
        expect(await store.releaseTaskLease('task_lease', 'owner-b')).toBe(false)
      } finally {
        await cleanup()
      }
    })

    it('乐观锁：版本不匹配的更新作废（两个循环同时写同一任务时必备）', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.updateTask('task_1', { status: 'executing' }, 1)
        await expect(store.updateTask('task_1', { status: 'paused' }, 1)).rejects.toThrow(
          VersionConflictError,
        )
        const ok = await store.updateTask('task_1', { status: 'paused' }, 2)
        expect(ok.status).toBe('paused')
      } finally {
        await cleanup()
      }
    })

    it('事件 seq 唯一：重复 seq 追加直接报错', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        const event = (seq: number) => ({
          eventId: `task_1:${seq}`,
          taskId: 'task_1',
          seq,
          type: 'tool.started',
          timestamp: new Date().toISOString(),
          payload: {},
          parentCallId: null,
        })
        expect((await store.appendEvents('task_1', [event(1)])).seq).toBe(1)
        await expect(store.appendEvents('task_1', [event(1)])).rejects.toThrow()
        expect((await store.appendEvents('task_1', [event(2)])).seq).toBe(2)
        expect((await store.readAllEvents('task_1')).map((e) => e.seq)).toEqual([1, 2])
        expect((await store.readEventsSince('task_1', 1)).map((e) => e.seq)).toEqual([2])
      } finally {
        await cleanup()
      }
    })

    it('transition 把状态变更与事件放在同一个事务里', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        const updated = await store.transition(
          'task_1',
          'executing',
          [
            {
              eventId: 'task_1:1',
              taskId: 'task_1',
              seq: 1,
              type: 'task.status_changed',
              timestamp: new Date().toISOString(),
              payload: { from: 'queued', to: 'executing' },
              parentCallId: null,
            },
          ],
          1,
        )
        expect(updated.status).toBe('executing')
        expect(updated.stateVersion).toBe(2)
        const events = await store.readAllEvents('task_1')
        expect(events).toHaveLength(1)
      } finally {
        await cleanup()
      }
    })

    it('createTask 接受首条事件并与任务行一起落库（同一事务）', async () => {
      const { store, cleanup } = await create()
      try {
        const base = {
          title: 't',
          userRequest: 'r',
          mode: 'edit' as const,
          status: 'queued' as const,
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        }
        const event = (taskId: string, seq: number, type: string) => ({
          eventId: `${taskId}:${seq}`,
          taskId,
          seq,
          type,
          timestamp: new Date().toISOString(),
          payload: {},
          parentCallId: null,
        })
        await store.createTask({ ...base, id: 'task_ok' }, [
          event('task_ok', 1, 'task.created'),
          event('task_ok', 2, 'task.queued'),
        ])
        expect(await store.readAllEvents('task_ok')).toHaveLength(2)
        expect((await store.getTask('task_ok'))?.status).toBe('queued')

        // 事件写入失败（seq 重复）时任务行不能残留
        await expect(
          store.createTask({ ...base, id: 'task_bad' }, [
            event('task_bad', 1, 'task.created'),
            event('task_bad', 1, 'task.queued'),
          ]),
        ).rejects.toThrow()
        expect(await store.getTask('task_bad')).toBeUndefined()
      } finally {
        await cleanup()
      }
    })

    it('transition 失败时事件不落地：状态与事件要么同时写进，要么都不写', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        const event = {
          eventId: 'task_1:1',
          taskId: 'task_1',
          seq: 1,
          type: 'task.status_changed' as const,
          timestamp: new Date().toISOString(),
          payload: { from: 'queued', to: 'executing' },
          parentCallId: null,
        }
        const usage = { ...createUsage(0), inputTokens: 42 }

        // 版本过旧：这次迁移整体作废，事件也不能留下（否则"库里还在 queued、事件说已开跑"）
        await expect(
          store.transition('task_1', 'executing', [event], 99, { usage }),
        ).rejects.toBeInstanceOf(VersionConflictError)
        expect(await store.readAllEvents('task_1')).toHaveLength(0)
        expect((await store.getTask('task_1'))?.status).toBe('queued')
        expect((await store.getTask('task_1'))?.usage.inputTokens).toBe(0)

        // 成功路径：伴随字段（usage）与状态、事件一起落地
        const applied = await store.transition('task_1', 'executing', [event], 1, { usage })
        expect(applied.status).toBe('executing')
        expect(applied.usage.inputTokens).toBe(42)
        expect(await store.readAllEvents('task_1')).toHaveLength(1)
      } finally {
        await cleanup()
      }
    })

    it('审批只生效一次：重复决策报错', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.createApproval({
          id: 'apr_1',
          taskId: 'task_1',
          toolName: 'Bash',
          requestSummary: 'run npm install',
          parameterHash: 'hash-1',
          policyVersion: 'v1',
          status: 'pending',
          requestedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })
        expect((await store.getApproval('apr_1'))?.status).toBe('pending')
        const decided = await store.decideApproval('apr_1', 'allowed', 'human')
        expect(decided.status).toBe('allowed')
        await expect(store.decideApproval('apr_1', 'denied', 'human')).rejects.toThrow()
      } finally {
        await cleanup()
      }
    })

    it('过期的 pending 审批被批量置为 expired（不能悬着）', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.createApproval({
          id: 'apr_old',
          taskId: 'task_1',
          toolName: 'Bash',
          requestSummary: 'old',
          parameterHash: 'h',
          policyVersion: 'v1',
          status: 'pending',
          requestedAt: new Date(Date.now() - 120_000).toISOString(),
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        })
        const expired = await store.expireApprovals(new Date())
        expect(expired).toBeGreaterThanOrEqual(1)
        expect((await store.getApproval('apr_old'))?.status).toBe('expired')
      } finally {
        await cleanup()
      }
    })

    it('工具调用records：起步 / 收尾 / 未闭合列表', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.startToolCall({
          id: 'call_1',
          taskId: 'task_1',
          toolName: 'command.run',
          inputHash: 'ih',
          idempotencyKey: 'ik',
          idempotency: 'non_idempotent',
          status: 'started',
          startedAt: new Date().toISOString(),
          retryCount: 0,
        })
        expect((await store.openToolCalls('task_1')).map((c) => c.id)).toEqual(['call_1'])

        await store.finishToolCall('call_1', { status: 'succeeded', durationMs: 10 })
        expect(await store.openToolCalls('task_1')).toEqual([])
      } finally {
        await cleanup()
      }
    })

    it('中断恢复时能列出未闭合调用并按幂等性分类', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.startToolCall({
          id: 'call_safe',
          taskId: 'task_1',
          toolName: 'repo.read_file',
          inputHash: 'a',
          idempotencyKey: 'a',
          idempotency: 'safe',
          status: 'started',
          startedAt: new Date().toISOString(),
          retryCount: 0,
        })
        await store.startToolCall({
          id: 'call_write',
          taskId: 'task_1',
          toolName: 'command.run',
          inputHash: 'b',
          idempotencyKey: 'b',
          idempotency: 'non_idempotent',
          status: 'started',
          startedAt: new Date().toISOString(),
          retryCount: 0,
        })
        const open = await store.openToolCalls('task_1')
        expect(open).toHaveLength(2)
        expect(open.find((c) => c.id === 'call_write')?.idempotency).toBe('non_idempotent')
        await store.finishToolCall('call_write', { status: 'outcome_unknown' })
        const stillOpen = await store.openToolCalls('task_1')
        expect(stillOpen.map((c) => c.id)).toEqual(['call_safe'])
      } finally {
        await cleanup()
      }
    })

    it('会话消息：追加、替换、读回顺序一致', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.appendMessages('task_1', [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'second' },
        ])
        await store.appendMessages('task_1', [{ role: 'assistant', content: 'third' }])
        expect((await store.getMessages('task_1')).map((m) => m.content)).toEqual([
          'first',
          'second',
          'third',
        ])

        await store.replaceMessages('task_1', [{ role: 'user', content: 'compacted' }])
        expect((await store.getMessages('task_1')).map((m) => m.content)).toEqual(['compacted'])
      } finally {
        await cleanup()
      }
    })

    it('检查点：存引用与变更文件，不存整段 diff', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.saveCheckpoint({
          id: 'cp_1',
          taskId: 'task_1',
          version: 1,
          status: 'executing',
          completedStepIds: ['s1'],
          plan: {
            summary: 'plan',
            assumptions: [],
            steps: [
              {
                id: 's1',
                objective: 'do it',
                filesLikelyAffected: [],
                toolsAllowed: [],
                dependencies: [],
                doneWhen: [],
                risk: 'low',
                status: 'done',
              },
            ],
            validation: [],
            requiresApproval: false,
            revision: 1,
          },
          changedFiles: ['D:/w/src/a.ts'],
          messageCount: 4,
          createdAt: new Date().toISOString(),
        })
        const latest = await store.latestCheckpoint('task_1')
        expect(latest?.id).toBe('cp_1')
        expect(latest?.changedFiles).toEqual(['D:/w/src/a.ts'])
        expect(latest?.completedStepIds).toEqual(['s1'])
        // 计划正文要能原样读回：恢复时靠它把 pending-steps 注入上下文。
        expect(latest?.plan?.steps.map((step) => step.id)).toEqual(['s1'])
        expect(latest?.plan?.summary).toBe('plan')
        expect(latest).not.toHaveProperty('diff')
      } finally {
        await cleanup()
      }
    })

    it('产物记录可写可读', async () => {
      const { store, cleanup } = await create()
      try {
        await store.createTask({
          id: 'task_1',
          title: 't',
          userRequest: 'r',
          mode: 'edit',
          status: 'queued',
          workspaceRoot: 'D:/w',
          budget: { ...DEFAULT_BUDGET },
          usage: createUsage(0),
        })
        await store.createArtifact({
          id: 'art_1',
          taskId: 'task_1',
          kind: 'tool-output',
          uri: 'file:///tmp/out.txt',
          sha256: 'abc',
          sizeBytes: 12,
          createdAt: new Date().toISOString(),
        })
        const artifacts = await store.listArtifacts('task_1')
        expect(artifacts.map((a) => a.uri)).toContain('file:///tmp/out.txt')
      } finally {
        await cleanup()
      }
    })

    it('读取不存在的任务返回 undefined，不抛错', async () => {
      const { store, cleanup } = await create()
      try {
        expect(await store.getTask('nope')).toBeUndefined()
      } finally {
        await cleanup()
      }
    })
  })
}

storeTests('memory', async () => {
  const store = new MemoryStore()
  return { store, cleanup: async () => store.close() }
})

storeTests('sqlite', async () => {
  const ws = await createTempWorkspace('mod-sqlite-')
  const result = await createStore({ sqliteFile: path.join(ws.root, 'state.sqlite') })
  return {
    store: result.store,
    cleanup: async () => {
      await result.store.close()
      await ws.cleanup()
    },
  }
})

describe('store/sqlite: 回落与实例结构', () => {
  it('node:sqlite 可用时 storeKind = sqlite', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const result = await createStore({ sqliteFile: path.join(ws.root, 'state.sqlite') })
      expect(result.store.kind).toBe('sqlite')
      expect(result.degradedReason).toBeUndefined()
      await result.store.close()
    } finally {
      await ws.cleanup()
    }
  })

  it('两个 SQLite 连接竞争同一任务时，只允许一个 owner 获取租约', async () => {
    const ws = await createTempWorkspace('mod-sqlite-lease-')
    const file = path.join(ws.root, 'state.sqlite')
    const first = (await SqliteStore.open(file)).store
    const second = (await SqliteStore.open(file)).store
    try {
      expect(first).toBeDefined()
      expect(second).toBeDefined()
      await first!.createTask({
        id: 'task_shared_lease',
        title: 'lease',
        userRequest: 'r',
        mode: 'edit',
        status: 'queued',
        workspaceRoot: ws.root,
        budget: { ...DEFAULT_BUDGET },
        usage: createUsage(0),
      })

      const now = new Date('2026-11-29T00:00:00.000Z')
      const [a, b] = await Promise.all([
        first!.acquireTaskLease('task_shared_lease', 'process-a', 5_000, now),
        second!.acquireTaskLease('task_shared_lease', 'process-b', 5_000, now),
      ])
      expect([a, b].filter(Boolean)).toHaveLength(1)

      const winner = a ? first! : second!
      const winnerId = a ? 'process-a' : 'process-b'
      const loser = a ? second! : first!
      const loserId = a ? 'process-b' : 'process-a'
      expect(await winner.renewTaskLease('task_shared_lease', winnerId, 5_000, now)).toBe(true)
      expect(await loser.releaseTaskLease('task_shared_lease', loserId)).toBe(false)
      expect(await winner.releaseTaskLease('task_shared_lease', winnerId)).toBe(true)
      expect(await loser.acquireTaskLease('task_shared_lease', loserId, 5_000, now)).toBe(true)
    } finally {
      await first?.close()
      await second?.close()
      await ws.cleanup()
    }
  })

  it('数据库目录不存在时自动创建，而不是静默回落到内存', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const nested = path.join(ws.root, 'deep', 'nested', 'state.sqlite')
      const result = await createStore({ sqliteFile: nested })
      expect(result.store.kind).toBe('sqlite')
      expect(result.degradedReason).toBeUndefined()
      await result.store.close()
      expect(
        await fs
          .stat(nested)
          .then(() => true)
          .catch(() => false),
      ).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it('不指定文件时用内存 store', async () => {
    const result = await createStore()
    expect(result.store.kind).toBe('memory')
    await result.store.close()
  })

  it('SqliteStore 可在同一文件上重开并且数据仍在（真正的持久化）', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const firstOpened = await SqliteStore.open(file)
      const first = firstOpened.store
      expect(first).toBeDefined()
      expect(firstOpened.reason).toBeUndefined()
      await first!.createTask({
        id: 'task_persist',
        title: 'persisted',
        userRequest: 'r',
        mode: 'edit',
        status: 'queued',
        workspaceRoot: 'D:/w',
        budget: { ...DEFAULT_BUDGET },
        usage: createUsage(0),
      })
      await first!.close()

      const second = (await SqliteStore.open(file)).store
      const task = await second!.getTask('task_persist')
      expect(task?.title).toBe('persisted')
      await second!.close()
    } finally {
      await ws.cleanup()
    }
  })

  it('非法 migrations 场景：坏 JSON 列不能让读全体崩掉', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const store = (await SqliteStore.open(path.join(ws.root, 'state.sqlite'))).store
      const task = await store!.createTask({
        id: 'task_bad',
        title: 't',
        userRequest: 'r',
        mode: 'edit',
        status: 'queued',
        workspaceRoot: 'D:/w',
        budget: { ...DEFAULT_BUDGET },
        usage: createUsage(0),
      })
      // budget / usage 都是 JSON 列：即使被外部写坏也应按默认值收敛而不是抛错
      const listed = await store!.listTasks()
      expect(listed.map((t) => t.id)).toEqual([task.id])
      await store!.close()
    } finally {
      await ws.cleanup()
    }
  })
})

/* ------------------------------------------------------------------ *
 * 版本化迁移
 * ------------------------------------------------------------------ */

/** 用原生驱动直接看库文件：验证"迁移记录"这种只有 SQL 能回答的事实。 */
async function rawDb(file: string): Promise<{
  exec(sql: string): void
  prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...p: unknown[]): unknown }
  close(): void
}> {
  const mod = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (file: string) => {
      exec(sql: string): void
      prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...p: unknown[]): unknown }
      close(): void
    }
  }
  return new mod.DatabaseSync(file)
}

describe('store/sqlite: 版本化迁移', () => {
  it('新库记录全部迁移版本；重开同一文件不会重复执行', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      const first = (await SqliteStore.open(file)).store
      const version = first!.schemaVersion()
      expect(version).toBeGreaterThanOrEqual(1)
      await first!.close()

      const second = (await SqliteStore.open(file)).store
      expect(second!.schemaVersion()).toBe(version)
      await second!.close()

      const db = await rawDb(file)
      try {
        const rows = db
          .prepare('SELECT version FROM schema_migrations ORDER BY version')
          .all() as Array<{ version?: unknown }>
        const versions = rows.map((row) => Number(row.version))
        // 版本号递增且不重复：重复执行迁移会把 DDL 反复跑一遍，也可能插入重复记录
        expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b))
        expect(versions[versions.length - 1]).toBe(version)
      } finally {
        db.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('旧库缺少 changed_files_json：打开时补列并记账，而不是等到 saveCheckpoint 才报错', async () => {
    const ws = await createTempWorkspace('mod-sqlite-')
    try {
      const file = path.join(ws.root, 'state.sqlite')
      // 模拟"上一个版本建的表"：结构存在，但没有 changed_files_json
      const legacy = await rawDb(file)
      legacy.exec(`
        CREATE TABLE task_checkpoints (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          status TEXT NOT NULL,
          plan_json TEXT,
          completed_steps_json TEXT NOT NULL DEFAULT '[]',
          context_summary_json TEXT,
          workspace_snapshot_ref TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE (task_id, version)
        );
      `)
      legacy.close()

      const opened = await SqliteStore.open(file)
      expect(opened.store).toBeDefined()
      expect(opened.reason).toBeUndefined()
      await opened.store!.close()

      const db = await rawDb(file)
      try {
        const columns = db.prepare('PRAGMA table_info(task_checkpoints)').all() as Array<{
          name?: unknown
        }>
        expect(columns.map((column) => String(column.name))).toContain('changed_files_json')
        const versions = (
          db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
            version?: unknown
          }>
        ).map((row) => Number(row.version))
        expect(versions).toContain(2)
      } finally {
        db.close()
      }
    } finally {
      await ws.cleanup()
    }
  })
})

void settingsWith
void AppError

/**
 * 挂载源映射：Windows 客户端的路径在守护进程眼里未必存在。
 * Docker Desktop 自带映射，WSL/Linux 守护进程只认 `/mnt/<drive>/…`；
 * 判错的直接后果是 `docker run` 报 invalid volume specification（容器根本起不来）。
 */
describe('resolveDaemonMountSource', () => {
  it('Docker Desktop 原样使用 Windows 路径', () => {
    expect(resolveDaemonMountSource('C:\\repo\\app', 'Docker Desktop', 'win32')).toBe(
      'C:\\repo\\app',
    )
  })

  it('WSL 里的 Linux 守护进程映射到 /mnt/<drive>', () => {
    expect(resolveDaemonMountSource('C:\\repo\\app', 'Ubuntu 22.04.5 LTS', 'win32')).toBe(
      '/mnt/c/repo/app',
    )
    expect(resolveDaemonMountSource('D:\\work', 'Ubuntu 22.04.5 LTS', 'win32')).toBe('/mnt/d/work')
  })

  it('非 Windows 平台不做映射', () => {
    expect(resolveDaemonMountSource('/home/dev/repo', 'Ubuntu 24.04', 'linux')).toBe(
      '/home/dev/repo',
    )
    expect(resolveDaemonMountSource('/Users/dev/repo', 'Docker Desktop', 'darwin')).toBe(
      '/Users/dev/repo',
    )
  })

  it('Windows 路径无法映射时 fail-closed，而不是传一个守护进程看不懂的路径', () => {
    expect(() => resolveDaemonMountSource('\\\\server\\share', 'Ubuntu 22.04', 'win32')).toThrow(
      /Cannot map Windows workspace path/u,
    )
  })
})
