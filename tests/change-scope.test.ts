import { describe, expect, it } from "vitest"

import { evaluateChangeScope, parseNumstatChangedLines } from "../src/runtime/change-scope.js"

describe("runtime/change-scope", () => {
  it("从 git diff --numstat 统计增删行，二进制行忽略", () => {
    expect(parseNumstatChangedLines("3\t1\tsrc/a.ts\n10\t0\tsrc/b.ts\n-\t-\timage.png\n")).toBe(14)
    expect(parseNumstatChangedLines("")).toBe(0)
  })

  it("超过文件数或改动行数时返回诊断", () => {
    expect(evaluateChangeScope({ fileCount: 3, limits: { maxChangedFiles: 2 } })).toContain(
      "maxChangedFiles=2",
    )
    expect(evaluateChangeScope({ fileCount: 1, limits: { maxChangedLines: 10 } }, 11)).toContain(
      "maxChangedLines=10",
    )
    expect(
      evaluateChangeScope({ fileCount: 1, limits: { maxChangedFiles: 2, maxChangedLines: 10 } }, 5),
    ).toBeUndefined()
  })
})
