/**
 * Unified diff 解析 / 应用 / 生成（patch/apply.ts）。
 *
 * 重点覆盖三类容易写错的边界：
 * - 标准 patch 的行号语义（旧侧 0 基 vs 1 基、oldLines=0 的纯插入、无末尾换行标记）；
 * - 冲突时绝不部分应用；
 * - `createFilePatch` 的产物必须能被 `parseUnifiedDiff` + `applyFilePatch` 无损还原。
 */

import { describe, expect, it } from 'vitest'

import {
  applyFilePatch,
  createFilePatch,
  parseUnifiedDiff,
  splitLines,
} from '../../src/patch/apply'
import { AppError } from '../../src/shared/errors'

const SAMPLE_PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
 const c = 3
 const d = 4
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const created = true
+export const two = 2
`

describe('patch/apply: 解析', () => {
  it('解析多文件 patch，去掉 a/ b/ 前缀并保留 hunk 行', () => {
    const files = parseUnifiedDiff(SAMPLE_PATCH)
    expect(files).toHaveLength(2)
    expect(files[0]).toMatchObject({ oldPath: 'src/a.ts', newPath: 'src/a.ts' })
    expect(files[0]?.hunks).toHaveLength(1)
    expect(files[0]?.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4 })
    expect(files[0]?.hunks[0]?.lines.map((line) => line.type)).toEqual([
      'context',
      'remove',
      'add',
      'context',
      'context',
    ])
    expect(files[1]).toMatchObject({ oldPath: null, newPath: 'src/new.ts' })
    expect(files[1]?.hunks[0]?.lines.every((line) => line.type === 'add')).toBe(true)
  })

  it('hunk 头省略行数时按 1 行处理', () => {
    const files = parseUnifiedDiff('--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n+new\n')
    expect(files[0]?.hunks[0]).toMatchObject({ oldLines: 1, newLines: 1 })
  })

  it('拒绝删除文件的 patch（+++ /dev/null）', () => {
    const patch = '--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n'
    expect(() => parseUnifiedDiff(patch)).toThrowError(
      expect.objectContaining({ code: 'PATCH_PARSE_ERROR' }),
    )
  })

  it('拒绝重命名 / 二进制 / 缺 hunk / 行数不符等形态', () => {
    expect(() => parseUnifiedDiff('rename from a.ts\nrename to b.ts\n')).toThrow(/Unsupported/)
    expect(() => parseUnifiedDiff('Binary files a/x and b/x differ\n')).toThrow(/Unsupported/)
    expect(() => parseUnifiedDiff('--- a/x.ts\n+++ b/x.ts\n')).toThrow(/no hunks/)
    expect(() =>
      parseUnifiedDiff('--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n only-one\n'),
    ).toThrowError(expect.objectContaining({ code: 'PATCH_PARSE_ERROR' }))
    expect(() => parseUnifiedDiff('not a patch')).toThrow(
      expect.objectContaining({ code: 'PATCH_PARSE_ERROR' }),
    )
    expect(() => parseUnifiedDiff('--- a/x.ts\nno plus header\n')).toThrow(/expected "\+\+\+ "/)
  })

  it('识别两侧的无末尾换行标记', () => {
    const files = parseUnifiedDiff(
      '--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n',
    )
    expect(files[0]?.oldHasNewline).toBe(false)
    expect(files[0]?.newHasNewline).toBe(false)
  })
})

describe('patch/apply: 应用', () => {
  it('按上下文应用修改，并支持 hunk 行号偏移搜索', () => {
    const files = parseUnifiedDiff(
      '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n',
    )
    const patch = files[0]
    expect(patch).toBeDefined()
    if (!patch) return

    // 文件头部多了两行：hunk 声明从第 1 行开始，实际位置在第 3 行
    const original = 'extra1\nextra2\none\ntwo\nthree\n'
    const outcome = applyFilePatch(original, patch)
    expect(outcome.content).toBe('extra1\nextra2\none\nTWO\nthree\n')
    expect(outcome.additions).toBe(1)
    expect(outcome.deletions).toBe(1)
    expect(outcome.maxOffsetUsed).toBe(2)
  })

  it('上下文对不上时抛 PATCH_CONFLICT，且不产出半应用内容', () => {
    const files = parseUnifiedDiff(
      '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n',
    )
    const patch = files[0]
    if (!patch) throw new Error('patch missing')
    expect(() => applyFilePatch('one\nchanged\nthree\n', patch)).toThrowError(
      expect.objectContaining({ code: 'PATCH_CONFLICT' }),
    )
  })

  it('oldLines=0 的纯插入 hunk 按 oldStart 处的插入点插入', () => {
    const files = parseUnifiedDiff('--- a/list.txt\n+++ b/list.txt\n@@ -2,0 +3,1 @@\n+inserted\n')
    const patch = files[0]
    if (!patch) throw new Error('patch missing')
    expect(applyFilePatch('a\nb\nc\n', patch).content).toBe('a\nb\ninserted\nc\n')
  })

  it('新建文件 patch 只接受纯新增行，遇到已有内容则冲突', () => {
    const files = parseUnifiedDiff(
      '--- /dev/null\n+++ b/src/created.ts\n@@ -0,0 +1,1 @@\n+export {}\n',
    )
    const patch = files[0]
    if (!patch) throw new Error('patch missing')
    expect(applyFilePatch(null, patch).content).toBe('export {}\n')
    expect(() => applyFilePatch('existing\n', patch)).toThrowError(
      expect.objectContaining({ code: 'PATCH_CONFLICT' }),
    )
  })

  it('末尾换行按标准 unified diff 语义处理（标记优先，未动到文件末尾时保持原状）', () => {
    // 动了最后一行但没有任何标记：标准语义下新侧以换行结尾
    const eofEdit = parseUnifiedDiff('--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n')[0]
    if (!eofEdit) throw new Error('patch missing')
    expect(applyFilePatch('a\nb', eofEdit).content).toBe('a\nc\n')

    // 旧侧有标记、新侧无标记：旧文件无末尾换行，新文件有
    const marked = parseUnifiedDiff(
      '--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n',
    )[0]
    if (!marked) throw new Error('patch missing')
    expect(applyFilePatch('a\nb', marked).content).toBe('a\nc\n')

    // 两侧都无末尾换行：两侧都有标记
    const bothMarked = parseUnifiedDiff(
      '--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n',
    )[0]
    if (!bothMarked) throw new Error('patch missing')
    expect(applyFilePatch('a\nb', bothMarked).content).toBe('a\nc')

    // 只改第一行、没碰文件末尾：原本没有末尾换行就保持不变
    const headEdit = parseUnifiedDiff('--- a/f.txt\n+++ b/f.txt\n@@ -1,1 +1,1 @@\n-a\n+A\n')[0]
    if (!headEdit) throw new Error('patch missing')
    expect(applyFilePatch('a\nb', headEdit).content).toBe('A\nb')
  })

  it('多 hunk 顺序错位 / 重叠时冲突', () => {
    const files = parseUnifiedDiff(
      '--- a/f.txt\n+++ b/f.txt\n@@ -3,1 +3,1 @@\n-c\n+C\n@@ -1,1 +1,1 @@\n-a\n+A\n',
    )
    const patch = files[0]
    if (!patch) throw new Error('patch missing')
    expect(() => applyFilePatch('a\nb\nc\n', patch)).toThrowError(
      expect.objectContaining({ code: 'PATCH_CONFLICT' }),
    )
  })
})

describe('patch/apply: 生成与往返', () => {
  it('splitLines 去掉末尾换行哨兵', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('a\n\n')).toEqual(['a', ''])
    expect(splitLines('')).toEqual([])
  })

  it('生成修改 patch 可被解析并还原出相同内容', () => {
    const before = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n'
    const after = 'l1\nL2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nL10\n'
    const patchText = createFilePatch('src/file.ts', before, after)
    // 两处改动相隔足够远 → 两个 hunk
    expect(patchText.match(/^@@ /gmu)).toHaveLength(2)
    expect(patchText).toContain('--- a/src/file.ts')
    expect(patchText).toContain('+++ b/src/file.ts')

    const files = parseUnifiedDiff(patchText)
    expect(files).toHaveLength(1)
    const patch = files[0]
    if (!patch) throw new Error('patch missing')
    const outcome = applyFilePatch(before, patch)
    expect(outcome.content).toBe(after)
    expect(outcome.additions).toBe(2)
    expect(outcome.deletions).toBe(2)
  })

  it('新建文件与无末尾换行文件都能往返', () => {
    const created = createFilePatch('src/new.ts', null, 'export const x = 1\n')
    expect(created).toContain('--- /dev/null')
    const createdPatch = parseUnifiedDiff(created)[0]
    if (!createdPatch) throw new Error('patch missing')
    expect(applyFilePatch(null, createdPatch).content).toBe('export const x = 1\n')

    const noNewline = createFilePatch('f.txt', 'a\nb', 'a\nc')
    expect(noNewline).toContain('\\ No newline at end of file')
    const noNewlinePatch = parseUnifiedDiff(noNewline)[0]
    if (!noNewlinePatch) throw new Error('patch missing')
    expect(applyFilePatch('a\nb', noNewlinePatch).content).toBe('a\nc')
  })

  it('内容没有变化时返回空串', () => {
    expect(createFilePatch('a.ts', 'same\n', 'same\n')).toBe('')
  })

  it('解析错误统一使用 PATCH_PARSE_ERROR 错误码', () => {
    try {
      parseUnifiedDiff('garbage')
      throw new Error('expected parse failure')
    } catch (err) {
      expect(err).toBeInstanceOf(AppError)
      expect((err as AppError).code).toBe('PATCH_PARSE_ERROR')
    }
  })
})
