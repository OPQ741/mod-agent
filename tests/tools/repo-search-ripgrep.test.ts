/**
 * `repo.search_text` 的 rg 加速路径（ADR 2026-12-10 · 决策 2）。
 *
 * 这里不依赖机器上真的装了 ripgrep：用 `fakeCommandRunner` 回放 rg 的两种输出
 * （`-c` 计数、`-n` 正文），既能锁住解析形状，也能验证"探测失败必须回退"。
 */

import { describe, expect, it } from 'vitest'

import {
  buildRipgrepArgs,
  parseRipgrepCounts,
  parseRipgrepLines,
  probeRipgrep,
} from '../../src/tools/builtin/ripgrep'
import { createSearchTextTool } from '../../src/tools/builtin/repo'
import {
  createTempWorkspace,
  fakeCommandRunner,
  makePathGuard,
  makeToolContext,
  type TempWorkspace,
} from '../helpers'

/** 与 tools.test.ts 里的同名辅助一致：跑完即清理临时工作区。 */
async function withWorkspace<T>(fn: (ws: TempWorkspace) => Promise<T>): Promise<T> {
  const ws = await createTempWorkspace()
  try {
    return await fn(ws)
  } finally {
    await ws.cleanup()
  }
}

const RG_VERSION = { stdout: 'ripgrep 15.2.0 (rev e89fff89ac)\n' }

function rgRunner(overrides: {
  counts?: string
  lines?: string
  countsExit?: number
}): ReturnType<typeof fakeCommandRunner> {
  return fakeCommandRunner((req) => {
    const args = req.args ?? []
    if (args.includes('--version')) return RG_VERSION
    if (args.includes('-c')) {
      return { stdout: overrides.counts ?? '', exitCode: overrides.countsExit ?? 0 }
    }
    if (args.includes('-n')) return { stdout: overrides.lines ?? '' }
    return {}
  })
}

describe('ripgrep 参数与解析', () => {
  it('默认排除 .git 且强制 --hidden，避免与内置 walk 的可见范围不一致', () => {
    const args = buildRipgrepArgs({
      pattern: 'needle',
      caseSensitive: true,
      excludeDirs: ['node_modules', 'dist'],
      withLines: false,
    })
    expect(args).toContain('--hidden')
    expect(args).toContain('!**/.git/**')
    expect(args).toContain('!**/node_modules/**')
    expect(args).toContain('!**/dist/**')
    // pattern 走 -e，路径走 --，两者都不能被当成选项解析
    expect(args.slice(-4)).toEqual(['-e', 'needle', '--', '.'])
  })

  it('扩展名 glob 排在排除规则之后（rg 以最后匹配为准）', () => {
    const args = buildRipgrepArgs({
      pattern: 'x',
      caseSensitive: false,
      extension: '.ts',
      excludeDirs: ['dist'],
      withLines: true,
    })
    expect(args.indexOf('*.ts')).toBeGreaterThan(args.indexOf('!**/dist/**'))
    expect(args).toContain('-i')
    // withLines 才带行号与每文件上限
    expect(args).toContain('-n')
    expect(args.slice(args.indexOf('--max-count'), args.indexOf('--max-count') + 2)).toEqual([
      '--max-count',
      '20',
    ])
  })

  it('计数解析兼容 Windows 分隔符与 CRLF', () => {
    const counts = parseRipgrepCounts('.\\src\\a.ts:2\r\n.\\src\\b.ts:1\r\n')
    expect(counts).toBeDefined()
    expect([...counts!.entries()]).toEqual([
      ['src/a.ts', 2],
      ['src/b.ts', 1],
    ])
  })

  it('正文解析保留行号，并截断超长行', () => {
    const long = 'y'.repeat(500)
    const lines = parseRipgrepLines('./src/a.ts:3:needle here\n./src/a.ts:9:' + long + '\n')
    expect(lines?.get('src/a.ts')?.[0]).toBe('3: needle here')
    expect(lines?.get('src/a.ts')?.[1]!.length).toBeLessThan(240)
  })

  it('无法识别的输出返回 undefined，而不是当成零命中', () => {
    expect(parseRipgrepCounts('ok\n')).toBeUndefined()
    expect(parseRipgrepLines('ok\n')).toBeUndefined()
  })

  it('探测要求输出是 ripgrep 版本串：普通命令输出不算探到', async () => {
    const fake = fakeCommandRunner({ stdout: 'ok' })
    expect(await probeRipgrep(fake, process.cwd())).toBe(false)
    const real = fakeCommandRunner(RG_VERSION)
    expect(await probeRipgrep(real, process.cwd())).toBe(true)
  })
})

