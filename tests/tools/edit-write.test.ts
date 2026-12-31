/**
 * `repo.edit_file` / `repo.write_file` 的预检与失败分支。
 *
 * `tools.test.ts` 已经守住主路径（正常改写、未读拒绝、覆盖确认），这里补的是
 * 审批前预检与执行期护栏里"出错时才走到"的分支：
 * - 目标不存在 / 落在「像代码的位置」需要审批；
 * - 读取后磁盘又变了（mtime 漂移）；
 * - 写入内容超限、覆盖未声明、结构化文件校验失败；
 * - 成功写盘时把前后内容交给 `trackChange`。
 */

import { promises as fs } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { EditEngine } from '../../src/patch/edit'
import { createEditFileTool, createWriteFileTool } from '../../src/tools/builtin/edit'
import type { FileChangeDetail, ToolExecutionContext } from '../../src/shared/contracts'
import { createTempWorkspace, makePathGuard, makeToolContext, type TempWorkspace } from '../helpers'

async function recordRead(engine: EditEngine, file: string, content: string): Promise<void> {
  const stat = await fs.stat(file)
  engine.recordRead(file, stat.mtimeMs, content)
}

async function bumpMtime(file: string): Promise<void> {
  const stat = await fs.stat(file)
  const future = new Date(stat.mtimeMs + 5_000)
  await fs.utimes(file, future, future)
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
  editTool: ReturnType<typeof createEditFileTool>
  writeTool: ReturnType<typeof createWriteFileTool>
  engine: EditEngine
  ctx: ToolExecutionContext
} {
  const engine = new EditEngine()
  const ctx = makeToolContext({ workspace: ws, readTracker: engine })
  return {
    editTool: createEditFileTool({ pathGuard: makePathGuard(ws) }),
    writeTool: createWriteFileTool({ pathGuard: makePathGuard(ws) }),
    engine,
    ctx,
  }
}

