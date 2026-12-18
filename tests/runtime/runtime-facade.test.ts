/**
 * Runtime 门面补强：生命周期入口（pause / resume 收口 cancelling）、
 * 自动发现验证命令、doctor 诊断，以及计划文件在带假设 / 验证项 / 各步骤状态时的渲染。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'

import {
  collect,
  createTempWorkspace,
  createTestRuntime,
  settingsWith,
  type TempWorkspace,
} from '../helpers'
import { final, toolUse } from '../../src/model/scripted'

const workspaces: TempWorkspace[] = []

afterEach(async () => {
  while (workspaces.length > 0) {
    const ws = workspaces.pop()
    if (ws) await ws.cleanup()
  }
})

async function workspace(files?: Record<string, string>): Promise<TempWorkspace> {
  const ws = await createTempWorkspace()
  workspaces.push(ws)
  for (const [rel, content] of Object.entries(files ?? {})) {
    await ws.write(rel, content)
  }
  return ws
}

describe('runtime 门面: pause / resume 生命周期', () => {
  it('可暂停状态下 pause 生效并留状态事件；重复 pause 只记告警', async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({ workspace: ws, script: [final('done')] })
    const taskId = await runtime.createTask({ title: 'pausable', userRequest: 'hi', mode: 'edit' })

    const created = await runtime.store.getTask(taskId)
    expect(created).toBeDefined()
    // 把任务推进到可暂停状态（executing），避免依赖真实跑模型
    await runtime.store.updateTask(taskId, { status: 'executing' }, created?.stateVersion ?? 1)

    await runtime.pause(taskId)
    expect((await runtime.store.getTask(taskId))?.status).toBe('paused')

    const eventsAfterPause = await runtime.store.readAllEvents(taskId)
    expect(
      eventsAfterPause.some(
        (event) =>
          event.type === 'task.status_changed' &&
          (event.payload as { to?: string }).to === 'paused',
      ),
    ).toBe(true)
    expect(
      eventsAfterPause.some(
        (event) =>
          event.type === 'task.paused' && (event.payload as { from?: string }).from === 'executing',
      ),
    ).toBe(true)

    // 第二次 pause：状态未变，只记一条 pause_ignored 告警，不抛错
    await runtime.pause(taskId)
    const events = await runtime.store.readAllEvents(taskId)
    expect(
      events.some(
        (event) =>
          event.type === 'task.warning' &&
          (event.payload as { reason?: string }).reason === 'pause_ignored',
      ),
    ).toBe(true)

    // resume 重新入队：同时写 status_changed 与统一协议的 task.queued
    const resumed = await runtime.resume(taskId)
    expect(resumed.resumed).toBe(true)
    const afterResume = await runtime.store.readAllEvents(taskId)
    expect(
      afterResume.some(
        (event) =>
          event.type === 'task.queued' &&
          (event.payload as { reason?: string }).reason === 'resume_requested',
      ),
    ).toBe(true)
    expect((await runtime.store.getTask(taskId))?.status).toBe('queued')
  })

  it('createTask 写入统一协议事件，run 发出 task.started（与状态迁移同事务）', async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({ workspace: ws, script: [final('done')] })
    const taskId = await runtime.createTask({ title: 'proto', userRequest: 'hi', mode: 'edit' })

    const initial = await runtime.store.readAllEvents(taskId)
    expect(initial.map((event) => event.type)).toEqual(['task.created', 'task.queued'])
    expect(initial[0]?.payload).toEqual({
      title: 'proto',
      mode: 'edit',
      workspaceRoot: ws.root,
    })
    expect(initial[1]?.payload).toEqual({ reason: 'created' })

    await collect(runtime.run(taskId))
    const events = await runtime.store.readAllEvents(taskId)
    const startedIndex = events.findIndex((event) => event.type === 'task.started')
    expect(startedIndex).toBeGreaterThan(-1)
    expect(events[startedIndex]?.payload).toEqual({ from: 'queued' })
    // 与 status_changed → executing 同事务相邻写入，客户端不会只看到其中一条
    expect(events[startedIndex - 1]?.type).toBe('task.status_changed')
    expect((events[startedIndex - 1]?.payload as { to?: string }).to).toBe('executing')
  })

  it('pause 对不可暂停状态（queued）只记告警不改变状态', async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({ workspace: ws, script: [final('done')] })
    const taskId = await runtime.createTask({ title: 'queued', userRequest: 'hi', mode: 'edit' })

    await runtime.pause(taskId)
    expect((await runtime.store.getTask(taskId))?.status).toBe('queued')
    const events = await runtime.store.readAllEvents(taskId)
    expect(
      events.some(
        (event) =>
          event.type === 'task.warning' &&
          (event.payload as { reason?: string }).reason === 'pause_ignored',
      ),
    ).toBe(true)
  })

  it('取消请求还没被主循环收口时 resume：把任务收成 cancelled 并拒绝恢复', async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({ workspace: ws, script: [final('done')] })
    const taskId = await runtime.createTask({ title: 'dangling', userRequest: 'hi', mode: 'edit' })

    await runtime.cancel(taskId, 'user aborted')
    expect((await runtime.store.getTask(taskId))?.status).toBe('cancelling')

    await expect(runtime.resume(taskId)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    const task = await runtime.store.getTask(taskId)
    expect(task?.status).toBe('cancelled')

    const events = await runtime.store.readAllEvents(taskId)
    expect(
      events.some(
        (event) =>
          event.type === 'task.status_changed' &&
          (event.payload as { reason?: string }).reason === 'closed_dangling_cancelling',
      ),
    ).toBe(true)

    // 重复 cancel 幂等：只记 cancel_ignored 告警
    await runtime.cancel(taskId)
    const after = await runtime.store.readAllEvents(taskId)
    expect(
      after.some(
        (event) =>
          event.type === 'task.warning' &&
          (event.payload as { reason?: string }).reason === 'cancel_ignored',
      ),
    ).toBe(true)
  })
})

describe('runtime 门面: 自动发现验证命令与 doctor', () => {
  it('autoDiscoverChecks 把 package.json 脚本映射成带 kind / required / source 的检查项', async () => {
    const ws = await workspace({
      'package.json': JSON.stringify({
        name: 'fixture',
        scripts: {
          test: 'vitest run',
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
          build: 'tsup',
          custom: 'node x.js',
        },
      }),
    })
    const runtime = await createTestRuntime({ workspace: ws, script: [] })

    const checks = await runtime.autoDiscoverChecks()
    const byId = new Map(checks.map((c) => [c.id, c]))
    expect(byId.get('test')).toMatchObject({ kind: 'test', required: true, source: 'discovered' })
    expect(byId.get('typecheck')).toMatchObject({
      kind: 'typecheck',
      required: true,
      source: 'discovered',
    })
    expect(byId.get('lint')).toMatchObject({ kind: 'lint', required: false })
    expect(byId.get('build')).toMatchObject({ kind: 'build', required: false })
    // 只发现白名单里的四类脚本，未知脚本名不臆造检查项
    expect(byId.get('custom')).toBeUndefined()
    for (const check of checks) expect(check.cwd).toBe(ws.root)
  })

  it('doctor 报告发现到的脚本，并在 rg 不可用/探测异常时回落 builtin 而不抛错', async () => {
    const ws = await workspace({
      'package.json': JSON.stringify({
        name: 'fixture',
        scripts: { test: 'vitest run', lint: 'eslint .' },
      }),
    })
    const runtime = await createTestRuntime({ workspace: ws, script: [] })

    const report = await runtime.doctor()
    expect(report.discoveredChecks.map((c) => c.id)).toEqual(
      expect.arrayContaining(['test', 'lint']),
    )
    expect(report.search).toBeDefined()
    expect(['ripgrep', 'builtin']).toContain(report.search?.engine)
    expect(report.workspaceRoot).toBe(ws.root)
    expect(report.tools.length).toBeGreaterThan(0)
  })
})

describe('runtime 门面: 计划文件渲染', () => {
  it('带假设、依赖、备注、可选验证项与各步骤状态时，计划文件完整可读', async () => {
    const ws = await workspace()
    const plan = {
      summary: 'refactor plan',
      assumptions: ['node 22 available', 'no network'],
      steps: [
        {
          id: 's1',
          objective: 'extract parser',
          filesLikelyAffected: ['src/parser.ts'],
          toolsAllowed: ['repo.edit_file'],
          dependencies: [],
          doneWhen: ['parser tests pass'],
          risk: 'low',
          status: 'done',
        },
        {
          id: 's2',
          objective: 'add hardening tests',
          filesLikelyAffected: ['tests/parser.test.ts'],
          toolsAllowed: ['repo.write_file'],
          dependencies: ['s1'],
          doneWhen: [],
          risk: 'medium',
          status: 'blocked',
          note: 'waiting for fixture',
        },
        {
          id: 's3',
          objective: 'run checks',
          filesLikelyAffected: [],
          toolsAllowed: [],
          dependencies: ['s2'],
          doneWhen: [],
          risk: 'low',
          status: 'in_progress',
        },
        {
          id: 's4',
          objective: 'document',
          filesLikelyAffected: [],
          toolsAllowed: [],
          dependencies: [],
          doneWhen: [],
          risk: 'low',
          status: 'pending',
        },
      ],
      validation: [
        { command: ['node', '-e', '0'], purpose: 'smoke', required: true },
        { command: ['npm', 'run', 'lint'], purpose: 'style', required: false },
      ],
      requiresApproval: false,
    }

    const runtime = await createTestRuntime({
      workspace: ws,
      script: [
        toolUse('tool_search', { query: 'plan' }),
        toolUse('plan.enter_plan_mode', { reason: 'multi-file change' }),
        toolUse('plan.exit_plan_mode', { plan }),
        final('done'),
      ],
      settings: settingsWith({ permissionMode: 'bypassPermissions' }),
    })
    const taskId = await runtime.createTask({
      title: 'rich plan',
      userRequest: 'do the plan',
      mode: 'edit',
    })
    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe('completed')

    const text = await fs.readFile(ws.abs(`.mod/plans/${taskId}.md`), 'utf8')
    expect(text).toContain('## 假设')
    expect(text).toContain('- node 22 available')
    expect(text).toContain('- [x] s1：extract parser')
    expect(text).toContain('- [!] s2：add hardening tests')
    expect(text).toContain('- [ ] s3：run checks（进行中）')
    expect(text).toContain('依赖：s1')
    expect(text).toContain('状态：blocked')
    expect(text).toContain('备注：waiting for fixture')
    expect(text).toContain('可能改动：src/parser.ts')
    expect(text).toContain('工具：repo.edit_file')
    expect(text).toContain('完成标准：parser tests pass')
    expect(text).toContain('## 验证')
    expect(text).toContain('`node -e 0` — smoke')
    expect(text).toContain('`npm run lint`（可选） — style')
  })

  it('所有步骤都 done 时状态显示已完成', async () => {
    const ws = await workspace()
    const plan = {
      summary: 'already done',
      assumptions: [],
      steps: [
        {
          id: 's1',
          objective: 'ship it',
          filesLikelyAffected: [],
          toolsAllowed: [],
          dependencies: [],
          doneWhen: [],
          risk: 'low',
          status: 'done',
        },
      ],
      validation: [],
      requiresApproval: false,
    }
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [
        toolUse('tool_search', { query: 'plan' }),
        toolUse('plan.enter_plan_mode', { reason: 'multi-file change' }),
        toolUse('plan.exit_plan_mode', { plan }),
        final('done'),
      ],
      settings: settingsWith({ permissionMode: 'bypassPermissions' }),
    })
    const taskId = await runtime.createTask({ title: 'done plan', userRequest: 'go', mode: 'edit' })
    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe('completed')
    const text = await fs.readFile(ws.abs(`.mod/plans/${taskId}.md`), 'utf8')
    expect(text).toContain('状态：已完成')
  })
})
