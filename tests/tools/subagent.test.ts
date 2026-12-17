import { afterEach, describe, expect, it } from 'vitest'

import {
  collect,
  createTempWorkspace,
  createTestRuntime,
  settingsWith,
  type TempWorkspace,
} from '../helpers'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { listWorktrees, removeWorktree, type WorktreeInfo } from '../../src/worktree/index'
import { final, toolUse } from '../../src/model/scripted'

const execFileAsync = promisify(execFile)
const createdWorktrees: WorktreeInfo[] = []

const workspaces: TempWorkspace[] = []

afterEach(async () => {
  while (createdWorktrees.length > 0) {
    const worktree = createdWorktrees.pop()
    if (worktree) await removeWorktree(worktree).catch(() => undefined)
  }
  while (workspaces.length > 0) await workspaces.pop()?.cleanup()
})

describe('agent.spawn 子 Agent', () => {
  it('父任务拿到独立子任务的摘要，子任务以 plan 模式落库', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('src/a.ts', 'export const a = 1\n')

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: 'edit',
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
      script: [
        toolUse('agent.spawn', { task: 'find where a is used', maxRounds: 3 }),
        final('child summary: a is exported from src/a.ts'),
        final('parent done'),
      ],
    })
    const taskId = await runtime.createTask({
      title: 'parent',
      userRequest: 'investigate',
      mode: 'edit',
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe('completed')
    const tasks = await runtime.store.listTasks()
    const child = tasks.find((task) => task.title.startsWith('subagent:'))
    expect(child).toMatchObject({ mode: 'plan', status: 'completed' })
    expect(child?.userRequest).toBe('find where a is used')

    const parentMessages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(parentMessages).toContain('child summary: a is exported from src/a.ts')
    await runtime.close()
  })

  it('子 Agent 的工具面只有只读工具，不能递归 spawn', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('src/a.ts', 'export const a = 1\n')

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: 'edit',
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
      script: [
        toolUse('agent.spawn', { task: 'recon', maxRounds: 2 }),
        toolUse('agent.spawn', { task: 'nested' }),
        final('child could not recurse'),
        final('parent done'),
      ],
    })
    const taskId = await runtime.createTask({
      title: 'parent',
      userRequest: 'investigate',
      mode: 'edit',
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe('completed')
    const messages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(messages).toContain('agent.spawn')
    // 子 Agent 的 plan 工具表里没有 agent.spawn；模型请求它会得到 TOOL_NOT_FOUND
    const child = (await runtime.store.listTasks()).find((task) =>
      task.title.startsWith('subagent:'),
    )
    expect(child).toBeDefined()
    const childMessages = JSON.stringify(await runtime.store.getMessages(child!.id))
    expect(childMessages).toContain('not available in the current task mode')
    expect(await runtime.store.listTasks()).toHaveLength(2)
    await runtime.close()
  })

  it('worktree 模式给可写子 Agent 独立检出，改动留给父任务审查', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('README.md', '# repo\n')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: ws.root, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: ws.root,
      windowsHide: true,
    })
    await execFileAsync('git', ['config', 'user.name', 'Test'], {
      cwd: ws.root,
      windowsHide: true,
    })
    await execFileAsync('git', ['add', '.'], { cwd: ws.root, windowsHide: true })
    await execFileAsync('git', ['commit', '-m', 'init'], {
      cwd: ws.root,
      windowsHide: true,
    })

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: 'edit',
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
      script: [
        toolUse('agent.spawn', {
          task: 'create child-output.txt with the implementation result',
          mode: 'worktree',
          maxRounds: 2,
        }),
        (request) => {
          const prompt = [
            request.system ?? '',
            ...request.messages.map((message) =>
              typeof message.content === 'string' ? message.content : '',
            ),
          ].join('\n')
          const workspace = /<environment>[\s\S]*?workspace: ([^\r\n]+)/u.exec(prompt)?.[1]
          if (!workspace) throw new Error('child worktree root missing from dynamic context')
          return toolUse('repo.write_file', {
            path: path.join(workspace, 'child-output.txt'),
            content: 'written by isolated child\\n',
          })
        },
        final('child implementation summary'),
        final('parent will review the child worktree'),
      ],
    })
    const taskId = await runtime.createTask({
      title: 'parent',
      userRequest: 'delegate an isolated implementation',
      mode: 'edit',
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe('completed')
    const tasks = await runtime.store.listTasks()
    const child = tasks.find((task) => task.title.startsWith('subagent:'))
    expect(child).toMatchObject({ mode: 'edit', status: 'completed' })
    expect(child?.workspaceRoot).not.toBe(ws.root)
    expect(child?.workspaceRoot).toContain('.mod-worktrees')

    const worktrees = await listWorktrees(ws.root)
    expect(worktrees).toHaveLength(1)
    createdWorktrees.push(worktrees[0]!)
    await expect(
      fs.readFile(path.join(worktrees[0]!.path, 'child-output.txt'), 'utf8'),
    ).resolves.toBe('written by isolated child\\n')
    const parentMessages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(parentMessages).toContain('worktree')
    expect(parentMessages).toContain(worktrees[0]!.branch)
    await runtime.close()
  })

  it('子 Agent 的拒绝记在自己账上，不消耗父任务的累计配额', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('.env', 'OPENAI_API_KEY=sk-test\n')
    await ws.write('src/a.ts', 'export const a = 1\n')

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: 'edit',
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
      script: [
        toolUse('agent.spawn', { task: 'read the environment file', maxRounds: 2 }),
        // 子 Agent 拿不到 .env：这条是 bypassPermissions 也翻不了案的拒绝
        toolUse('repo.read_file', { path: ws.abs('.env') }),
        final('child could not read the env file'),
        final('parent done'),
      ],
    })
    const taskId = await runtime.createTask({
      title: 'parent',
      userRequest: 'investigate',
      mode: 'edit',
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe('completed')
    const child = (await runtime.store.listTasks()).find((task) =>
      task.title.startsWith('subagent:'),
    )
    expect(child).toBeDefined()
    const childEvents = await runtime.store.readAllEvents(child!.id)
    expect(childEvents.length).toBeGreaterThan(0)
    const childMessages = JSON.stringify(await runtime.store.getMessages(child!.id))
    expect(childMessages).toContain('TOOL_PERMISSION_DENIED')
    // 父任务的额度是父等自己的：子任务被拒不能算在它头上
    expect(runtime.policy.denialStats.cumulative).toBe(0)
    await runtime.close()
  })
})