describe('repo.edit_file · 预检与执行护栏', () => {
  it('validate：目标不存在时在审批前就以 READ_BEFORE_EDIT 拒绝，并提示改用 write_file', async () => {
    const ws = await createTempWorkspace('mod-edit-edges-')
    try {
      const { editTool, ctx } = setup(ws)
      const input = editTool.inputSchema.parse({
        path: ws.abs('missing.ts'),
        oldString: 'a',
        newString: 'b',
      })
      await expectFailure(editTool.validate?.(input, ctx), 'READ_BEFORE_EDIT', /write_file/u)
    } finally {
      await ws.cleanup()
    }
  })

  it('validate：读取后文件被外部改动（mtime 漂移）时拒绝编辑', async () => {
    const ws = await createTempWorkspace('mod-edit-edges-')
    try {
      const { editTool, engine, ctx } = setup(ws)
      const file = await ws.write('src/a.ts', 'const value = 1\n')
      await recordRead(engine, file, 'const value = 1\n')
      await bumpMtime(file)
      const input = editTool.inputSchema.parse({
        path: file,
        oldString: 'const value = 1',
        newString: 'const value = 2',
      })
      await expect(editTool.validate?.(input, ctx)).rejects.toMatchObject({
        code: 'MTIME_CHANGED',
      })
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：落在需要审批的位置时抛 TOOL_PERMISSION_DENIED，不写盘', async () => {
    const ws = await createTempWorkspace('mod-edit-edges-')
    try {
      const { editTool, ctx } = setup(ws)
      const file = await ws.write('.github/workflows/ci.yml', 'name: ci\n')
      const input = editTool.inputSchema.parse({
        path: file,
        oldString: 'name: ci',
        newString: 'name: hacked',
      })
      await expectFailure(
        editTool.execute(input, ctx),
        'TOOL_PERMISSION_DENIED',
        /requires approval/u,
      )
      expect(await ws.read('.github/workflows/ci.yml')).toBe('name: ci\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：成功改写时通过 trackChange 上报前后内容', async () => {
    const ws = await createTempWorkspace('mod-edit-edges-')
    try {
      const { editTool, engine } = setup(ws)
      const file = await ws.write('src/a.ts', 'const value = 1\n')
      await recordRead(engine, file, 'const value = 1\n')
      const changes: FileChangeDetail[] = []
      const ctx: ToolExecutionContext = {
        ...makeToolContext({ workspace: ws, readTracker: engine }),
        trackChange: (change) => changes.push(change),
      }
      const input = editTool.inputSchema.parse({
        path: file,
        oldString: 'const value = 1',
        newString: 'const value = 2',
      })
      await editTool.execute(input, ctx)
      expect(changes).toEqual([
        { path: file, before: 'const value = 1\n', after: 'const value = 2\n' },
      ])
    } finally {
      await ws.cleanup()
    }
  })
})

describe('repo.write_file · 预检与执行护栏', () => {
  it('validate：内容超过 maxBytes 时以 FILE_TOO_LARGE 拒绝，并建议改用 edit_file', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, ctx } = setup(ws)
      const input = writeTool.inputSchema.parse({
        path: ws.abs('big.txt'),
        content: 'x'.repeat(200),
        maxBytes: 100,
      })
      await expectFailure(writeTool.validate?.(input, ctx), 'FILE_TOO_LARGE', /edit_file/u)
    } finally {
      await ws.cleanup()
    }
  })

  it('validate：覆盖已有文件必须显式 overwrite，且仍需先读并校验 mtime', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, engine, ctx } = setup(ws)
      const file = await ws.write('src/a.ts', 'original\n')

      const noOverwrite = writeTool.inputSchema.parse({ path: file, content: 'new\n' })
      await expectFailure(
        writeTool.validate?.(noOverwrite, ctx),
        'PATCH_CONFLICT',
        /overwrite:true/u,
      )

      const overwrite = writeTool.inputSchema.parse({
        path: file,
        content: 'new\n',
        overwrite: true,
      })
      // 还没读过：即使声明了 overwrite 也要先 read_file
      await expect(writeTool.validate?.(overwrite, ctx)).rejects.toMatchObject({
        code: 'READ_BEFORE_EDIT',
      })

      await recordRead(engine, file, 'original\n')
      await expect(writeTool.validate?.(overwrite, ctx)).resolves.toBeUndefined()
      expect(await ws.read('src/a.ts')).toBe('original\n')

      await bumpMtime(file)
      await expect(writeTool.validate?.(overwrite, ctx)).rejects.toMatchObject({
        code: 'MTIME_CHANGED',
      })
    } finally {
      await ws.cleanup()
    }
  })

  it('validate：新建文件无需先读，直接通过', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, ctx } = setup(ws)
      const input = writeTool.inputSchema.parse({
        path: ws.abs('src/new.ts'),
        content: 'export const x = 1\n',
      })
      await expect(writeTool.validate?.(input, ctx)).resolves.toBeUndefined()
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：落在需要审批的位置时抛 TOOL_PERMISSION_DENIED', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, ctx } = setup(ws)
      const input = writeTool.inputSchema.parse({
        path: ws.abs('.github/workflows/ci.yml'),
        content: 'name: hacked\n',
      })
      await expectFailure(
        writeTool.execute(input, ctx),
        'TOOL_PERMISSION_DENIED',
        /requires approval/u,
      )
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：绕过 validate 直接覆写未声明 overwrite 的文件也会被拒', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, ctx } = setup(ws)
      const file = await ws.write('src/a.ts', 'original\n')
      const input = writeTool.inputSchema.parse({ path: file, content: 'new\n' })
      await expectFailure(writeTool.execute(input, ctx), 'PATCH_CONFLICT', /already exists/u)
      expect(await ws.read('src/a.ts')).toBe('original\n')
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：写入非法 JSON 被拦下且原文件保持不变', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, engine, ctx } = setup(ws)
      const file = await ws.write('config.json', '{ "a": 1 }')
      await recordRead(engine, file, '{ "a": 1 }')
      const input = writeTool.inputSchema.parse({
        path: file,
        content: '{ "a": 1, }',
        overwrite: true,
      })
      await expectFailure(writeTool.execute(input, ctx), 'PATCH_CONFLICT', /NOT written/u)
      expect(await ws.read('config.json')).toBe('{ "a": 1 }')
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：成功覆写时通过 trackChange 上报原内容与新内容', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool, engine } = setup(ws)
      const file = await ws.write('src/a.ts', 'original\n')
      await recordRead(engine, file, 'original\n')
      const changes: FileChangeDetail[] = []
      const ctx: ToolExecutionContext = {
        ...makeToolContext({ workspace: ws, readTracker: engine }),
        trackChange: (change) => changes.push(change),
      }
      const input = writeTool.inputSchema.parse({
        path: file,
        content: 'rewritten\n',
        overwrite: true,
      })
      const outcome = (await writeTool.execute(input, ctx)) as { created: boolean; note: string }
      expect(outcome.created).toBe(false)
      expect(outcome.note).toContain('Rewrote')
      expect(changes).toEqual([{ path: file, before: 'original\n', after: 'rewritten\n' }])
    } finally {
      await ws.cleanup()
    }
  })

  it('execute：新建并写入时通过 trackChange 上报空的原内容', async () => {
    const ws = await createTempWorkspace('mod-write-edges-')
    try {
      const { writeTool } = setup(ws)
      const target = ws.abs('src/created.ts')
      const changes: FileChangeDetail[] = []
      const ctx: ToolExecutionContext = {
        ...makeToolContext({ workspace: ws }),
        trackChange: (change) => changes.push(change),
      }
      const input = writeTool.inputSchema.parse({ path: target, content: 'export const x = 1\n' })
      const outcome = (await writeTool.execute(input, ctx)) as { created: boolean; note: string }
      expect(outcome.created).toBe(true)
      expect(outcome.note).toContain('Created')
      expect(changes).toEqual([{ path: target, before: '', after: 'export const x = 1\n' }])
    } finally {
      await ws.cleanup()
    }
  })
})
