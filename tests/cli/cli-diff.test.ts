/**
 * diff 渲染单测。
 *
 * 只断言"终端上看到什么"：行序、颜色是否加上、超长时是否折叠并标注。
 * 不在这里验证 diff 算法本身 —— 那是 `tests/patch/patch.test.ts` 的职责。
 */

import { describe, expect, it } from 'vitest'
import { createPalette } from '../../src/cli/ui/shared/color'
import { formatDiffStat, renderDiffBlock } from '../../src/cli/ui/shared/diff'
import { displayWidth } from '../../src/cli/ui/shared/text'

const plain = createPalette(false)
const colored = createPalette(true)

const SAMPLE = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n context\n-old\n+new\n'

describe('cli/diff', () => {
  it('无色模式下输出纯文本，行序与 unified diff 一致', () => {
    const lines = renderDiffBlock(SAMPLE, { columns: 40, palette: plain })
    expect(lines).toEqual([
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' context',
      '-old',
      '+new',
    ])
  })

  it('有色模式下增删行分别着绿 / 红', () => {
    const lines = renderDiffBlock(SAMPLE, { columns: 40, palette: colored })
    expect(lines.find((line) => line.includes('+new'))).toContain('\x1b[32m')
    expect(lines.find((line) => line.includes('-old'))).toContain('\x1b[31m')
  })

  it('超过 maxLines 时折叠并标注省略', () => {
    const many = `${[
      '--- a/x',
      '+++ b/x',
      '@@ -1 +1 @@',
      ...Array.from({ length: 30 }, (_, index) => `+line${index}`),
    ].join('\n')}\n`
    const lines = renderDiffBlock(many, { columns: 40, palette: plain, maxLines: 5 })
    expect(lines).toHaveLength(6)
    expect(lines[5]).toContain('未展开')
  })

  it('按显示宽度裁剪：中文行不会超出终端宽度', () => {
    const lines = renderDiffBlock(`--- a/x\n+++ b/x\n@@ -1 +1 @@\n+${'改'.repeat(30)}\n`, {
      columns: 20,
      palette: plain,
    })
    const added = lines[lines.length - 1] ?? ''
    expect(added.endsWith('…')).toBe(true)
    expect(displayWidth(added)).toBeLessThanOrEqual(18)
  })

  it('formatDiffStat 固定 +N/-M 形状', () => {
    expect(formatDiffStat(3, 1)).toBe('+3/-1')
  })
})
