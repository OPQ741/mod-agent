/**
 * 交付前的四条纯逻辑（`src/runtime/loop/delivery.ts`）。
 *
 * 这些函数决定"任务算不算交付成功"：记住哪条验证失败、报告里怎么描述改动与验证、
 * 变更范围是否越界、以及最终 diff 是否真的存在。它们从 `loop.ts` 搬出来后可以单独跑，
 * 不需要驱动整条主循环 —— 这正是补这一层用例的原因：以前只有端到端断言"报告里有字"。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  buildDeliverySummary,
  computeDiff,
  inspectChangeScope,
  pickFailureAnchor,
} from '../../src/runtime/loop/delivery'
import type { LoopDeps } from '../../src/runtime/loop/index'
import type { ValidationReport } from '../../src/shared/contracts'

function report(
  checks: ValidationReport['checks'],
  status: ValidationReport['status'] = 'failed',
): ValidationReport {
  return { status, checks, acceptance: [] }
}

function depsWith(options: {
  limits?: { maxChangedFiles?: number; maxChangedLines?: number }
  runCommand?: LoopDeps['runCommand']
}): LoopDeps {
  return {
    settings: { limits: options.limits ?? {} },
    logger: { warn: vi.fn() },
    runCommand: options.runCommand,
  } as unknown as LoopDeps
}

describe('delivery · pickFailureAnchor', () => {
  it('没有 failed check（全通过或全跳过）时返回 undefined', () => {
    expect(
      pickFailureAnchor(
        report(
          [
            { id: 'lint', command: ['lint'], status: 'passed', summary: 'ok' },
            { id: 'e2e', command: ['e2e'], status: 'skipped', summary: 'no docker' },
          ],
          'partial',
        ),
      ),
    ).toBeUndefined()
  })

  it('只取第一条 failed，并保留错误定位所需的 exitCode 与产物 URI', () => {
    expect(
      pickFailureAnchor(
        report([
          { id: 'typecheck', command: ['tsc'], status: 'passed', summary: 'ok' },
          {
            id: 'test',
            command: ['npm', 'test'],
            status: 'failed',
            exitCode: 1,
            summary: 'TS2345 at a.ts:3',
            artifactUri: 'mod://artifact/validation/test',
          },
          { id: 'lint', command: ['lint'], status: 'failed', summary: 'second failure' },
        ]),
      ),
    ).toEqual({
      checkId: 'test',
      exitCode: 1,
      summary: 'TS2345 at a.ts:3',
      artifactUri: 'mod://artifact/validation/test',
    })
  })

  it('可选字段缺失时不在锚点里塞 undefined（exactOptionalPropertyTypes）', () => {
    const anchor = pickFailureAnchor(
      report([{ id: 'test', command: ['npm', 'test'], status: 'failed', summary: 'boom' }]),
    )
    expect(anchor).not.toHaveProperty('exitCode')
    expect(anchor).not.toHaveProperty('artifactUri')
  })
})

describe('delivery · buildDeliverySummary', () => {
  it('没有验证时明确写"这是验证缺口，不是通过"', () => {
    const text = buildDeliverySummary('改了 add', undefined, [])
    expect(text).toContain('# Delivery report')
    expect(text).toContain('改了 add')
    expect(text).toContain('## Changed files (0)')
    expect(text).toContain('- (none)')
    expect(text).toContain('This is a verification gap, not a pass.')
  })

  it('有验证时逐条列命令、状态与退出码；没有 exitCode 的检查不多打括号', () => {
    const text = buildDeliverySummary(
      '改了 add',
      report([
        {
          id: 'typecheck',
          command: ['npm', 'run', 'typecheck'],
          status: 'failed',
          exitCode: 2,
          summary: '',
        },
        { id: 'test', command: ['npm', 'test'], status: 'passed', summary: '' },
      ]),
      ['src/math.js', 'test/math.test.js'],
    )
    expect(text).toContain('## Changed files (2)')
    expect(text).toContain('- src/math.js')
    expect(text).toContain('Status: failed')
    expect(text).toContain('- [failed] typecheck: npm run typecheck (exit 2)')
    expect(text).toContain('- [passed] test: npm test')
    expect(text).not.toContain('test: npm test (exit')
  })

  it('容器档：交付报告如实写镜像/挂载/网络/容器用户/限额', () => {
    const text = buildDeliverySummary('改了 add', undefined, [], {
      backend: 'docker',
      image: 'node:22-alpine',
      mount: '/mnt/c/work:/workspace:rw',
      network: 'none',
      containerUser: { kind: 'root', reason: 'no-uid-mapping' },
      limits: { cpus: 0.5, memory: '512m', pids: 128 },
      note: '只读 Git 检查仍在宿主执行',
    })
    expect(text).toContain('## Sandbox isolation')
    expect(text).toContain('Backend: docker')
    expect(text).toContain('Image: node:22-alpine')
    expect(text).toContain('Mount: /mnt/c/work:/workspace:rw')
    expect(text).toContain('Network: none')
    // Windows 宿主没有 uid 映射，必须写成 root，而不是"看起来隔离了"；原因原样透出
    expect(text).toContain('Container user: root (no-uid-mapping)')
    expect(text).toContain('Limits: cpus=0.5 · memory=512m · pids=128')
    expect(text).toContain('Note: 只读 Git 检查仍在宿主执行')
  })

  it('受限子进程档：写明宿主执行、无容器与无限额，不假装隔离', () => {
    const text = buildDeliverySummary('改了 add', undefined, [], {
      backend: 'restricted-subprocess',
      mount: '(宿主工作区，未挂载)',
      network: 'inherit',
      containerUser: { kind: 'host' },
    })
    expect(text).toContain('Backend: restricted-subprocess')
    expect(text).toContain('Container user: host (no container)')
    expect(text).toContain('Limits: none (runs on host)')
  })

  it('没有隔离事实时明写"未报告"，而不是留空让人默认有隔离', () => {
    const text = buildDeliverySummary('改了 add', undefined, [])
    expect(text).toContain('## Sandbox isolation')
    expect(text).toContain('Not reported')
  })
})

describe('delivery · inspectChangeScope', () => {
  it('未配置任何阈值时零成本返回：不跑 git', async () => {
    const runCommand = vi.fn()
    const deps = depsWith({ limits: {}, runCommand })
    await expect(inspectChangeScope(deps, '/repo', 10)).resolves.toBeUndefined()
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('只配文件数时不跑 git，直接按文件数判定', async () => {
    const runCommand = vi.fn()
    const deps = depsWith({ limits: { maxChangedFiles: 2 }, runCommand })
    await expect(inspectChangeScope(deps, '/repo', 3)).resolves.toContain('maxChangedFiles=2')
    await expect(inspectChangeScope(deps, '/repo', 2)).resolves.toBeUndefined()
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('配了行数上限时用 git diff --numstat 的真实统计', async () => {
    const runCommand = vi.fn(async () => ({
      stdout: '10\t5\tsrc/a.ts\n2\t1\tsrc/b.ts\n-\t-\tlogo.png\n',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
      timedOut: false,
      truncated: false,
      cancelled: false,
      outputLimitExceeded: false,
    }))
    const deps = depsWith({ limits: { maxChangedLines: 100 }, runCommand })
    await expect(inspectChangeScope(deps, '/repo', 1)).resolves.toBeUndefined()

    const strict = depsWith({ limits: { maxChangedLines: 10 }, runCommand })
    await expect(inspectChangeScope(strict, '/repo', 1)).resolves.toContain(
      'Changed 18 lines, exceeding limits.maxChangedLines=10',
    )
    expect(runCommand).toHaveBeenCalledWith(
      expect.objectContaining({ executable: 'git', args: ['diff', '--numstat'], cwd: '/repo' }),
    )
  })

  it('git 失败（非 Git 工作区）不阻断：告警后只按文件数判定', async () => {
    const runCommand = vi.fn(async () => ({
      stdout: 'not a git repository',
      stderr: 'fatal',
      exitCode: 128,
      durationMs: 1,
      timedOut: false,
      truncated: false,
      cancelled: false,
      outputLimitExceeded: false,
    }))
    const deps = depsWith({ limits: { maxChangedLines: 10 }, runCommand })
    await expect(inspectChangeScope(deps, '/repo', 1)).resolves.toBeUndefined()
  })

  it('git 命令抛错时记一次 warn，守卫本身不失败', async () => {
    const logger = { warn: vi.fn() }
    const deps = {
      settings: { limits: { maxChangedLines: 10 } },
      logger,
      runCommand: vi.fn(async () => {
        throw new Error('spawn git ENOENT')
      }),
    } as unknown as LoopDeps
    await expect(inspectChangeScope(deps, '/repo', 5)).resolves.toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith('change_scope.numstat_failed', {
      error: 'spawn git ENOENT',
    })
  })

  it('文件数与行数同时越界时先报文件数（稳定的优先级）', async () => {
    const runCommand = vi.fn(async () => ({
      stdout: '100\t100\tsrc/a.ts\n',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
      timedOut: false,
      truncated: false,
      cancelled: false,
      outputLimitExceeded: false,
    }))
    const deps = depsWith({ limits: { maxChangedFiles: 1, maxChangedLines: 10 }, runCommand })
    await expect(inspectChangeScope(deps, '/repo', 2)).resolves.toContain('maxChangedFiles=1')
  })
})

describe('delivery · computeDiff', () => {
  it('只统计内容真的变了的文件，内容相同不产生空 diff', async () => {
    const before: Record<string, string> = { 'a.ts': 'old', 'b.ts': 'same' }
    const after: Record<string, string> = { 'a.ts': 'new', 'b.ts': 'same' }
    const summary = await computeDiff(
      ['a.ts', 'b.ts'],
      async (file) => before[file],
      async (file) => after[file],
    )
    expect(summary.fileCount).toBe(1)
    expect(summary.files[0]?.path).toBe('a.ts')
    expect(summary.totalAdditions).toBe(1)
    expect(summary.totalDeletions).toBe(1)
  })

  it('新增文件（改前缺失）与删除文件（改后缺失）都按空串处理', async () => {
    const summary = await computeDiff(
      ['created.ts', 'deleted.ts'],
      async (file) => (file === 'created.ts' ? undefined : 'gone'),
      async (file) => (file === 'deleted.ts' ? undefined : 'fresh'),
    )
    expect(summary.fileCount).toBe(2)
    const created = summary.files.find((file) => file.path === 'created.ts')
    const deleted = summary.files.find((file) => file.path === 'deleted.ts')
    expect(created?.additions).toBe(1)
    expect(deleted?.deletions).toBe(1)
  })

  it('两边都读不到（文件被并发删掉）时不产生 diff，也不抛错', async () => {
    const summary = await computeDiff(
      ['ghost.ts'],
      async () => undefined,
      async () => undefined,
    )
    expect(summary.fileCount).toBe(0)
  })
})
