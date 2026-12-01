import { describe, expect, it } from "vitest"

import { createRepoImpactTool } from "../src/tools/builtin/impact.js"
import { createTempWorkspace } from "./helpers.js"

describe("repo.impact", () => {
  it("returns direct and transitive importers in nearest-first order", async () => {
    const workspace = await createTempWorkspace("mod-impact-")
    try {
      await workspace.write("src/core.ts", "export const core = 1\n")
      await workspace.write(
        "src/feature.ts",
        'import { core } from "./core"\nexport const feature = core\n',
      )
      await workspace.write(
        "src/page.ts",
        'import { feature } from "./feature"\nexport const page = feature\n',
      )
      await workspace.write("src/unrelated.ts", "export const unrelated = true\n")
      await workspace.write(
        "tests/core.test.ts",
        'import { core } from "../src/core"\nexpect(core).toBe(1)\n',
      )

      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        {
          changedPaths: ["src/core.ts"],
          maxDepth: 3,
          limit: 10,
        },
        {} as never,
      )) as {
        changedPaths: string[]
        missingPaths: string[]
        affected: Array<{ file: string; depth: number }>
        affectedTests: Array<{ file: string; depth: number }>
        affectedTestsTruncated: boolean
        truncated: boolean
      }

      expect(result.changedPaths).toEqual(["src/core.ts"])
      expect(result.missingPaths).toEqual([])
      expect(result.affected).toEqual([
        { file: "src/feature.ts", depth: 1 },
        { file: "tests/core.test.ts", depth: 1 },
        { file: "src/page.ts", depth: 2 },
      ])
      expect(result.truncated).toBe(false)
      expect(result.affectedTests).toEqual([{ file: "tests/core.test.ts", depth: 1 }])
      expect(result.affectedTestsTruncated).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })

  it("reports unindexed changed paths and rejects workspace traversal", async () => {
    const workspace = await createTempWorkspace("mod-impact-")
    try {
      await workspace.write("src/core.ts", "export const core = 1\n")
      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })

      const missing = (await tool.execute(
        {
          changedPaths: ["src/deleted.ts"],
          maxDepth: 2,
          limit: 10,
        },
        {} as never,
      )) as { missingPaths: string[]; affected: unknown[] }
      expect(missing.missingPaths).toEqual(["src/deleted.ts"])
      expect(missing.affected).toEqual([])

      await expect(
        tool.execute(
          {
            changedPaths: ["../outside.ts"],
            maxDepth: 2,
            limit: 10,
          },
          {} as never,
        ),
      ).rejects.toThrow(/inside the workspace/)
    } finally {
      await workspace.cleanup()
    }
  })

  it("deduplicates overlapping changed paths and caps returned impact", async () => {
    const workspace = await createTempWorkspace("mod-impact-")
    try {
      await workspace.write("src/core.ts", "export const core = 1\n")
      await workspace.write("src/a.ts", 'import { core } from "./core"\nexport const a = core\n')
      await workspace.write("src/b.ts", 'import { core } from "./core"\nexport const b = core\n')
      const tool = createRepoImpactTool({
        workspaceRoot: workspace.root,
        excludeDirs: [],
      })
      const result = (await tool.execute(
        {
          changedPaths: ["src/core.ts", "src/core.ts"],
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

      expect(result.changedPaths).toEqual(["src/core.ts"])
      expect(result.affected).toHaveLength(1)
      expect(result.truncated).toBe(true)
      expect(result.affectedTestsTruncated).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })
})
