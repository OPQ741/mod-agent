/**
 * 运行指纹（`src/observability/fingerprint.ts` + `task.environment` 事件）。
 *
 * 守三件事：
 * 1. 确定性：入参数组顺序不影响结果，重复构建逐字段一致；
 * 2. 敏感性：提示词 / 工具规格 / 规则 / 技能 / 模型配置变化都能反映到对应指纹，
 *    且 promptVersion、toolsetFingerprint 各自只跟着自己的输入变；
 * 3. 真实 runtime 接线：`task.environment` 紧跟 `task.started` 落库，trace 能读到指纹，
 *    改规则文件后 promptVersion 不变而 configFingerprint 变——这就是行为归因的锚点。
 */

import { afterEach, describe, expect, it } from 'vitest'

import { sha256 } from '../../src/shared/hash'
import { readAgentVersion } from '../../src/shared/version'
import {
  buildTaskEnvironment,
  type TaskEnvironmentInput,
} from '../../src/observability/fingerprint'
import { buildTaskTrace } from '../../src/observability/trace'
import type { TaskEvent, TaskEventPayload } from '../../src/shared/contracts'
import { final } from '../../src/model/scripted'
import { collect, createTempWorkspace, createTestRuntime, settingsWith } from '../helpers'
import type { TempWorkspace } from '../helpers'

const HEX16 = /^[0-9a-f]{16}$/
const HEX64 = /^[0-9a-f]{64}$/

const BASE: TaskEnvironmentInput = {
  agentVersion: '1.2.3',
  model: 'claude-sonnet-4-5',
  provider: 'anthropic',
  mode: 'edit',
  permissionMode: 'default',
  outputStyle: 'default',
  streaming: true,
  policyVersion: 'policy-000000000000',
  systemPrompt: 'You are mod-agent.\n## Tools\nAvailable: repo.read_file, repo.edit_file',
  tools: [
    {
      name: 'repo.read_file',
      description: 'Read a file',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'repo.edit_file',
      description: 'Edit a file',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, oldString: { type: 'string' } },
        required: ['path'],
      },
    },
  ],
  deferredTools: ['skill.list', 'skill.read'],
  skills: [
    { name: 'review', fingerprint: 'skillfp000000001' },
    { name: 'deploy', fingerprint: 'skillfp000000002' },
  ],
  rules: [
    { path: 'src/AGENTS.md', sha256: 'a'.repeat(64) },
    { path: 'AGENTS.md', sha256: 'b'.repeat(64) },
  ],
  projectMemorySha256: 'c'.repeat(64),
  mcpServers: ['filesystem', 'github'],
  sandbox: 'restricted-subprocess',
  checks: ['test', 'typecheck'],
}

describe('fingerprint · 纯函数确定性', () => {
  it('输出形状：三个短指纹、提示词长度、排序后的明细', () => {
    const env = buildTaskEnvironment(BASE)

    expect(env.configFingerprint).toMatch(HEX16)
    expect(env.promptVersion).toMatch(HEX16)
    expect(env.toolsetFingerprint).toMatch(HEX16)
    expect(env.promptVersion).toBe(sha256(BASE.systemPrompt).slice(0, 16))
    expect(env.promptChars).toBe(BASE.systemPrompt.length)

    expect(env.tools).toEqual(['repo.edit_file', 'repo.read_file'])
    expect(env.deferredTools).toEqual(['skill.list', 'skill.read'])
    expect(env.skills).toEqual([
      { name: 'deploy', fingerprint: 'skillfp000000002' },
      { name: 'review', fingerprint: 'skillfp000000001' },
    ])
    expect(env.rules).toEqual([
      { path: 'AGENTS.md', sha256: 'b'.repeat(64) },
      { path: 'src/AGENTS.md', sha256: 'a'.repeat(64) },
    ])
    expect(env.mcpServers).toEqual(['filesystem', 'github'])
    expect(env.checks).toEqual(['test', 'typecheck'])
    expect(env.projectMemorySha256).toBe('c'.repeat(64))
    expect(env).toMatchObject({
      agentVersion: '1.2.3',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
      mode: 'edit',
      permissionMode: 'default',
      outputStyle: 'default',
      streaming: true,
      policyVersion: 'policy-000000000000',
      sandbox: 'restricted-subprocess',
    })
  })

  it('入参数组顺序不同，输出与三个指纹逐字段一致', () => {
    const shuffled: TaskEnvironmentInput = {
      ...BASE,
      tools: [...BASE.tools].reverse(),
      deferredTools: [...BASE.deferredTools].reverse(),
      skills: [...BASE.skills].reverse(),
      rules: [...BASE.rules].reverse(),
      mcpServers: [...BASE.mcpServers].reverse(),
      checks: [...BASE.checks].reverse(),
    }
    expect(buildTaskEnvironment(shuffled)).toEqual(buildTaskEnvironment(BASE))
  })

  it('没有项目记忆文件时省略 projectMemorySha256 且参与指纹', () => {
    const withoutMemory: TaskEnvironmentInput = { ...BASE }
    delete withoutMemory.projectMemorySha256
    const env = buildTaskEnvironment(withoutMemory)
    expect('projectMemorySha256' in env).toBe(false)
    expect(env.configFingerprint).not.toBe(buildTaskEnvironment(BASE).configFingerprint)
  })
})

