/**
 * `mod worktree *` 执行体：只测"选中哪个检出 / 错误怎么说"。
 *
 * worktree 模块本身用真实 git 在 worktree 里已被 cli 端到端覆盖；
 * 这里把模块替换成桩，专注执行体的分支：0 匹配、多匹配、JSON/--stat 冲突、
 * clean 跳过有改动或未合并提交的检出、以及每类失败给用户的文案。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CliIo } from '../../src/cli/io'
import { EXIT_ERROR, EXIT_OK } from '../../src/runtime/driver'

const mocks = vi.hoisted(() => ({
  findRepoRoot: vi.fn(),
  listWorktrees: vi.fn(),
  worktreeStatus: vi.fn(),
  worktreeDiff: vi.fn(),
  worktreeDiffStructured: vi.fn(),
  rejectWorktreeHunk: vi.fn(),
  removeWorktree: vi.fn(),
}))

vi.mock('../../src/worktree/index', () => mocks)

const {
  executeWorktreeClean,
  executeWorktreeDiff,
  executeWorktreeList,
  executeWorktreeRejectHunk,
} = await import('../../src/cli/execute/worktree')

interface IoCapture {
  io: CliIo
  out: string[]
  err: string[]
}

function makeIo(): IoCapture {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      isTty: false,
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
      ask: async () => null,
      close: () => undefined,
    },
  }
}

const info = (branch: string, overrides: Record<string, unknown> = {}) => ({
  repoRoot: '/repo',
  path: `/repo-worktrees/${branch.replace(/\//g, '-')}`,
  branch,
  baseCommit: 'abcdef1234567890',
  ...overrides,
})

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.findRepoRoot.mockResolvedValue('/repo')
  mocks.listWorktrees.mockResolvedValue([])
  mocks.worktreeStatus.mockResolvedValue({
    dirty: false,
    changedFiles: 0,
    unmergedCommits: 0,
    summary: '',
  })
  mocks.removeWorktree.mockResolvedValue(undefined)
})

describe('executeWorktreeList', () => {
  it('findRepoRoot 失败：把原因写到 stderr 并返回错误码', async () => {
    const capture = makeIo()
    mocks.findRepoRoot.mockRejectedValue(new Error('不在 git 仓库里'))
    await expect(executeWorktreeList({ io: capture.io, cwd: '/tmp', asJson: false })).resolves.toBe(
      EXIT_ERROR,
    )
    expect(capture.err.join('')).toContain('不在 git 仓库里')
  })

  it('空列表：明确说没有托管检出；JSON 模式输出 []', async () => {
    const text = makeIo()
    await expect(executeWorktreeList({ io: text.io, cwd: '/repo', asJson: false })).resolves.toBe(
      EXIT_OK,
    )
    expect(text.out.join('')).toContain('没有由 mod-agent 创建的 worktree')

    const json = makeIo()
    await executeWorktreeList({ io: json.io, cwd: '/repo', asJson: true })
    expect(JSON.parse(json.out.join(''))).toEqual([])
  })

  it('列表带脏/未合并信息与 12 位 HEAD；干净则写"干净"', async () => {
    mocks.listWorktrees.mockResolvedValue([info('mod/a'), info('mod/b')])
    mocks.worktreeStatus
      .mockResolvedValueOnce({ dirty: true, changedFiles: 3, unmergedCommits: 1, summary: '' })
      .mockResolvedValueOnce({ dirty: false, changedFiles: 0, unmergedCommits: 0, summary: '' })

    const capture = makeIo()
    await expect(
      executeWorktreeList({ io: capture.io, cwd: '/repo', asJson: false }),
    ).resolves.toBe(EXIT_OK)
    const text = capture.out.join('')
    expect(text).toContain('分支 mod/a · HEAD abcdef123456 · 3 个未提交改动 / 1 个未合并提交')
    expect(text).toContain('分支 mod/b · HEAD abcdef123456 · 干净')
  })

  it('listWorktrees 抛错：错误信息可读，不吞成空列表', async () => {
    mocks.listWorktrees.mockRejectedValue('git failed')
    const capture = makeIo()
    await expect(
      executeWorktreeList({ io: capture.io, cwd: '/repo', asJson: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(capture.err.join('')).toContain('git failed')
  })
})

describe('executeWorktreeDiff · 选择目标', () => {
  it('target 同时匹配完整分支、后缀、目录名或路径；0 与多匹配都拒绝', async () => {
    mocks.listWorktrees.mockResolvedValue([
      info('mod/a'),
      info('feature/mod/a'),
      info('mod/b', { path: '/repo-worktrees/mod-a-extra' }),
    ])

    // 0 匹配
    const missing = makeIo()
    await expect(
      executeWorktreeDiff({ io: missing.io, cwd: '/repo', target: 'nope', stat: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(missing.err.join('')).toContain('没有找到匹配 "nope"')

    // 多匹配（mod/a 与 feature/mod/a 都以 /a 结尾）
    const many = makeIo()
    await expect(
      executeWorktreeDiff({ io: many.io, cwd: '/repo', target: 'a', stat: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(many.err.join('')).toContain('匹配到多个检出')
    expect(many.err.join('')).toContain('feature/mod/a')
  })

  it('--json 与 --stat 互斥；先报冲突，不执行 diff', async () => {
    mocks.listWorktrees.mockResolvedValue([info('mod/a')])
    const capture = makeIo()
    await expect(
      executeWorktreeDiff({ io: capture.io, cwd: '/repo', target: 'a', stat: true, asJson: true }),
    ).resolves.toBe(EXIT_ERROR)
    expect(capture.err.join('')).toContain('--json 与 --stat 不能同时使用')
    expect(mocks.worktreeDiffStructured).not.toHaveBeenCalled()
    expect(mocks.worktreeDiff).not.toHaveBeenCalled()
  })

  it('JSON 模式输出结构化文档；默认模式空 diff 给固定文案', async () => {
    mocks.listWorktrees.mockResolvedValue([info('mod/a')])
    mocks.worktreeDiffStructured.mockResolvedValue({
      files: [],
      additions: 0,
      deletions: 0,
      hunkCount: 0,
    })

    const json = makeIo()
    await expect(
      executeWorktreeDiff({
        io: json.io,
        cwd: '/repo',
        target: 'mod/a',
        stat: false,
        asJson: true,
      }),
    ).resolves.toBe(EXIT_OK)
    expect(JSON.parse(json.out.join(''))).toEqual({
      files: [],
      additions: 0,
      deletions: 0,
      hunkCount: 0,
    })

    mocks.worktreeDiff.mockResolvedValue('')
    const empty = makeIo()
    await expect(
      executeWorktreeDiff({ io: empty.io, cwd: '/repo', target: 'mod/a', stat: false }),
    ).resolves.toBe(EXIT_OK)
    expect(empty.out.join('')).toContain('(没有未提交改动)')
  })

  it('findRepoRoot 失败与 diff 抛错都返回 EXIT_ERROR', async () => {
    const missing = makeIo()
    mocks.findRepoRoot.mockRejectedValue(new Error('not a repo'))
    await expect(
      executeWorktreeDiff({ io: missing.io, cwd: '/repo', target: 'a', stat: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(missing.err.join('')).toContain('not a repo')

    mocks.findRepoRoot.mockResolvedValue('/repo')
    mocks.listWorktrees.mockResolvedValue([info('mod/a')])
    mocks.worktreeDiff.mockRejectedValue(new Error('git diff bombe'))
    const failing = makeIo()
    await expect(
      executeWorktreeDiff({ io: failing.io, cwd: '/repo', target: 'mod/a', stat: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(failing.err.join('')).toContain('git diff bombe')
  })
})

describe('executeWorktreeRejectHunk', () => {
  const document = {
    files: [
      {
        path: 'src/a.ts',
        hunks: [{ index: 0, patch: 'PATCH-0', patchHash: 'hash-0' }],
      },
    ],
  }

  const run = (overrides: Record<string, unknown>, capture = makeIo()) =>
    executeWorktreeRejectHunk({
      io: capture.io,
      cwd: '/repo',
      target: 'mod/a',
      filePath: 'src/a.ts',
      hunkIndex: '0',
      patchHash: 'hash-0',
      ...overrides,
    }).then((code) => ({ code, capture }))

  beforeEach(() => {
    mocks.listWorktrees.mockResolvedValue([info('mod/a')])
    mocks.worktreeDiffStructured.mockResolvedValue(document)
    mocks.rejectWorktreeHunk.mockResolvedValue(undefined)
  })

  it('0 匹配与多匹配给不同文案', async () => {
    mocks.listWorktrees.mockResolvedValue([])
    const none = await run({})
    expect(none.code).toBe(EXIT_ERROR)
    expect(none.capture.err.join('')).toContain('没有找到匹配 "mod/a"')

    mocks.listWorktrees.mockResolvedValue([info('mod/a'), info('feature/mod/a')])
    const many = await run({})
    expect(many.code).toBe(EXIT_ERROR)
    expect(many.capture.err.join('')).toContain('匹配到多个检出')
  })

  it('hunkIndex 必须是非负整数', async () => {
    for (const bad of ['-1', 'abc', '1.5']) {
      const result = await run({ hunkIndex: bad })
      expect(result.code).toBe(EXIT_ERROR)
      expect(result.capture.err.join('')).toContain('必须是从 0 开始的非负整数')
    }
  })

  it('文件或 Hunk 不存在 / patch hash 不匹配：拒绝执行撤销', async () => {
    const missingFile = await run({ filePath: 'src/other.ts' })
    expect(missingFile.code).toBe(EXIT_ERROR)
    expect(missingFile.capture.err.join('')).toContain('找不到文件或 Hunk')

    const outOfRange = await run({ hunkIndex: '5' })
    expect(outOfRange.code).toBe(EXIT_ERROR)
    expect(outOfRange.capture.err.join('')).toContain('#5')

    const stale = await run({ patchHash: 'hash-old' })
    expect(stale.code).toBe(EXIT_ERROR)
    expect(stale.capture.err.join('')).toContain('Hunk 已变化或 patch hash 不匹配')
    expect(mocks.rejectWorktreeHunk).not.toHaveBeenCalled()
  })

  it('全部一致时才调用撤销，并且只传 expectedPatch', async () => {
    const result = await run({})
    expect(result.code).toBe(EXIT_OK)
    expect(mocks.rejectWorktreeHunk).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'mod/a' }),
      { filePath: 'src/a.ts', hunkIndex: 0, expectedPatch: 'PATCH-0' },
    )
    expect(result.capture.out.join('')).toContain('已拒绝 src/a.ts 的 Hunk #0')
  })

  it('底层抛错时转成错误码，不让异常冒到 CLI 顶层', async () => {
    mocks.rejectWorktreeHunk.mockRejectedValue(new Error('patch 反应用失败'))
    const result = await run({})
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.capture.err.join('')).toContain('patch 反应用失败')
  })
})

describe('executeWorktreeClean', () => {
  it('findRepoRoot 失败 / 空列表', async () => {
    const missing = makeIo()
    mocks.findRepoRoot.mockRejectedValue(new Error('not a repo'))
    await expect(
      executeWorktreeClean({ io: missing.io, cwd: '/repo', force: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(missing.err.join('')).toContain('not a repo')

    mocks.findRepoRoot.mockResolvedValue('/repo')
    const empty = makeIo()
    await expect(executeWorktreeClean({ io: empty.io, cwd: '/repo', force: false })).resolves.toBe(
      EXIT_OK,
    )
    expect(empty.out.join('')).toContain('没有需要清理的 worktree')
  })

  it('有改动或未合并提交时默认跳过并汇总；--force 才删除', async () => {
    const dirty = info('mod/dirty')
    const clean = info('mod/clean')
    const unmerged = info('mod/unmerged')
    mocks.listWorktrees.mockResolvedValue([dirty, clean, unmerged])
    mocks.worktreeStatus.mockImplementation(async (item: { branch: string }) => {
      if (item.branch === 'mod/dirty') {
        return { dirty: true, changedFiles: 2, unmergedCommits: 0, summary: '' }
      }
      if (item.branch === 'mod/unmerged') {
        return { dirty: false, changedFiles: 0, unmergedCommits: 3, summary: '' }
      }
      return { dirty: false, changedFiles: 0, unmergedCommits: 0, summary: '' }
    })

    const skipped = makeIo()
    await expect(
      executeWorktreeClean({ io: skipped.io, cwd: '/repo', force: false }),
    ).resolves.toBe(EXIT_ERROR)
    expect(skipped.err.join('')).toContain('[跳过]')
    expect(skipped.err.join('')).toContain('2 个未提交改动')
    expect(skipped.err.join('')).toContain('2 个 worktree 仍有改动，未删除')
    // 干净的照删；有未合并提交的也被跳过（没有 --force 不能丢产出）
    expect(mocks.removeWorktree).toHaveBeenCalledWith(clean, { removeBranch: true })
    expect(mocks.removeWorktree).not.toHaveBeenCalledWith(unmerged, expect.anything())
    expect(mocks.removeWorktree).not.toHaveBeenCalledWith(dirty, expect.anything())

    mocks.removeWorktree.mockClear()
    const forced = makeIo()
    await expect(executeWorktreeClean({ io: forced.io, cwd: '/repo', force: true })).resolves.toBe(
      EXIT_OK,
    )
    expect(mocks.removeWorktree).toHaveBeenCalledTimes(3)
    // 有未合并提交：删检出但保留分支，提交不能跟着目录一起消失
    expect(mocks.removeWorktree).toHaveBeenCalledWith(unmerged, { removeBranch: false })
    expect(forced.out.join('')).toContain('已删除')
    expect(forced.out.join('')).toContain('分支 mod/unmerged 保留，含未合并提交')
  })

  it('删除过程中抛错时停止并返回错误码', async () => {
    mocks.listWorktrees.mockResolvedValue([info('mod/a')])
    mocks.removeWorktree.mockRejectedValue(new Error('worktree locked'))
    const capture = makeIo()
    await expect(executeWorktreeClean({ io: capture.io, cwd: '/repo', force: true })).resolves.toBe(
      EXIT_ERROR,
    )
    expect(capture.err.join('')).toContain('worktree locked')
  })
})
