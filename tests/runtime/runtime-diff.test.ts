/**
 * `AgentRuntime.diff()`：只读取回工作区改动，复用沙箱通道（不另开 exec 路径）。
 * 用真实 git 临时仓库验证，不依赖网络。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

import { createTempWorkspace, createTestRuntime } from '../helpers'

const exec = promisify(execFile)

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await exec('git', args as string[], { cwd, windowsHide: true, shell: false })
}

describe('runtime.diff', () => {
  it('返回工作区 diff 全文与 --stat 摘要', async () => {
    const ws = await createTempWorkspace()
    try {
      await git(ws.root, ['init', '-b', 'main'])
      await git(ws.root, ['config', 'user.email', 'test@example.com'])
      await git(ws.root, ['config', 'user.name', 'Test'])
      await ws.write('a.txt', 'line one\n')
      await git(ws.root, ['add', '.'])
      await git(ws.root, ['commit', '-m', 'init'])
      await ws.write('a.txt', 'line two\n')

      const runtime = await createTestRuntime({ workspace: ws, script: [] })
      try {
        const full = await runtime.diff()
        expect(full.exitCode).toBe(0)
        expect(full.stdout).toContain('-line one')
        expect(full.stdout).toContain('+line two')

        const stat = await runtime.diff({ statOnly: true })
        expect(stat.exitCode).toBe(0)
        expect(stat.stdout).toContain('a.txt')
        expect(stat.stdout).toContain('1 insertion(+)')
        expect(stat.stdout).toContain('1 deletion(-)')
      } finally {
        await runtime.close()
      }
    } finally {
      await ws.cleanup()
    }
  })
})