describe('fingerprint · 敏感性：哪类改动动了哪个指纹', () => {
  const base = buildTaskEnvironment(BASE)

  it('改系统提示词：promptVersion 与 configFingerprint 变，toolsetFingerprint 不变', () => {
    const env = buildTaskEnvironment({ ...BASE, systemPrompt: `${BASE.systemPrompt}\n新规则` })
    expect(env.promptVersion).not.toBe(base.promptVersion)
    expect(env.configFingerprint).not.toBe(base.configFingerprint)
    expect(env.toolsetFingerprint).toBe(base.toolsetFingerprint)
  })

  it('改工具描述 / 入参 schema / 延迟工具名单：toolsetFingerprint 与 configFingerprint 变，promptVersion 不变', () => {
    const [first, second] = BASE.tools
    if (!first || !second) throw new Error('fixture needs two tools')
    const changedDescription = buildTaskEnvironment({
      ...BASE,
      tools: [first, { ...second, description: 'Edit a file (destructive warning added)' }],
    })
    expect(changedDescription.toolsetFingerprint).not.toBe(base.toolsetFingerprint)
    expect(changedDescription.configFingerprint).not.toBe(base.configFingerprint)
    expect(changedDescription.promptVersion).toBe(base.promptVersion)

    const changedSchema = buildTaskEnvironment({
      ...BASE,
      tools: [
        first,
        { ...second, inputSchema: { ...second.inputSchema, required: ['path', 'oldString'] } },
      ],
    })
    expect(changedSchema.toolsetFingerprint).not.toBe(base.toolsetFingerprint)
    expect(changedSchema.promptVersion).toBe(base.promptVersion)

    const changedDeferred = buildTaskEnvironment({
      ...BASE,
      deferredTools: ['skill.list'],
    })
    expect(changedDeferred.toolsetFingerprint).not.toBe(base.toolsetFingerprint)
    expect(changedDeferred.promptVersion).toBe(base.promptVersion)
  })

  it.each<[string, Partial<TaskEnvironmentInput>]>([
    ['agentVersion', { agentVersion: '1.2.4' }],
    ['model', { model: 'claude-opus-4-1' }],
    ['provider', { provider: 'openai-compat' }],
    ['mode', { mode: 'plan' }],
    ['permissionMode', { permissionMode: 'auto' }],
    ['outputStyle', { outputStyle: 'concise' }],
    ['streaming', { streaming: false }],
    ['policyVersion', { policyVersion: 'policy-111111111111' }],
    ['sandbox', { sandbox: 'docker' }],
    ['tools 名单', { tools: [BASE.tools[0]!] }],
    ['skills 指纹', { skills: [{ name: 'review', fingerprint: 'skillfp000000009' }] }],
    ['rules 内容', { rules: [{ path: 'AGENTS.md', sha256: 'd'.repeat(64) }] }],
    ['rules 路径', { rules: [{ path: 'docs/AGENTS.md', sha256: 'b'.repeat(64) }] }],
    ['mcpServers', { mcpServers: ['filesystem'] }],
    ['checks', { checks: ['test'] }],
  ])('改 %s → configFingerprint 变化', (_label, patch) => {
    const env = buildTaskEnvironment({ ...BASE, ...patch })
    expect(env.configFingerprint).not.toBe(base.configFingerprint)
    expect(env.configFingerprint).toMatch(HEX16)
  })
})