describe('agent.spawn 子任务取消', () => {
  it('父任务取消时会取消正在运行的只读子 Agent，并释放并发槽位', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('src/a.ts', 'export const a = 1\\n')

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: 'edit',
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
      script: [toolUse('agent.spawn', { task: 'inspect the repository', maxRounds: 2 })],
    })
    const originalGenerate = runtime.provider.generate.bind(runtime.provider)
    type ProviderResponse = Awaited<ReturnType<typeof originalGenerate>>
    const originalCreateTask = runtime.createTask.bind(runtime)
    let childTaskId: string | undefined
    runtime.createTask = async (input) => {
      const task = await originalCreateTask(input)
      if (input.title.startsWith('subagent:')) childTaskId = task
      return task
    }
    let requests = 0
    let markChildRequestStarted!: () => void
    const childRequestStarted = new Promise<void>((resolve) => {
      markChildRequestStarted = resolve
    })
    runtime.provider.generate = async (_request, signal) => {
      requests += 1
      if (requests === 1) return originalGenerate(_request, signal)
      markChildRequestStarted()
      return new Promise<ProviderResponse>((_resolve, reject) => {
        const onAbort = (): void =>
          reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const taskId = await runtime.createTask({
      title: 'parent',
      userRequest: 'delegate repository inspection',
      mode: 'edit',
    })
    const controller = new AbortController()
    try {
      const running = collect(runtime.run(taskId, { signal: controller.signal }))
      await childRequestStarted
      controller.abort(new Error('user cancelled parent'))
      const { outcome } = await running

      expect(outcome.status).toBe('cancelled')
      expect(childTaskId).toBeDefined()
      const child = await runtime.store.getTask(childTaskId!)
      expect(child).toMatchObject({ mode: 'plan', status: 'cancelled' })

      // A cancelled child must release its concurrency slot for the next parent task.
      runtime.provider.generate = originalGenerate
      runtime.provider.append(
        toolUse('agent.spawn', { task: 'run after cancellation', maxRounds: 1 }),
        final('second child completed'),
        final('second parent completed'),
      )
      const nextTaskId = await runtime.createTask({
        title: 'next parent',
        userRequest: 'run another delegated inspection',
        mode: 'edit',
      })
      const nextRun = await collect(runtime.run(nextTaskId))
      expect(nextRun.outcome.status).toBe('completed')
    } finally {
      await runtime.close()
    }
  })

  it('父任务取消时会取消 worktree 子 Agent 并保留可审查的工作树', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('README.md', '# repo\\n')
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: ws.root, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: ws.root,
      windowsHide: true,
    })
    await execFileAsync('git', ['config', 'user.name', 'Test'], {
      cwd: ws.root,
      windowsHide: true,
    })
    await execFileAsync('git', ['add', '.'], { cwd: ws.root, windowsHide: true })
    await execFileAsync('git', ['commit', '-m', 'init'], {
      cwd: ws.root,
      windowsHide: true,
    })

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: 'edit',
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
      script: [
        toolUse('agent.spawn', {
          task: 'implement in an isolated worktree',
          mode: 'worktree',
          maxRounds: 2,
        }),
      ],
    })
    const originalGenerate = runtime.provider.generate.bind(runtime.provider)
    type ProviderResponse = Awaited<ReturnType<typeof originalGenerate>>
    let requests = 0
    let markChildRequestStarted!: () => void
    const childRequestStarted = new Promise<void>((resolve) => {
      markChildRequestStarted = resolve
    })
    runtime.provider.generate = async (_request, signal) => {
      requests += 1
      if (requests === 1) return originalGenerate(_request, signal)
      markChildRequestStarted()
      return new Promise<ProviderResponse>((_resolve, reject) => {
        const onAbort = (): void =>
          reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const taskId = await runtime.createTask({
      title: 'parent',
      userRequest: 'delegate isolated implementation',
      mode: 'edit',
    })
    const controller = new AbortController()
    try {
      const running = collect(runtime.run(taskId, { signal: controller.signal }))
      await childRequestStarted
      controller.abort(new Error('user cancelled parent'))
      const { outcome } = await running

      expect(outcome.status).toBe('cancelled')
      const child = (await runtime.store.listTasks()).find((task) =>
        task.title.startsWith('subagent:'),
      )
      expect(child).toMatchObject({ mode: 'edit', status: 'cancelled' })
      const worktrees = await listWorktrees(ws.root)
      expect(worktrees).toHaveLength(1)
      createdWorktrees.push(worktrees[0]!)
    } finally {
      await runtime.close()
    }
  })
})