describe('repo.search_text 使用 rg 时的行为', () => {
  it('引擎标注 ripgrep，计数来自 -c，默认不返回正文', async () => {
    await withWorkspace(async (ws) => {
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const out = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle',
          withLines: false,
          maxResults: 100,
          caseSensitive: false,
        },
        makeToolContext({
          workspace: ws,
          runCommand: rgRunner({ counts: './src/a.ts:2\n./src/b.ts:1\n' }),
        }),
      )) as {
        engine: string
        hits: Array<{ file: string; count: number; lines: string[] }>
        totalMatches: number
      }
      expect(out.engine).toBe('ripgrep')
      expect(out.hits.map((h) => h.file)).toEqual(['src/a.ts', 'src/b.ts'])
      expect(out.hits.map((h) => h.count)).toEqual([2, 1])
      expect(out.totalMatches).toBe(3)
      expect(out.hits.every((h) => h.lines.length === 0)).toBe(true)
    })
  })

  it('withLines 用第二轮 rg 取正文，只对已命中文件跑', async () => {
    await withWorkspace(async (ws) => {
      const runner = rgRunner({
        counts: './src/a.ts:1\n',
        lines: './src/a.ts:7:needle here\n',
      })
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const out = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle',
          withLines: true,
          maxResults: 100,
          caseSensitive: false,
        },
        makeToolContext({ workspace: ws, runCommand: runner }),
      )) as { engine: string; hits: Array<{ lines: string[] }> }
      expect(out.engine).toBe('ripgrep')
      expect(out.hits[0]!.lines).toEqual(['7: needle here'])
      const lineCall = (runner as unknown as { calls: Array<{ args: string[] }> }).calls.find((c) =>
        c.args.includes('-n'),
      )
      expect(lineCall?.args).toContain('src/a.ts')
      expect(lineCall?.args).not.toContain('.')
    })
  })

  it('命中文件数达到上限时要求收窄，与内置实现同一话术', async () => {
    await withWorkspace(async (ws) => {
      const counts = Array.from({ length: 60 }, (_, i) => `./src/f${i}.ts:1`).join('\n')
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const out = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle',
          withLines: false,
          maxResults: 100,
          caseSensitive: false,
        },
        makeToolContext({ workspace: ws, runCommand: rgRunner({ counts }) }),
      )) as { engine: string; capped?: boolean; hits: unknown[]; note?: string }
      expect(out.engine).toBe('ripgrep')
      expect(out.capped).toBe(true)
      expect(out.hits).toEqual([])
      expect(out.note).toMatch(/narrow/i)
    })
  })

  it('rg 输出不可解析时回退内置实现，且仍能拿到真实结果', async () => {
    await withWorkspace(async (ws) => {
      await ws.write('src/a.ts', 'needle one\nneedle two\n')
      await ws.write('src/b.ts', 'needle three\n')
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const out = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle',
          withLines: false,
          maxResults: 100,
          caseSensitive: false,
        },
        makeToolContext({ workspace: ws, runCommand: rgRunner({ counts: 'ok\n' }) }),
      )) as { engine: string; hits: Array<{ count: number }>; totalMatches: number }
      expect(out.engine).toBe('builtin')
      expect(out.hits.map((h) => h.count).sort()).toEqual([1, 2])
      expect(out.totalMatches).toBe(3)
    })
  })

  it('rg 报错（退出码 2）同样回退，不把错误当零命中', async () => {
    await withWorkspace(async (ws) => {
      await ws.write('src/a.ts', 'needle\n')
      const tool = createSearchTextTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const out = (await tool.execute(
        {
          path: ws.root,
          pattern: 'needle',
          withLines: false,
          maxResults: 100,
          caseSensitive: false,
        },
        makeToolContext({
          workspace: ws,
          runCommand: rgRunner({ counts: '', countsExit: 2 }),
        }),
      )) as { engine: string; totalMatches?: number }
      expect(out.engine).toBe('builtin')
      expect(out.totalMatches).toBe(1)
    })
  })
})
