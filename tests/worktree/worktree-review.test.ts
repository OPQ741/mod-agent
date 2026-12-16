import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { createMemoryIo } from '../../src/cli/io'
import { runWorktreeReview, safeTerminalText } from '../../src/cli/worktree-review'
import { createWorktree, removeWorktree, type WorktreeInfo } from '../../src/worktree/index'
import { removeTempDir } from '../helpers'

const execFileAsync = promisify(execFile)
const roots: string[] = []
const worktrees: WorktreeInfo[] = []

afterEach(async () => {
  while (worktrees.length > 0) {
    const info = worktrees.pop()
    if (info) await removeWorktree(info).catch(() => undefined)
  }
  while (roots.length > 0) {
    const root = roots.pop()
    if (root) await removeTempDir(root)
  }
})

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, windowsHide: true, shell: false })
}

async function fixture(): Promise<{ root: string; info: WorktreeInfo }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mod-review-cli-'))
  roots.push(root)
  await git(root, ['init', '-b', 'main'])
  await git(root, ['config', 'user.email', 'test@example.com'])
  await git(root, ['config', 'user.name', 'Test'])
  const original =
    [
      'const first = 1',
      ...Array.from({ length: 16 }, (_, index) => `const keep${index} = ${index}`),
      'const second = 2',
    ].join('\n') + '\n'
  await fs.writeFile(path.join(root, 'sample.ts'), original, 'utf8')
  await git(root, ['add', '.'])
  await git(root, ['commit', '-m', 'fixture'])
  const info = await createWorktree({ cwd: root, taskId: 'review-cli' })
  worktrees.push(info)
  await fs.writeFile(
    path.join(info.path, 'sample.ts'),
    original
      .replace('const first = 1', 'const first = 10')
      .replace('const second = 2', 'const second = 20'),
    'utf8',
  )
  return { root, info }
}

/**
 * 这一组要真建 git 仓库、真开 PTY 读按键，单例实测 5–11s；全量并行（62 个 worker）
 * 时会撞上 30s 的全局 testTimeout，出现与代码无关的偶发失败。单独放宽到 60s。
 */
describe('worktree review CLI', { timeout: 60_000 }, () => {
  it('strips terminal control sequences with a linear scan', () => {
    const input = '\u001b]title\u0007safe\u001b[31mred\u001b[0m\u001bPignored\u001b\\end\u0085'
    expect(safeTerminalText(input)).toBe('saferedend')
    expect(safeTerminalText(`\u001b]`.repeat(10_000) + '\u0007ok')).toBe('ok')
  })

  it('requires a TTY rather than silently skipping the review', async () => {
    const { info } = await fixture()
    const io = createMemoryIo()
    const code = await runWorktreeReview({ io, cwd: info.repoRoot, target: 'review-cli' })
    expect(code).toBe(1)
    expect(io.stderrText()).toContain('需要交互式终端')
  })

  it('can reject one hunk and accept another without losing either decision', async () => {
    const { info } = await fixture()
    const io = createMemoryIo({ isTty: true, answers: ['r', 'a'] })
    const code = await runWorktreeReview({ io, cwd: info.repoRoot, target: 'review-cli' })
    expect(code).toBe(0)
    expect(io.stdoutText()).toContain('拒绝 1')
    expect(
      (await fs.readFile(path.join(info.path, 'sample.ts'), 'utf8')).replace(/\r\n/gu, '\n'),
    ).toContain('const first = 1')
    expect(
      (await fs.readFile(path.join(info.path, 'sample.ts'), 'utf8')).replace(/\r\n/gu, '\n'),
    ).toContain('const second = 20')
  })

  it('quit leaves the current and remaining hunks untouched', async () => {
    const { info } = await fixture()
    const io = createMemoryIo({ isTty: true, answers: ['q'] })
    const code = await runWorktreeReview({ io, cwd: info.repoRoot, target: 'review-cli' })
    expect(code).toBe(0)
    const content = await fs.readFile(path.join(info.path, 'sample.ts'), 'utf8')
    expect(content).toContain('const first = 10')
    expect(content).toContain('const second = 20')
  })
})
