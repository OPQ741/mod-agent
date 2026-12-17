/**
 * repo.search_text 安全回归。
 *
 * 必须证明恶意正则无法阻塞 Runtime 主线程，扫描也有确定的资源上限。
 */

import { describe, expect, it } from 'vitest'
import { createSearchTextTool } from '../../src/tools/builtin/repo'
import { createTempWorkspace, makePathGuard, makeToolContext } from '../helpers'

describe('repo.search_text 安全边界', () => {
  it('病态正则超时后终止 Worker，不阻塞主线程', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('re2d.txt', `${'a'.repeat(30_000)}!`)
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const startedAt = Date.now()

      await expect(
        tool.execute(
          {
            path: ws.root,
            pattern: '^(a|aa)+$',
            withLines: false,
            maxResults: 10,
            caseSensitive: true,
          },
          makeToolContext({ workspace: ws }),
        ),
      ).rejects.toThrow(/time limit/i)

      // 上界 = Worker 启动预算（5s）+ 单文件匹配预算（1.5s）+ 余量：
      // 线程启动延迟不再算进正则匹配预算，所以这里不再用 5s 卡总耗时。
      expect(Date.now() - startedAt).toBeLessThan(10_000)
      // Worker 被终止后，主线程仍能安排并完成后续事件循环任务。
      await expect(new Promise<void>((resolve) => setImmediate(resolve))).resolves.toBeUndefined()
    } finally {
      await ws.cleanup()
    }
  })

  it('正常正则搜索结果与 withLines 语义保持不变', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('src/a.ts', 'needle one\nneedle two\n')
      await ws.write('src/b.ts', 'other\n')
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const result = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle\\s+one',
          withLines: true,
          maxResults: 10,
          caseSensitive: true,
        },
        makeToolContext({ workspace: ws }),
      )) as {
        matchedFiles: number
        totalMatches: number
        hits: Array<{ file: string; count: number; lines: string[] }>
        truncated: boolean
      }

      expect(result.matchedFiles).toBe(1)
      expect(result.totalMatches).toBe(1)
      expect(result.hits[0]?.file).toBe('src/a.ts')
      expect(result.hits[0]?.lines[0]).toContain('needle one')
      expect(result.truncated).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })

  it('跳过超大文件时明确标记搜索不完整', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('large.txt', 'x'.repeat(2 * 1024 * 1024 + 1))
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const result = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle',
          withLines: false,
          maxResults: 10,
          caseSensitive: true,
        },
        makeToolContext({ workspace: ws }),
      )) as { truncated: boolean; note: string; scannedFiles: number }

      expect(result.truncated).toBe(true)
      expect(result.scannedFiles).toBe(0)
      expect(result.note).toMatch(/search budget/i)
    } finally {
      await ws.cleanup()
    }
  })

  it('限制正则长度，避免把超长模式输入到 Worker', async () => {
    const ws = await createTempWorkspace()
    try {
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const parsed = tool.inputSchema.safeParse({
        path: ws.root,
        pattern: 'x'.repeat(257),
        withLines: false,
        maxResults: 10,
        caseSensitive: true,
      })
      expect(parsed.success).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })
})
