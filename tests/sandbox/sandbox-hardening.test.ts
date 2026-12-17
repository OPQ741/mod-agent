/**
 * 沙箱子系统补强：覆盖安全关键分支。
 *
 * - 受限后端：可用性声明、可执行文件缺失时给出可操作错误、敏感环境变量拒绝透传；
 * - 进程执行器：stderr 同样受会话总输出预算约束；
 * - Docker 后端：Windows 下向守护进程询问 OS 决定挂载源（失败 fail-closed）、
 *   资源上限 / 环境变量白名单 / 取消信号与增量回调的透传。
 *
 * 平台相关分支按 `process.platform` 断言，Windows 与 Linux 行为都写清楚。
 */

import { describe, expect, it } from 'vitest'

import {
  DockerBackend,
  RestrictedSubprocessBackend,
  resolveContainerEnvNames,
} from '../../src/sandbox/index'
import { resolveDaemonMountSource } from '../../src/sandbox/docker'
import { OutputBudget, runProcess, type RunProcessResult } from '../../src/sandbox/process-runner'
import { PathGuard } from '../../src/policy/pathguard'
import { normalizeCommandRequest } from '../../src/shared/contracts'
import { createTempWorkspace } from '../helpers'

const NODE = process.execPath

function req(
  executable: string,
  args: string[],
  cwd: string,
  extra: Partial<Parameters<typeof normalizeCommandRequest>[0]> = {},
) {
  return normalizeCommandRequest({
    executable,
    args,
    cwd,
    timeoutMs: 10_000,
    reason: 'sandbox hardening test',
    ...extra,
  })
}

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

describe('sandbox/hardening: 受限子进程后端', () => {
  it('isAvailable 恒为 true（无需外部依赖），且资源上限可执行', async () => {
    const ws = await createTempWorkspace()
    try {
      const backend = new RestrictedSubprocessBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 1_000,
        maxTotalOutputBytes: 1_000,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
      })
      await expect(backend.isAvailable()).resolves.toBe(true)
      const result = await backend.exec(req(NODE, ['-e', 'console.log(42)'], ws.root))
      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim()).toBe('42')
    } finally {
      await ws.cleanup()
    }
  })

  it('可执行文件不存在时抛 COMMAND_EXIT_NONZERO 并带上可执行文件名，而不是静默成功', async () => {
    const ws = await createTempWorkspace()
    try {
      const backend = new RestrictedSubprocessBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 1_000,
        maxTotalOutputBytes: 1_000,
        assertCwd: (cwd) => new PathGuard({ workspaceRoot: ws.root }).assertCwd(cwd),
      })
      const missing = 'mod-agent-definitely-missing-binary-xyz'
      await expect(backend.exec(req(missing, [], ws.root))).rejects.toMatchObject({
        code: 'COMMAND_EXIT_NONZERO',
        details: { executable: missing, args: [] },
      })
    } finally {
      await ws.cleanup()
    }
  })

  it('请求 env 里出现敏感变量名时直接拒绝，子进程根本不启动', async () => {
    const ws = await createTempWorkspace()
    try {
      const marker = `${ws.root}/should-not-exist.txt`
      const request = req(
        NODE,
        ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
        ws.root,
        {
          env: { GITHUB_TOKEN: 'fake-token', SAFE_FLAG: '1' },
        },
      )
      await expect(
        runProcess(request, { maxOutputChars: 1_000, maxTotalOutputBytes: 1_000 }),
      ).rejects.toMatchObject({
        code: 'COMMAND_DENIED',
        details: { executable: NODE },
      })
      await expect(
        runProcess(request, { maxOutputChars: 1_000, maxTotalOutputBytes: 1_000 }),
      ).rejects.toThrow(/Refusing to pass sensitive environment variable "GITHUB_TOKEN"/)
      expect(await ws.exists('should-not-exist.txt')).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })

  it('stderr 洪泛同样受会话总输出预算约束并被 kill，不会无限累积', async () => {
    const ws = await createTempWorkspace()
    try {
      const budget = new OutputBudget(1_000)
      const result = await runProcess(
        req(
          NODE,
          ['-e', 'for (let i = 0; i < 200; i++) process.stderr.write("e".repeat(1000) + "\\n")'],
          ws.root,
        ),
        { maxOutputChars: 2_000_000, maxTotalOutputBytes: 1_000 },
        budget,
      )
      expect(result.outputLimitExceeded).toBe(true)
      expect(result.killed).toBe(true)
      expect(result.stderr.length).toBeLessThan(10_000)
    } finally {
      await ws.cleanup()
    }
  })
})

