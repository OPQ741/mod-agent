import { describe, expect, it } from 'vitest'

import { createRepoImpactTool } from '../../src/tools/builtin/impact'
import { createTempWorkspace } from '../helpers'

type AffectedEntry = { file: string; depth: number; invoked: boolean }

describe('repo.impact · 导入图', () => {
  it('returns direct and transitive importers in nearest-first order', async () => {
    const workspace = await createTempWorkspace('mod-impact-')
    try {
      await workspace.write('src/core.ts', 'export const core = 1\n')
      await workspace.write(
        'src/feature.ts',
        'import { core } from "./core"\nexport const feature = core\n',
      )
      await workspace.write(
        'src/page.ts',
        'import { feature } from "./feature"\nexport const page = feature\n',
      )
      await workspace.write('src/unrelated.ts', 'export const unrelated = true\n')
      await workspace.write(
        'tests/core.test.ts',
        'import { core } from "../src/core"\nexpect(core).toBe(1)\n',
      )

      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        {
          changedPaths: ['src/core.ts'],
          maxDepth: 3,
          limit: 10,
        },
        {} as never,
      )) as {
        changedPaths: string[]
        missingPaths: string[]
        affected: AffectedEntry[]
        affectedTests: AffectedEntry[]
        affectedTestsTruncated: boolean
        truncated: boolean
      }

      expect(result.changedPaths).toEqual(['src/core.ts'])
      expect(result.missingPaths).toEqual([])
      // 这些文件只 import / 引用，没有调用核心符号 → invoked=false
      expect(result.affected).toEqual([
        { file: 'src/feature.ts', depth: 1, invoked: false },
        { file: 'tests/core.test.ts', depth: 1, invoked: false },
        { file: 'src/page.ts', depth: 2, invoked: false },
      ])
      expect(result.truncated).toBe(false)
      expect(result.affectedTests).toEqual([
        { file: 'tests/core.test.ts', depth: 1, invoked: false },
      ])
      expect(result.affectedTestsTruncated).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })

  it('circular imports do not re-enter changed files or loop forever', async () => {
    const workspace = await createTempWorkspace('mod-impact-')
    try {
      await workspace.write(
        'src/core.ts',
        'import { feature } from "./feature"\nexport const core = feature\n',
      )
      await workspace.write(
        'src/feature.ts',
        'import { core } from "./core"\nexport const feature = core\n',
      )
      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        { changedPaths: ['src/core.ts'], maxDepth: 5, limit: 10 },
        {} as never,
      )) as { affected: { file: string }[] }
      expect(result.affected.map((entry) => entry.file)).toEqual(['src/feature.ts'])
    } finally {
      await workspace.cleanup()
    }
  })

  it('reports unindexed changed paths and rejects workspace traversal', async () => {
    const workspace = await createTempWorkspace('mod-impact-')
    try {
      await workspace.write('src/core.ts', 'export const core = 1\n')
      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })

      const missing = (await tool.execute(
        {
          changedPaths: ['src/deleted.ts'],
          maxDepth: 2,
          limit: 10,
        },
        {} as never,
      )) as { missingPaths: string[]; affected: unknown[] }
      expect(missing.missingPaths).toEqual(['src/deleted.ts'])
      expect(missing.affected).toEqual([])

      await expect(
        tool.execute(
          {
            changedPaths: ['../outside.ts'],
            maxDepth: 2,
            limit: 10,
          },
          {} as never,
        ),
      ).rejects.toThrow(/inside the workspace/)
      await expect(
        tool.execute({ changedPaths: ['.'], maxDepth: 2, limit: 10 }, {} as never),
      ).rejects.toThrow(/invalid workspace-relative path/)
    } finally {
      await workspace.cleanup()
    }
  })

  it('deduplicates overlapping changed paths and caps returned impact', async () => {
    const workspace = await createTempWorkspace('mod-impact-')
    try {
      await workspace.write('src/core.ts', 'export const core = 1\n')
      await workspace.write('src/a.ts', 'import { core } from "./core"\nexport const a = core\n')
      await workspace.write('src/b.ts', 'import { core } from "./core"\nexport const b = core\n')
      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        {
          changedPaths: ['src/core.ts', 'src/core.ts'],
          maxDepth: 1,
          limit: 1,
        },
        {} as never,
      )) as {
        changedPaths: string[]
        affected: unknown[]
        affectedTests: unknown[]
        affectedTestsTruncated: boolean
        truncated: boolean
      }

      expect(result.changedPaths).toEqual(['src/core.ts'])
      expect(result.affected).toHaveLength(1)
      expect(result.truncated).toBe(true)
      expect(result.affectedTestsTruncated).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })
})

describe('repo.impact · 调用检测', () => {
  it('marks files that call the changed module as invoked, and skips type-only consumers', async () => {
    const workspace = await createTempWorkspace('mod-impact-call-')
    try {
      await workspace.write('src/utils.ts', 'export function helper() { return 1 }\n')
      await workspace.write(
        'src/direct.ts',
        'import { helper } from "./utils"\nexport function run() { return helper() }\n',
      )
      await workspace.write(
        'src/ns.ts',
        'import * as U from "./utils"\nexport function run() { return U.helper() }\n',
      )
      // 纯类型使用者：实现改动不应波及
      await workspace.write(
        'src/type-only.ts',
        'import type { helper } from "./utils"\nexport type Helper = typeof helper\n',
      )
      await workspace.write(
        'src/transitive.ts',
        'import { run } from "./direct"\nexport function go() { return run() }\n',
      )
      await workspace.write('src/unrelated.ts', 'export const unrelated = true\n')

      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        {
          changedPaths: ['src/utils.ts'],
          maxDepth: 3,
          limit: 10,
        },
        {} as never,
      )) as { affected: AffectedEntry[]; missingPaths: string[] }

      expect(result.missingPaths).toEqual([])
      expect(result.affected).toEqual([
        { file: 'src/direct.ts', depth: 1, invoked: true },
        { file: 'src/ns.ts', depth: 1, invoked: true },
        // 调用链到达：调 direct 导出的 run（run 又调 utils 的 helper）
        { file: 'src/transitive.ts', depth: 2, invoked: true },
      ])
      const affectedFiles = result.affected.map((entry) => entry.file)
      expect(affectedFiles).not.toContain('src/type-only.ts')
      expect(affectedFiles).not.toContain('src/unrelated.ts')
    } finally {
      await workspace.cleanup()
    }
  })

  it('namespaced object method call also marks the caller as invoked', async () => {
    const workspace = await createTempWorkspace('mod-impact-method-')
    try {
      await workspace.write('src/lib.ts', 'export const obj = { ping() { return 1 } }\n')
      await workspace.write(
        'src/consumer.ts',
        'import { obj } from "./lib"\nexport function run() { return obj.ping() }\n',
      )

      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        {
          changedPaths: ['src/lib.ts'],
          maxDepth: 2,
          limit: 10,
        },
        {} as never,
      )) as { affected: AffectedEntry[] }

      expect(result.affected).toEqual([{ file: 'src/consumer.ts', depth: 1, invoked: true }])
    } finally {
      await workspace.cleanup()
    }
  })
})
