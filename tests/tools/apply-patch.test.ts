/**
 * `repo.apply_patch` 工具层测试。
 *
 * 覆盖：dryRun 生成预览不写盘、真实应用经过 read-before-edit / mtime / JSON 校验、
 * 多文件原子性（后一个文件冲突时前一个不落盘）、路径穿越拒绝与 policyPaths 提取。
 */

import { promises as fs } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { EditEngine } from '../../src/patch/edit'
import { createApplyPatchTool, toWorkspaceRelative } from '../../src/tools/builtin/patch'
import { ToolExecutor } from '../../src/tools/executor'
import { ToolRegistry } from '../../src/tools/registry'
import type { FileChangeDetail, ToolExecutionContext } from '../../src/shared/contracts'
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

async function expectFailure(
  promise: Promise<unknown> | void | undefined,
  code: string,
  message: RegExp,
): Promise<void> {
  const error = await Promise.resolve(promise).then(
    () => undefined,
    (err: unknown) => err as { code?: string; message?: string },
  )
  expect(error).toBeDefined()
  expect(error?.code).toBe(code)
  expect(error?.message).toMatch(message)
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
        files: { relativePath: string; additions: number; deletions: number }[]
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
        files: { path: string; relativePath: string; additions: number; deletions: number }[]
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
        files: { created: boolean; additions: number }[]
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

describe('repo.apply_patch · 边界与预检分支', () => {
  it('toWorkspaceRelative 统一分隔符并拒绝指不到具体文件的路径', () => {
    expect(toWorkspaceRelative('src\\a\\b.ts')).toBe('src/a/b.ts')
    expect(() => toWorkspaceRelative('.')).toThrow(/stay inside the workspace/u)
    expect(() => toWorkspaceRelative('src/../../outside.ts')).toThrow(/workspace-relative/u)
  })

  it('同一文件出现多个 patch 段时拒绝（必须合并成一段）', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'one\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)
      const patch = [
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-one',
        '+two',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-two',
        '+three',
        '',
      ].join('\n')
      const input = parseInput(tool, { patch })
      await expect(tool.validate?.(input, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    } finally {
      await ws.cleanup()
    }
  })

  it('读取后文件 mtime 漂移时 validate 拒绝应用', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'one\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)
      const stat = await fs.stat(file)
      const future = new Date(stat.mtimeMs + 5_000)
      await fs.utimes(file, future, future)
      const input = parseInput(tool, {
        patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-one\n+two\n',
      })
      await expect(tool.validate?.(input, ctx)).rejects.toMatchObject({ code: 'MTIME_CHANGED' })
    } finally {
      await ws.cleanup()
    }
  })

  it('dryRun 预览不要求目标文件存在或已读（validate 直接放行）', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const { tool, ctx } = setup(ws)
      const input = parseInput(tool, {
        patch: '--- a/src/missing.ts\n+++ b/src/missing.ts\n@@ -1 +1 @@\n-a\n+b\n',
        dryRun: true,
      })
      await expect(tool.validate?.(input, ctx)).resolves.toBeUndefined()
    } finally {
      await ws.cleanup()
    }
  })

  it('新建文件补丁命中已存在文件：validate 与 execute 都拒绝覆盖', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      await ws.write('src/exists.ts', 'alpha\n')
      const { tool, ctx } = setup(ws)
      const input = parseInput(tool, {
        patch: '--- /dev/null\n+++ b/src/exists.ts\n@@ -0,0 +1 @@\n+beta\n',
      })
      await expect(tool.validate?.(input, ctx)).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
      await expectFailure(tool.execute(input, ctx), 'PATCH_CONFLICT', /already exists/u)
      expect(await ws.read('src/exists.ts')).toBe('alpha\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('常规补丁指向不存在的文件：validate 与 execute 都提示用 /dev/null 新建', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const { tool, ctx } = setup(ws)
      const input = parseInput(tool, {
        patch: '--- a/src/missing.ts\n+++ b/src/missing.ts\n@@ -1 +1 @@\n-a\n+b\n',
      })
      await expectFailure(tool.validate?.(input, ctx), 'PATCH_CONFLICT', /\/dev\/null/u)
      await expect(tool.execute(input, ctx)).rejects.toMatchObject({ code: 'PATCH_CONFLICT' })
    } finally {
      await ws.cleanup()
    }
  })

  it('patch 与 edits 目标落在需要审批的位置时都抛 TOOL_PERMISSION_DENIED', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('.github/workflows/ci.yml', 'name: ci\n')
      const { tool, ctx } = setup(ws)
      const patchInput = parseInput(tool, {
        patch:
          '--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -1 +1 @@\n-name: ci\n+name: hacked\n',
      })
      await expect(tool.validate?.(patchInput, ctx)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      })
      await expect(tool.execute(patchInput, ctx)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      })

      const editsInput = parseInput(tool, {
        edits: [{ path: file, oldString: 'name: ci', newString: 'name: hacked' }],
      })
      await expect(tool.validate?.(editsInput, ctx)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      })
      await expect(tool.execute(editsInput, ctx)).rejects.toMatchObject({
        code: 'TOOL_PERMISSION_DENIED',
      })
      expect(await ws.read('.github/workflows/ci.yml')).toBe('name: ci\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('edits 模式下绕过 validate 直接执行：重复条目与缺失文件仍被拒绝', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'a = 1\nb = 2\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)

      const duplicate = parseInput(tool, {
        edits: [
          { path: file, oldString: 'a = 1', newString: 'a = 10' },
          { path: file, oldString: 'b = 2', newString: 'b = 20' },
        ],
      })
      await expect(tool.execute(duplicate, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      const missing = parseInput(tool, {
        edits: [{ path: ws.abs('src/missing.ts'), oldString: 'a', newString: 'b' }],
      })
      await expect(tool.validate?.(missing, ctx)).rejects.toMatchObject({
        code: 'READ_BEFORE_EDIT',
      })
      await expectFailure(tool.execute(missing, ctx), 'READ_BEFORE_EDIT', /File not found/u)
    } finally {
      await ws.cleanup()
    }
  })

  it('edits 模式把 JSON 改坏时在 plan 阶段拒绝，不留下半应用的改动', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('config.json', '{\n  "a": 1\n}\n')
      const { tool, ctx, engine } = setup(ws)
      await recordRead(engine, file)
      const input = parseInput(tool, {
        edits: [{ path: file, oldString: '"a": 1', newString: '"a": 1,' }],
      })
      await expectFailure(tool.execute(input, ctx), 'PATCH_CONFLICT', /Nothing was written/u)
      expect(await ws.read('config.json')).toBe('{\n  "a": 1\n}\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('写盘时通过 trackChange 上报前后内容：新建文件 before 为空串', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const file = await ws.write('src/a.ts', 'one\n')
      const { tool, engine } = setup(ws)
      await recordRead(engine, file)
      const changes: FileChangeDetail[] = []
      const ctx: ToolExecutionContext = {
        ...makeToolContext({ workspace: ws, readTracker: engine }),
        trackChange: (change) => changes.push(change),
      }

      const created = parseInput(tool, {
        patch: '--- /dev/null\n+++ b/src/created.ts\n@@ -0,0 +1 @@\n+export const x = 1\n',
      })
      await tool.execute(created, ctx)
      expect(changes[0]).toEqual({
        path: ws.abs('src/created.ts'),
        before: '',
        after: 'export const x = 1\n',
      })

      const patched = parseInput(tool, {
        patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-one\n+two\n',
      })
      await tool.execute(patched, ctx)
      expect(changes[1]).toEqual({ path: file, before: 'one\n', after: 'two\n' })
    } finally {
      await ws.cleanup()
    }
  })

  it('policyPaths 在缺少目标或补丁非法时返回空列表，而不是抛错', async () => {
    const ws = await createTempWorkspace('mod-patch-')
    try {
      const { tool } = setup(ws)
      expect(tool.policyPaths?.(parseInput(tool, {}))).toEqual([])
      const illegal = parseInput(tool, {
        patch: '--- a/../outside.ts\n+++ b/../outside.ts\n@@ -1 +1 @@\n-a\n+b\n',
      })
      expect(tool.policyPaths?.(illegal)).toEqual([])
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