describe('fingerprint · 真实 runtime 的 task.environment 接线', () => {
  const workspaces: TempWorkspace[] = []

  afterEach(async () => {
    while (workspaces.length > 0) {
      const ws = workspaces.pop()
      if (ws) await ws.cleanup()
    }
  })

  async function runOnce(
    runtime: Awaited<ReturnType<typeof createTestRuntime>>,
  ): Promise<{ taskId: string; events: TaskEvent[] }> {
    const taskId = await runtime.createTask({
      title: 'fingerprint task',
      userRequest: 'do the thing',
      mode: 'edit',
    })
    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe('completed')
    return { taskId, events: await runtime.store.readAllEvents(taskId) }
  }

  function environmentsOf(events: readonly TaskEvent[]): TaskEventPayload<'task.environment'>[] {
    return events
      .filter((event) => event.type === 'task.environment')
      .map((event) => event.payload as TaskEventPayload<'task.environment'>)
  }

  it('task.environment 紧跟 task.started 同段落库，trace 的 run 能读到指纹', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('AGENTS.md', '# Rules\n\n- Keep answers short.\n')
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [final('ok')],
      settings: settingsWith({ mode: 'edit' }),
    })
    try {
      const { taskId, events } = await runOnce(runtime)
      const types = events.map((event) => event.type)
      const startedIndex = types.indexOf('task.started')
      expect(startedIndex).toBeGreaterThanOrEqual(0)
      expect(types[startedIndex + 1]).toBe('task.environment')

      const envs = environmentsOf(events)
      expect(envs).toHaveLength(1)
      const env = envs[0]!
      expect(env.configFingerprint).toMatch(HEX16)
      expect(env.promptVersion).toMatch(HEX16)
      expect(env.toolsetFingerprint).toMatch(HEX16)
      expect(env.policyVersion).toMatch(HEX16)
      expect(env.agentVersion).toBe(readAgentVersion())
      expect(env.provider).toBe('scripted')
      expect(env.mode).toBe('edit')
      expect(env.permissionMode).toBe('default')
      expect(typeof env.model).toBe('string')
      expect(typeof env.streaming).toBe('boolean')
      expect(env.sandbox.length).toBeGreaterThan(0)
      expect(env.promptChars).toBeGreaterThan(0)

      // 工具名排序且是当前实际下发的集合
      expect(env.tools).toContain('repo.read_file')
      expect(env.tools).toEqual([...env.tools].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
      // 规则文件只记相对路径与内容哈希，不含正文或绝对路径
      expect(env.rules).toHaveLength(1)
      expect(env.rules[0]).toMatchObject({ path: 'AGENTS.md' })
      expect(env.rules[0]?.sha256).toMatch(HEX64)
      expect(JSON.stringify(env)).not.toContain(ws.root)
      expect(JSON.stringify(env)).not.toContain('Keep answers short')

      const task = await runtime.store.getTask(taskId)
      if (!task) throw new Error('task missing')
      const trace = buildTaskTrace(task, events)
      const run = trace.runs[0]!
      expect(run.configFingerprint).toBe(env.configFingerprint)
      expect(run.promptVersion).toBe(env.promptVersion)
      expect(trace.configFingerprint).toBe(env.configFingerprint)
      expect(trace.promptVersion).toBe(env.promptVersion)
    } finally {
      await runtime.close()
    }
  })

  it('改规则文件后再跑：promptVersion / 工具集不变，configFingerprint 与 rules 哈希变', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('AGENTS.md', '# Rules\n\n- First version.\n')
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [final('ok'), final('ok again')],
      settings: settingsWith({ mode: 'edit' }),
    })
    try {
      const first = environmentsOf((await runOnce(runtime)).events)[0]!
      await ws.write('AGENTS.md', '# Rules\n\n- Second version, different instruction.\n')
      const second = environmentsOf((await runOnce(runtime)).events)[0]!

      expect(second.promptVersion).toBe(first.promptVersion)
      expect(second.toolsetFingerprint).toBe(first.toolsetFingerprint)
      expect(second.configFingerprint).not.toBe(first.configFingerprint)
      expect(second.rules[0]?.path).toBe('AGENTS.md')
      expect(second.rules[0]?.sha256).not.toBe(first.rules[0]?.sha256)
    } finally {
      await runtime.close()
    }
  })
})
