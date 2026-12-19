/**
 * `repo.apply_patch` 工具层测试。
 *
 * 覆盖：dryRun 生成预览不写盘、真实应用经过 read-before-edit / mtime / JSON 校验、
 * 多文件原子性（后一个文件冲突时前一个不落盘）、路径穿越拒绝与 policyPaths 提取。
 */

import { promises as fs } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { EditEngine } from '../../src/patch/edit'
import { createApplyPatchTool } from '../../src/tools/builtin/patch'
import { ToolExecutor } from '../../src/tools/executor'
import { ToolRegistry } from '../../src/tools/registry'
import type { ToolExecutionContext } from '../../src/shared/contracts'
import {
  createTempWorkspace,
  makePathGuard,
  makePolicyEngine,
  makeToolContext,
  type TempWorkspace,
} from '../helpers'

async function recordRead(engine: EditEngine, file: string): Promise<string> {
  const content = await fs.readFile(file, 'utf8')
  const stat = await fs.stat(file)
  engine.recordRead(file, stat.mtimeMs, content)
  return content
}

function setup(ws: TempWorkspace): {
  tool: ReturnType<typeof createApplyPatchTool>
  ctx: ToolExecutionContext
  engine: EditEngine
} {
  const engine = new EditEngine()
  return {
    tool: createApplyPatchTool({ pathGuard: makePathGuard(ws) }),
    ctx: makeToolContext({ workspace: ws, readTracker: engine }),
    engine,
  }
}

function parseInput(tool: ReturnType<typeof createApplyPatchTool>, raw: unknown) {
  return tool.inputSchema.parse(raw)
}