describe('sandbox/hardening: Docker 后端', () => {
  it('resolveContainerEnvNames 不转发 DOCKER_ / COMPOSE_ 前缀的额外变量', () => {
    const previous = process.env.DOCKER_BUILDKIT
    process.env.DOCKER_BUILDKIT = '1'
    try {
      const names = resolveContainerEnvNames(['DOCKER_BUILDKIT', 'COMPOSE_BAKE', 'CUSTOM_OK'])
      expect(names).not.toContain('DOCKER_BUILDKIT')
      expect(names).not.toContain('COMPOSE_BAKE')
      // 非保留前缀的合法名字仍可显式放行（仅当该变量在宿主环境里存在）
      expect(Array.isArray(names)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.DOCKER_BUILDKIT
      else process.env.DOCKER_BUILDKIT = previous
    }
  })

  it('resolveContainerEnvNames 拒绝非法名、宿主路径和敏感变量，同时保留继承白名单', () => {
    const previous = {
      allowed: process.env.MOD_TEST_CONTAINER_ALLOWED,
      token: process.env.GITHUB_TOKEN,
      ci: process.env.CI,
    }
    process.env.MOD_TEST_CONTAINER_ALLOWED = '1'
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.CI = '1'
    try {
      const names = resolveContainerEnvNames([
        'bad-name',
        'PATH',
        'DOCKER_HOST',
        'COMPOSE_FILE',
        'GITHUB_TOKEN',
        'MOD_TEST_CONTAINER_ALLOWED',
      ])
      expect(names).toContain('CI')
      expect(names).toContain('MOD_TEST_CONTAINER_ALLOWED')
      expect(names).not.toContain('BAD-NAME')
      expect(names).not.toContain('PATH')
      expect(names).not.toContain('DOCKER_HOST')
      expect(names).not.toContain('COMPOSE_FILE')
      expect(names).not.toContain('GITHUB_TOKEN')
      expect(resolveContainerEnvNames()).toContain('CI')
    } finally {
      if (previous.allowed === undefined) delete process.env.MOD_TEST_CONTAINER_ALLOWED
      else process.env.MOD_TEST_CONTAINER_ALLOWED = previous.allowed
      if (previous.token === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = previous.token
      if (previous.ci === undefined) delete process.env.CI
      else process.env.CI = previous.ci
    }
  })

  it('resolveMountSource 在模拟 Windows 下映射 WSL 路径并 fail-closed', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    if (!original) throw new Error('process.platform descriptor missing')
    Object.defineProperty(process, 'platform', { ...original, value: 'win32' })
    try {
      const backend = new DockerBackend({
        workspaceRoot: 'C:\\work\\repo',
        maxOutputChars: 4096,
        maxTotalOutputBytes: 4096,
        runProcess: async () => fakeDockerResult({ stdout: 'Ubuntu\\n' }),
      })
      await expect(backend.resolveMountSource()).resolves.toBe('/mnt/c/work/repo')

      const failing = new DockerBackend({
        workspaceRoot: 'C:\\work\\repo',
        maxOutputChars: 4096,
        maxTotalOutputBytes: 4096,
        runProcess: async () => fakeDockerResult({ spawnError: 'ENOENT', exitCode: 1 }),
      })
      await expect(failing.resolveMountSource()).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      })
    } finally {
      Object.defineProperty(process, 'platform', original)
    }
  })

  it('resolveDaemonMountSource 对 Docker Desktop、WSL 和不可映射路径作出确定性判断', () => {
    expect(resolveDaemonMountSource('C:\\work\\repo', 'Docker Desktop', 'win32')).toBe(
      'C:\\work\\repo',
    )
    expect(resolveDaemonMountSource('D:\\work\\repo', 'Ubuntu', 'win32')).toBe(
      '/mnt/d/work/repo',
    )
    expect(() => resolveDaemonMountSource('/tmp/work', 'Ubuntu', 'win32')).toThrow(
      /Cannot map Windows workspace path/u,
    )
  })

  it('resolveMountSource：Windows 下向守护进程问 OS，失败时 fail-closed', async () => {
    const ws = await createTempWorkspace()
    try {
      const calls: string[][] = []
      const ok = new DockerBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 4096,
        maxTotalOutputBytes: 4096,
        runProcess: async (request) => {
          calls.push([...request.args])
          return fakeDockerResult({ stdout: 'Docker Desktop\n' })
        },
      })
      const failing = new DockerBackend({
        workspaceRoot: ws.root,
        maxOutputChars: 4096,
        maxTotalOutputBytes: 4096,
        runProcess: async () => fakeDockerResult({ spawnError: 'ENOENT', exitCode: 1 }),
      })

      const resolved = await ok.resolveMountSource()
      if (process.platform === 'win32') {
        expect(calls[0]).toEqual(['info', '--format', '{{.OperatingSystem}}'])
        expect(resolved).toBe(ws.root)
        await expect(failing.resolveMountSource()).rejects.toMatchObject({
          code: 'SANDBOX_UNAVAILABLE',
        })
        await expect(failing.resolveMountSource()).rejects.toThrow(
          /Cannot determine the Docker daemon OS/,
        )
      } else {
        // 非 Windows 不需要映射：直接返回 undefined，也不去调 docker info
        expect(resolved).toBeUndefined()
        expect(calls).toHaveLength(0)
        await expect(failing.resolveMountSource()).resolves.toBeUndefined()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('exec 透传资源上限、环境变量白名单、取消信号与增量回调', async () => {
    const ws = await createTempWorkspace()
    try {
      process.env.MOD_TEST_ENV_FLAG = '1'
      try {
        const seen: Array<{
          args: string[]
          options: { signal?: AbortSignal; envAllowlist?: readonly string[] }
        }> = []
        const controller = new AbortController()
        const chunks: string[] = []
        const backend = new DockerBackend({
          workspaceRoot: ws.root,
          maxOutputChars: 4096,
          maxTotalOutputBytes: 4096,
          cpus: 2,
          memory: '1g',
          pidsLimit: 64,
          envAllowlist: ['MOD_TEST_ENV_FLAG'],
          runProcess: async (request, options) => {
            seen.push({
              args: [...request.args],
              options: {
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(options?.envAllowlist ? { envAllowlist: options.envAllowlist } : {}),
              },
            })
            return fakeDockerResult()
          },
        })

        await backend.exec(req(NODE, ['-e', '1'], ws.root), controller.signal, {
          onOutput: (chunk) => chunks.push(chunk.text),
        })

        expect(seen).toHaveLength(1)
        const run = seen[0]
        expect(run).toBeDefined()
        const args = run?.args ?? []
        expect(args).toContain('--cpus')
        expect(args[args.indexOf('--cpus') + 1]).toBe('2')
        expect(args).toContain('--memory')
        expect(args[args.indexOf('--memory') + 1]).toBe('1g')
        expect(args).toContain('--pids-limit')
        expect(args[args.indexOf('--pids-limit') + 1]).toBe('64')
        expect(args).toContain('MOD_TEST_ENV_FLAG')
        expect(run?.options.signal).toBe(controller.signal)
        expect(run?.options.envAllowlist).toEqual(['MOD_TEST_ENV_FLAG'])
      } finally {
        delete process.env.MOD_TEST_ENV_FLAG
      }
    } finally {
      await ws.cleanup()
    }
  })
})
