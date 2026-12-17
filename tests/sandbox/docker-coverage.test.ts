import { describe, expect, it } from 'vitest'

import { resolveDaemonMountSource } from '../../src/sandbox/docker'
import { DockerBackend, resolveContainerEnvNames } from '../../src/sandbox'
import type { RunProcessResult } from '../../src/sandbox/process-runner'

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

describe('sandbox Docker coverage', () => {
  it('filters invalid, denied and sensitive environment names', () => {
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
      if (previous.allowed === undefined) {
        delete process.env.MOD_TEST_CONTAINER_ALLOWED
      } else {
        process.env.MOD_TEST_CONTAINER_ALLOWED = previous.allowed
      }
      if (previous.token === undefined) {
        delete process.env.GITHUB_TOKEN
      } else {
        process.env.GITHUB_TOKEN = previous.token
      }
      if (previous.ci === undefined) {
        delete process.env.CI
      } else {
        process.env.CI = previous.ci
      }
    }
  })

  it('maps WSL daemon mounts and fails closed when the Docker probe fails', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    if (!original) throw new Error('process.platform descriptor missing')
    Object.defineProperty(process, 'platform', {
      ...original,
      value: 'win32',
    })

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
        runProcess: async () =>
          fakeDockerResult({ spawnError: 'ENOENT', exitCode: 1 }),
      })
      await expect(failing.resolveMountSource()).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      })
    } finally {
      Object.defineProperty(process, 'platform', original)
    }
  })

  it('maps Docker Desktop and WSL paths and rejects unmappable roots', () => {
    expect(
      resolveDaemonMountSource('C:\\work\\repo', 'Docker Desktop', 'win32'),
    ).toBe('C:\\work\\repo')
    expect(
      resolveDaemonMountSource('D:\\work\\repo', 'Ubuntu', 'win32'),
    ).toBe('/mnt/d/work/repo')
    expect(() =>
      resolveDaemonMountSource('/tmp/work', 'Ubuntu', 'win32'),
    ).toThrow(/Cannot map Windows workspace path/u)
  })
})