describe('repo.apply_patch · edits 模式', () => {
  it('dryRun 返回生成的 unified diff 且不写盘，真实执行才落盘', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'const value = 1\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)

      const dryInput = parseInput(tool, {
        edits: [{ path: file, oldString: 'const value = 1', newString: 'const value = 2' }],
        dryRun: true,
      })
      await tool.validate?.(dryInput, ctx)
      const preview = (await tool.execute(dryInput, ctx)) as {
        applied: boolean
        dryRun: boolean
        diff: string
        files: Array<{ relativePath: string; additions: number; deletions: number }>
      }
      expect(preview.applied).toBe(false)
      expect(preview.dryRun).toBe(true)
      expect(preview.diff).toContain('--- a/src/a.ts')
      expect(preview.diff).toContain('-const value = 1')
      expect(preview.diff).toContain('+const value = 2')
      expect(preview.files[0]).toMatchObject({
        relativePath: 'src/a.ts',
        additions: 1,
        deletions: 1,
      })
      expect(await ws.read('src/a.ts')).toBe('const value = 1\n')

      const applyInput = parseInput(tool, {
        edits: [{ path: file, oldString: 'const value = 1', newString: 'const value = 2' }],
      })
      await tool.validate?.(applyInput, ctx)
      const applied = (await tool.execute(applyInput, ctx)) as {
        applied: boolean
        diff?: string
        additions: number
        deletions: number
      }
      expect(applied.applied).toBe(true)
      expect(applied.diff).toBeUndefined()
      expect(applied.additions).toBe(1)
      expect(applied.deletions).toBe(1)
      expect(await ws.read('src/a.ts')).toBe('const value = 2\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('未读过的文件在 validate 阶段就因 read-before-edit 被拒', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'const value = 1\n')
      const { tool, ctx } = setup(ws)
      const input = parseInput(tool, {
        edits: [{ path: file, oldString: 'const value = 1', newString: 'const value = 2' }],
      })
      await expect(tool.validate?.(input, ctx)).rejects.toMatchObject({ code: 'READ_BEFORE_EDIT' })
      expect(await ws.read('src/a.ts')).toBe('const value = 1\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('同一次调用里对同一路径写多条 edits 会被拒绝', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'a = 1\nb = 2\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)
      const input = parseInput(tool, {
        edits: [
          { path: file, oldString: 'a = 1', newString: 'a = 10' },
          { path: file, oldString: 'b = 2', newString: 'b = 20' },
        ],
      })
      await expect(tool.validate?.(input, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    } finally {
      await ws.cleanup()
    }
  })
})

describe('repo.apply_patch · patch 模式', () => {
  it('按 hunk 应用并写盘，重放同一 patch 时因上下文已变而冲突', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'one\ntwo\nthree\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)
      const patch = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n'

      const first = parseInput(tool, { patch })
      await tool.validate?.(first, ctx)
      const result = (await tool.execute(first, ctx)) as {
        applied: boolean
        files: Array<{ path: string; relativePath: string; additions: number; deletions: number }>
      }
      expect(result.applied).toBe(true)
      expect(result.files[0]).toMatchObject({
        relativePath: 'src/a.ts',
        additions: 1,
        deletions: 1,
      })
      expect(await ws.read('src/a.ts')).toBe('one\nTWO\nthree\n')

      // 再应用一次：记录在 recordWrite 后已刷新，但 hunk 上下文已不匹配
      const replay = parseInput(tool, { patch })
      await tool.validate?.(replay, ctx)
      await expect(tool.execute(replay, ctx)).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
      expect(await ws.read('src/a.ts')).toBe('one\nTWO\nthree\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('非 dryRun 时必须先 read_file；dryRun 预览不要求已读且不写盘', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      await ws.write('src/a.ts', 'one\ntwo\nthree\n')
      const { tool, ctx } = setup(ws)
      const patch = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n'

      const preview = parseInput(tool, { patch, dryRun: true })
      await tool.validate?.(preview, ctx)
      const previewOut = (await tool.execute(preview, ctx)) as { applied: boolean; diff: string }
      expect(previewOut.applied).toBe(false)
      expect(previewOut.diff).toContain('+TWO')
      expect(await ws.read('src/a.ts')).toBe('one\ntwo\nthree\n')

      const apply = parseInput(tool, { patch })
      await expect(tool.validate?.(apply, ctx)).rejects.toMatchObject({ code: 'READ_BEFORE_EDIT' })
      expect(await ws.read('src/a.ts')).toBe('one\ntwo\nthree\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('多文件 patch 是原子的：后一个文件冲突时前一个文件不落盘', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const a = await ws.write('src/a.ts', 'alpha\n')
      const b = await ws.write('src/b.ts', 'beta\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, a)
      await recordRead(engine, b)
      const patch = [
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-alpha',
        '+ALPHA',
        '--- a/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -1 +1 @@',
        '-stale',
        '+BETA',
        '',
      ].join('\n')
      const input = parseInput(tool, { patch })
      await tool.validate?.(input, ctx)
      await expect(tool.execute(input, ctx)).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
      expect(await ws.read('src/a.ts')).toBe('alpha\n')
      expect(await ws.read('src/b.ts')).toBe('beta\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('--- /dev/null 新建文件，无需先读，自动创建父目录', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const { tool, ctx } = setup(ws)
      const patch =
        '--- /dev/null\n+++ b/src/deep/new.ts\n@@ -0,0 +1,2 @@\n+export const a = 1\n+export const b = 2\n'
      const input = parseInput(tool, { patch })
      await tool.validate?.(input, ctx)
      const result = (await tool.execute(input, ctx)) as {
        applied: boolean
        files: Array<{ created: boolean; additions: number }>
      }
      expect(result.applied).toBe(true)
      expect(result.files[0]).toMatchObject({ created: true, additions: 2 })
      expect(await ws.read('src/deep/new.ts')).toBe('export const a = 1\nexport const b = 2\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('把 JSON 改坏时拒绝写入并保持原文件', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('config.json', '{\n  "a": 1\n}\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)
      const patch =
        '--- a/config.json\n+++ b/config.json\n@@ -1,3 +1,3 @@\n {\n-  "a": 1\n+  "a": 1,\n }\n'
      const input = parseInput(tool, { patch })
      await tool.validate?.(input, ctx)
      await expect(tool.execute(input, ctx)).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
      expect(await ws.read('config.json')).toBe('{\n  "a": 1\n}\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('拒绝绝对路径与 .. 穿越，重命名补丁在解析期拒绝', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const { tool, ctx } = setup(ws)
      const traversal = parseInput(tool, {
        patch: '--- a/../outside.ts\n+++ b/../outside.ts\n@@ -1 +1 @@\n-a\n+b\n',
      })
      await expect(tool.validate?.(traversal, ctx)).rejects.toMatchObject({
        code: 'PATH_POLICY_VIOLATION',
      })
      const absolute = parseInput(tool, {
        patch: '--- a//etc/passwd\n+++ b//etc/passwd\n@@ -1 +1 @@\n-a\n+b\n',
      })
      await expect(tool.validate?.(absolute, ctx)).rejects.toMatchObject({
        code: 'PATH_POLICY_VIOLATION',
      })
      const rename = parseInput(tool, {
        patch: '--- a/src/a.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-a\n+b\n',
      })
      await expect(tool.validate?.(rename, ctx)).rejects.toMatchObject({
        code: 'PATCH_PARSE_ERROR',
      })
    } finally {
      await ws.cleanup()
    }
  })

  it('policyPaths 提取 patch / edits 涉及的文件绝对路径', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'alpha\n')
      const { tool } = setup(ws)
      const patchInput = parseInput(tool, {
        patch:
          '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-alpha\n+ALPHA\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n',
      })
      expect(tool.policyPaths?.(patchInput)).toEqual([file, ws.abs('src/new.ts')])

      const editInput = parseInput(tool, {
        edits: [{ path: file, oldString: 'alpha', newString: 'ALPHA' }],
      })
      expect(tool.policyPaths?.(editInput)).toEqual([file])
    } finally {
      await ws.cleanup()
    }
  })

  it('patch 与 edits 必须二选一', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'alpha\n')
      const { tool, ctx } = setup(ws)
      const neither = parseInput(tool, {})
      await expect(tool.validate?.(neither, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      const both = parseInput(tool, {
        patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-alpha\n+ALPHA\n',
        edits: [{ path: file, oldString: 'alpha', newString: 'ALPHA' }],
      })
      await expect(tool.validate?.(both, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    } finally {
      await ws.cleanup()
    }
  })
})

describe('repo.apply_patch · 经 ToolExecutor 的完整生命周期', () => {
  it('acceptEdits 档位下 schema 校验、策略判定、执行与写盘贯通', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'one\ntwo\nthree\n')
      const engine = new EditEngine()
      await recordRead(engine, file)
      const registry = new ToolRegistry()
      registry.register(createApplyPatchTool({ pathGuard: makePathGuard(ws) }))
      const executor = new ToolExecutor({ registry, policyVersion: 'test-policy' })
      const ctx = makeToolContext({ workspace: ws, readTracker: engine })
      const outcome = await executor.execute({
        toolName: 'repo.apply_patch',
        args: {
          patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n',
        },
        ctx,
        decide: async (args) =>
          makePolicyEngine(ws).evaluate({
            toolName: 'repo.apply_patch',
            risk: 'workspace_write',
            args,
            paths: [file],
            permissionMode: 'acceptEdits',
            taskMode: 'edit',
          }),
        taskMode: 'edit',
        permissionMode: 'acceptEdits',
      })
      expect(outcome.kind).toBe('result')
      if (outcome.kind !== 'result') return
      expect(outcome.result.status).toBe('succeeded')
      expect(await ws.read('src/a.ts')).toBe('one\nTWO\nthree\n')

      // 非法 patch 作为数据回灌，不抛异常
      const failed = await executor.execute({
        toolName: 'repo.apply_patch',
        args: { patch: 'not a diff' },
        ctx,
        taskMode: 'edit',
        permissionMode: 'acceptEdits',
      })
      expect(failed.kind).toBe('result')
      if (failed.kind !== 'result') return
      expect(failed.result.status).toBe('failed')
      expect(failed.result.error?.code).toBe('PATCH_PARSE_ERROR')
    } finally {
      await ws.cleanup()
    }
  })
})
