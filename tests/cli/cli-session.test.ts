/**
 * CliSession 的门面方法：输出风格透传、运行中任务 id 与 diff 读取。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

import { CliSession } from '../../src/cli/session'
import { createMemoryIo } from '../../src/cli/io'
import { ScriptedProvider, final } from '../../src/model/scripted'
import { createTempWorkspace, settingsWith } from '../helpers'

const exec = promisify(execFile)

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await exec('git', args as string[], { cwd, windowsHide: true, shell: false })
}

describe('cli/session: 输出风格、活动任务与 diff', () => {
  it('outputStyle / setOutputStyle 透传 runtime；activeTaskId 仅在任务运行期间有值', async () => {
    const ws = await createTempWorkspace()
    try {
      const observed: Array<string | undefined> = []
      const ref: { session?: CliSession } = {}
      const provider = new ScriptedProvider([final('ok')], {
        onRequest: () => {
          observed.push(ref.session?.activeTaskId)
        },
      })
      const session = await CliSession.open({
        workspaceRoot: ws.root,
        settings: settingsWith({}),
        provider,
        io: createMemoryIo(),
        format: 'text',
      })
      ref.session = session
      try {
        expect(session.activeTaskId).toBeUndefined()
        expect(session.outputStyle).toBe('default')

        session.setOutputStyle('concise')
        expect(session.outputStyle).toBe('concise')
        expect(session.runtime.getOutputStyle()).toBe('concise')

        await session.runOnce({ prompt: 'hi', noValidation: true })
        expect(typeof observed[0]).toBe('string')
        expect(observed[0]).toBeTruthy()
        // 任务结束后释放 activeTaskId
        expect(session.activeTaskId).toBeUndefined()
      } finally {
        await session.close()
      }
    } finally {
      await ws.cleanup()
    }
  })

  it('diff 默认返回 --stat 摘要，传 false 返回完整 diff', async () => {
    const ws = await createTempWorkspace()
    try {
      await git(ws.root, ['init', '-b', 'main'])
      await git(ws.root, ['config', 'user.email', 'test@example.com'])
      await git(ws.root, ['config', 'user.name', 'Test'])
      await ws.write('a.txt', 'line one\n')
      await git(ws.root, ['add', '.'])
      await git(ws.root, ['commit', '-m', 'init'])
      await ws.write('a.txt', 'line two\n')

      const session = await CliSession.open({
        workspaceRoot: ws.root,
        settings: settingsWith({}),
        provider: new ScriptedProvider([]),
        io: createMemoryIo(),
        format: 'text',
      })
      try {
        const stat = await session.diff()
        expect(stat).toContain('a.txt')
        expect(stat).not.toContain('-line one')
        expect(await session.diff(true)).toBe(stat)

        const full = await session.diff(false)
        expect(full).toContain('-line one')
        expect(full).toContain('+line two')
      } finally {
        await session.close()
      }
    } finally {
      await ws.cleanup()
    }
  })
})
