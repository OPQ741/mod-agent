/**
 * 交互式 REPL（`src/cli/repl.ts`）的斜杠命令矩阵与失败分支。
 *
 * REPL 是"人机共同决策"的入口：斜杠命令决定下一次任务用什么模式、模型、输出风格；
 * 模型没准备好时它必须**不创建任务、不退出会话**。这些分支以前只在 TUI 测试里
 * 顺带走过两条，现在逐条直测：
 * - 每个命令的正常输出、用法错误、空输入与输入结束（null）；
 * - `/models` 的"当前档案"判定必须四项全等，不能只看 id；
 * - 缺凭证 / 缺模型被识别成"还没开始"，不当作任务失败。
 */

import { describe, expect, it, vi } from 'vitest'

import { runRepl, SLASH_HELP } from '../../src/cli/ui/repl'
import { readVersion } from '../../src/cli/args'
import { createMemoryIo } from '../../src/cli/io'
import type { CliSession } from '../../src/cli/session'
import type { ProviderAuth } from '../../src/cli/provider'
import type { TuiIo } from '../../src/cli/ui/tui'
import type { DriveResult } from '../../src/runtime/driver'
import type { LoopOutcome } from '../../src/runtime/loop/index'
import { AppError } from '../../src/shared/errors'
import type { MetricSnapshot } from '../../src/observability/logger'

const metrics: MetricSnapshot = { counters: {}, timings: {} }

function auth(overrides: Partial<ProviderAuth> = {}): ProviderAuth {
  return {
    id: 'anthropic',
    credentialsPresent: true,
    authRequired: true,
    notes: [],
    ...overrides,
  }
}

function completed(changedFiles: string[] = []): LoopOutcome {
  return { status: 'completed', subtype: 'success', turns: 1, permissionDenials: [], changedFiles }
}

function drive(overrides: Partial<DriveResult> = {}): DriveResult {
  return { exitCode: 0, durationMs: 1, metrics, ...overrides }
}

interface FakeSessionParts {
  runOnce?: (options: unknown) => Promise<DriveResult & { taskId: string }>
  resumeTask?: (id: string, options: unknown) => Promise<DriveResult>
  switchModel?: (model: string) => Promise<ProviderAuth>
  switchProfile?: (id: string) => Promise<ProviderAuth>
  listModelProfiles?: () => Promise<unknown[]>
  diff?: (statOnly: boolean) => Promise<string>
  doctorText?: () => Promise<string>
  getTask?: (id: string) => Promise<{ status: string } | undefined>
  outputStyle?: string
  modelName?: string | undefined
  providerInfo?: ProviderAuth | undefined
  activeProfile?: string | undefined
}

function fakeSession(parts: FakeSessionParts = {}): CliSession {
  const style = { current: parts.outputStyle ?? 'default' }
  return {
    runtime: {
      workspaceRoot: '/repo',
      store: { getTask: parts.getTask ?? (async () => ({ status: 'completed' })) },
    },
    runOnce:
      parts.runOnce ?? (async () => ({ ...drive(), taskId: 'task_1', outcome: completed([]) })),
    resumeTask: parts.resumeTask ?? (async () => drive()),
    switchModel: parts.switchModel ?? (async () => auth()),
    switchProfile: parts.switchProfile ?? (async () => auth()),
    listModelProfiles: parts.listModelProfiles ?? (async () => []),
    diff: parts.diff ?? (async () => ''),
    doctorText: parts.doctorText ?? (async () => 'doctor ok'),
    setOutputStyle: (next: string) => {
      style.current = next
    },
    get outputStyle() {
      return style.current
    },
    modelName: parts.modelName,
    providerInfo: parts.providerInfo,
    activeProfile: parts.activeProfile,
  } as unknown as CliSession
}

function fakeTui() {
  const setStatus = vi.fn()
  const setMode = vi.fn()
  const setBusyInput = vi.fn()
  const taskStarted = vi.fn()
  return {
    tui: {
      setStatus,
      setMode,
      setBusyInput,
      taskStarted,
      getRunningStatus: () => '步骤 1/2 · 已运行 1.0s',
    } as unknown as TuiIo,
    setStatus,
    setMode,
    setBusyInput,
    taskStarted,
  }
}

async function repl(
  answers: string[],
  session: CliSession,
  options: { mode?: 'ask' | 'plan' | 'edit' | 'autopilot'; tui?: TuiIo } = {},
) {
  const io = createMemoryIo({ isTty: true, answers })
  const code = await runRepl({
    session,
    io,
    mode: options.mode ?? 'edit',
    ...(options.tui ? { tui: options.tui } : {}),
  })
  return { code, io }
}

describe('cli/repl · 循环与空输入', () => {
  it('先打印两行精简启动横幅；输入结束（null）返回成功退出码', async () => {
    const { code, io } = await repl([], fakeSession())
    expect(code).toBe(0)
    const out = io.stdoutText()
    expect(out).toBe(
      `🤖 mod-agent v${readVersion()} · 默认模型 · edit\n📁 /repo · ✓ 就绪 · 输入任务开始，/help 查看命令\n`,
    )
    expect(out).not.toContain('输入需求即开始')
  })

  it('空行与纯空白行被跳过，不会当成空需求发给模型', async () => {
    const runOnce = vi.fn(async () => ({ ...drive(), taskId: 't', outcome: completed([]) }))
    await repl(['', '   ', '/exit'], fakeSession({ runOnce }))
    expect(runOnce).not.toHaveBeenCalled()
  })

  it('/help 打印完整命令清单', async () => {
    const { io } = await repl(['/help', '/exit'], fakeSession())
    expect(io.stdoutText()).toContain(SLASH_HELP)
  })

  it('/exit 与 /quit 都退出；未知命令报错但会话继续', async () => {
    expect((await repl(['/exit'], fakeSession())).code).toBe(0)
    expect((await repl(['/quit'], fakeSession())).code).toBe(0)
    const { io, code } = await repl(['/nope', '/exit'], fakeSession())
    expect(code).toBe(0)
    expect(io.stderrText()).toContain('未知命令：/nope（/help 看全部）')
  })

  it('只输入一个 / 时落到 default，而不是崩溃', async () => {
    const { io } = await repl(['/', '/exit'], fakeSession())
    expect(io.stderrText()).toContain('未知命令：/（/help 看全部）')
  })

  it('Ctrl-D（null）在多行输入中也立即退出', async () => {
    const { code } = await repl(['/paste', 'line 1'], fakeSession())
    expect(code).toBe(0)
  })
})

describe('cli/repl · /mode', () => {
  it('非法模式给用法提示，不改变当前模式', async () => {
    const { tui, setMode } = fakeTui()
    const { io } = await repl(['/mode lunch', '/exit'], fakeSession(), { mode: 'ask', tui })
    expect(io.stderrText()).toContain('用法：/mode ask | plan | edit | autopilot')
    expect(setMode).not.toHaveBeenCalled()
  })

  it('合法模式切换并同步 TUI 标题栏', async () => {
    const { tui, setMode } = fakeTui()
    const runOnce = vi.fn(async () => ({ ...drive(), taskId: 't', outcome: completed([]) }))
    const { io } = await repl(['/mode plan', 'do it', '/exit'], fakeSession({ runOnce }), { tui })
    expect(io.stdoutText()).toContain('模式已切换为 plan')
    expect(setMode).toHaveBeenCalledWith('plan')
    expect(runOnce).toHaveBeenCalledWith(expect.objectContaining({ mode: 'plan', prompt: 'do it' }))
  })
})

describe('cli/repl · /model', () => {
  it('不带参数时显示当前模型、后端与端点；无端点时不拼空串', async () => {
    const session = fakeSession({
      modelName: 'claude-sonnet-4',
      providerInfo: auth({ id: 'anthropic', baseUrl: 'https://api.anthropic.com' }),
    })
    const { io } = await repl(['/model', '/exit'], session)
    expect(io.stdoutText()).toContain(
      '当前模型 claude-sonnet-4 · 后端 anthropic · 端点 https://api.anthropic.com',
    )

    const noEndpoint = await repl(
      ['/model', '/exit'],
      fakeSession({ modelName: undefined, providerInfo: auth({ id: 'openai-compat' }) }),
    )
    expect(noEndpoint.io.stdoutText()).toContain('当前模型 (provider default) · 后端 openai-compat')
  })

  it('切换成功的回显带新模型、后端与端点', async () => {
    const switched = auth({ id: 'anthropic', baseUrl: 'https://gw.example.com' })
    const switchModel = vi.fn(async () => switched)
    const session = fakeSession({ switchModel, modelName: 'old', providerInfo: auth() })
    const { io } = await repl(['/model new-model', '/exit'], session)
    expect(switchModel).toHaveBeenCalledWith('new-model')
    expect(io.stdoutText()).toContain(
      '已切换：模型 new-model · 后端 anthropic · 端点 https://gw.example.com',
    )
  })

  it('切换后缺凭证：提示先 /doctor，并把状态改成未配置模型', async () => {
    const { tui, setStatus } = fakeTui()
    const switchModel = vi.fn(async () => auth({ authRequired: true, credentialsPresent: false }))
    const { io } = await repl(['/model x', '/exit'], fakeSession({ switchModel }), { tui })
    expect(io.stderrText()).toContain('当前后端缺少凭证')
    expect(setStatus).toHaveBeenCalledWith('未配置模型')
  })

  it('INVALID_INPUT（例如跨后端）只报错不抛；其它错误必须冒泡（配置 bug 不能吞）', async () => {
    const invalid = vi.fn(async () => {
      throw new AppError('INVALID_INPUT', '会话内只能在同一后端换模型')
    })
    const { io } = await repl(['/model gpt', '/exit'], fakeSession({ switchModel: invalid }))
    expect(io.stderrText()).toContain('会话内只能在同一后端换模型')

    const crash = vi.fn(async () => {
      throw new Error('disk full')
    })
    await expect(repl(['/model gpt'], fakeSession({ switchModel: crash }))).rejects.toThrow(
      'disk full',
    )
  })
})

describe('cli/repl · /models', () => {
  const profile = {
    id: 'gw',
    provider: 'openai-compat',
    model: 'gpt-4o',
    baseUrl: 'https://gw.example.com',
  }

  it('空档案列表给出创建入口', async () => {
    const { io } = await repl(['/models', '/exit'], fakeSession())
    expect(io.stdoutText()).toContain('尚无模型档案。使用 mod models add 创建一个。')
  })

  it('列表用 ● 标记当前档案：activeProfile 指向的 id 才算命中', async () => {
    const session = fakeSession({
      listModelProfiles: async () => [profile, { ...profile, id: 'other', model: 'gpt-4.1' }],
      modelName: 'gpt-4o',
      providerInfo: auth({ id: 'openai-compat', baseUrl: 'https://gw.example.com' }),
      activeProfile: 'gw',
    })
    const { io } = await repl(['/models list', '/exit'], session)
    expect(io.stdoutText()).toContain('  ● gw · openai-compat · gpt-4o')
    expect(io.stdoutText()).toContain('    other · openai-compat · gpt-4.1')
    expect(io.stdoutText()).toContain('切换：/models use <id>')
  })

  it('activeProfile 未指向该档案时不标记为当前', async () => {
    const session = fakeSession({
      listModelProfiles: async () => [profile],
      modelName: 'gpt-4o',
      providerInfo: auth({ id: 'openai-compat', baseUrl: 'https://gw.example.com' }),
      activeProfile: 'other',
    })
    const { io } = await repl(['/models', '/exit'], session)
    expect(io.stdoutText()).not.toContain('●')
  })

  it('/models use 成功时同步状态；缺凭证时给 set-key 指引', async () => {
    const { tui, setStatus } = fakeTui()
    const { io } = await repl(
      ['/models use gw', '/exit'],
      fakeSession({
        switchProfile: async () => auth({ id: 'openai-compat' }),
        modelName: 'gpt-4o',
      }),
      { tui },
    )
    expect(io.stdoutText()).toContain('已切换模型档案 gw：gpt-4o · openai-compat')
    expect(setStatus).toHaveBeenCalledWith('就绪')

    const missing = await repl(
      ['/models use gw', '/exit'],
      fakeSession({
        switchProfile: async () =>
          auth({ id: 'openai-compat', authRequired: true, credentialsPresent: false }),
      }),
    )
    expect(missing.io.stderrText()).toContain('mod models set-key <id>')
  })

  it('缺少 id 或动作非法给出用法；切换失败只报错不退出', async () => {
    const usage = await repl(['/models use', '/exit'], fakeSession())
    expect(usage.io.stderrText()).toContain('用法：/models [list | use <id>]')

    const failed = await repl(
      ['/models use missing', '/exit'],
      fakeSession({
        switchProfile: async () => {
          throw new AppError('INVALID_INPUT', '找不到模型档案：missing')
        },
      }),
    )
    expect(failed.io.stderrText()).toContain('找不到模型档案：missing')
  })

  it('读取档案文件失败（损坏 JSON）只报错，REPL 继续', async () => {
    const { io } = await repl(
      ['/models list', '/exit'],
      fakeSession({
        listModelProfiles: async () => {
          throw new Error('模型配置 ~/.mod/settings.json 不是合法 JSON')
        },
      }),
    )
    expect(io.stderrText()).toContain('不是合法 JSON')
  })
})

describe('cli/repl · /output-style', () => {
  it('不带参数时显示当前风格与可选值', async () => {
    const { io } = await repl(['/output-style', '/exit'], fakeSession({ outputStyle: 'learning' }))
    expect(io.stdoutText()).toContain('当前输出风格：Learning')
    expect(io.stdoutText()).toContain(
      '可选：Default | Proactive | Concise | Explanatory | Learning',
    )
  })

  it('大小写不敏感；非法值给用法；切换从下一任务生效', async () => {
    const session = fakeSession()
    const { io } = await repl(['/output-style CONCISE', '/exit'], session)
    expect(session.outputStyle).toBe('concise')
    expect(io.stdoutText()).toContain('输出风格已切换为 Concise；从下一个任务开始生效。')

    const bad = await repl(['/output-style loud', '/exit'], fakeSession())
    expect(bad.io.stderrText()).toContain('用法：/output-style Default | Proactive | Concise')
  })
})

describe('cli/repl · /diff /files /cost /status /doctor', () => {
  it('/diff 去掉尾部空行；没有改动时给固定文案', async () => {
    const changed = await repl(
      ['/diff', '/exit'],
      fakeSession({ diff: async () => 'a.ts | 2 +\n\n\n' }),
    )
    expect(changed.io.stdoutText()).toContain('a.ts | 2 +\n')
    expect(changed.io.stdoutText()).not.toContain('a.ts | 2 +\n\n\n')

    const clean = await repl(['/diff', '/exit'], fakeSession({ diff: async () => '' }))
    expect(clean.io.stdoutText()).toContain('(工作区没有改动)')

    const calls: boolean[] = []
    await repl(
      ['/diff', '/diff --stat', '/exit'],
      fakeSession({
        diff: async (statOnly: boolean) => {
          calls.push(statOnly)
          return 'a.ts | 2 +\n'
        },
      }),
    )
    expect(calls).toEqual([false, true])
  })

  it('/files 在跑任务前给提示，跑完后列出改动文件', async () => {
    const before = await repl(['/files', '/exit'], fakeSession())
    expect(before.io.stdoutText()).toContain('(本次会话还没有改动文件)')

    const runOnce = vi.fn(async () => ({
      ...drive(),
      taskId: 't1',
      outcome: completed(['src/a.ts', 'src/b.ts']),
    }))
    const after = await repl(['do it', '/files', '/exit'], fakeSession({ runOnce }))
    expect(after.io.stdoutText()).toContain('src/a.ts\nsrc/b.ts')
  })

  it('/cost 在没跑过任务时给提示；跑过后给轮次/工具/Token/费用', async () => {
    const before = await repl(['/cost', '/exit'], fakeSession())
    expect(before.io.stdoutText()).toContain('(还没有跑过任务)')

    const runOnce = vi.fn(async () => ({
      ...drive({
        usage: {
          rounds: 2,
          toolCalls: 5,
          costUsd: 0.1234,
          inputTokens: 900,
          outputTokens: 300,
          startedAt: 0,
          repairRounds: 1,
        },
        metrics: { counters: { 'policy.decision.deny': 2, 'tool.calls': 5 }, timings: {} },
      }),
      taskId: 't1',
      outcome: completed([]),
    }))
    const { io } = await repl(['do it', '/cost', '/exit'], fakeSession({ runOnce }))
    expect(io.stdoutText()).toContain('轮次 2 · 工具调用 5 · tokens 输入 900 / 输出 300 · $0.1234')
    expect(io.stdoutText()).toContain('policy.decision.deny=2')
    expect(io.stdoutText()).not.toContain('tool.calls=5')
  })

  it('/cost 在没有 usage 时说明"无用量记录"', async () => {
    const runOnce = vi.fn(async () => ({
      exitCode: 0,
      durationMs: 1,
      metrics,
      taskId: 't1',
      outcome: completed([]),
    }))
    const { io } = await repl(['do it', '/cost', '/exit'], fakeSession({ runOnce }))
    expect(io.stdoutText()).toContain('(无用量记录)')
  })

  it('/status 从 store 读回最后任务状态；读不到时显示 unknown', async () => {
    const ok = await repl(
      ['do it', '/status', '/exit'],
      fakeSession({ getTask: async () => ({ status: 'completed' }) }),
    )
    expect(ok.io.stdoutText()).toContain('task_1 · completed')

    const missing = await repl(
      ['do it', '/status', '/exit'],
      fakeSession({ getTask: async () => undefined }),
    )
    expect(missing.io.stdoutText()).toContain('task_1 · unknown')
  })

  it('运行中底部输入支持 /status 查看进度，并可排队下一条消息', async () => {
    const { tui, setBusyInput } = fakeTui()
    let resolveFirst: ((value: DriveResult & { taskId: string }) => void) | undefined
    let calls = 0
    const runOnce = vi.fn((_options: unknown): Promise<DriveResult & { taskId: string }> => {
      calls += 1
      if (calls === 1) {
        return new Promise<DriveResult & { taskId: string }>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve({ ...drive(), taskId: 'task_queued', outcome: completed([]) })
    })
    let activeTaskId: string | undefined = 'task_live'
    const session = fakeSession({
      runOnce,
      getTask: async () => ({ status: 'executing' }),
    })
    Object.defineProperty(session, 'activeTaskId', { get: () => activeTaskId })
    const io = createMemoryIo({ isTty: true, answers: ['do work', '/exit'] })
    const runPromise = runRepl({ session, io, mode: 'edit', tui })
    for (let index = 0; index < 50 && setBusyInput.mock.calls.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    const handler = setBusyInput.mock.calls[0]?.[0] as ((line: string) => void) | undefined
    expect(handler).toBeTypeOf('function')
    handler?.('/status')
    await new Promise((resolve) => setTimeout(resolve, 1))
    expect(io.stdoutText()).toContain('task_live')
    expect(io.stdoutText()).toContain('运行中')
    expect(io.stdoutText()).toContain('步骤 1/2')

    handler?.('next prompt')
    expect(io.stdoutText()).toContain('已排队')
    activeTaskId = undefined
    resolveFirst?.({ ...drive(), taskId: 'task_live', outcome: completed([]) })
    await runPromise

    expect(runOnce).toHaveBeenCalledTimes(2)
    expect((runOnce.mock.calls[1]?.[0] as { prompt: string }).prompt).toBe('next prompt')
    expect(setBusyInput).toHaveBeenCalledWith(undefined)
  })

  it('/doctor 输出恰好一个结尾换行（避免连续空行）', async () => {
    const withNewline = await repl(
      ['/doctor', '/exit'],
      fakeSession({ doctorText: async () => 'ok\n' }),
    )
    expect(withNewline.io.stdoutText()).toContain('ok\n')
    const without = await repl(['/doctor', '/exit'], fakeSession({ doctorText: async () => 'ok' }))
    expect(without.io.stdoutText()).toContain('ok\n')
  })
})

describe('cli/repl · /resume', () => {
  it('缺任务 id 给用法', async () => {
    const { io } = await repl(['/resume', '/exit'], fakeSession())
    expect(io.stderrText()).toContain('用法：/resume <任务 id>')
  })

  it('恢复成功进入"就绪"；被审批挡住进入"待审批"', async () => {
    const { tui, setStatus } = fakeTui()
    const resumeTask = vi.fn(async (_id: string, _options: unknown) => drive())
    await repl(['/resume task_9', '/exit'], fakeSession({ resumeTask }), { tui })
    expect(resumeTask.mock.calls[0]?.[0]).toBe('task_9')
    const resumeOptions = resumeTask.mock.calls[0]?.[1] as Record<string, unknown>
    expect(typeof resumeOptions?.['resolveApproval']).toBe('function')
    expect(setStatus).toHaveBeenNthCalledWith(1, '运行中')
    expect(setStatus).toHaveBeenLastCalledWith('就绪')

    const { tui: blockedTui, setStatus: blockedStatus } = fakeTui()
    await repl(
      ['/resume task_9', '/exit'],
      fakeSession({ resumeTask: async () => drive({ exitCode: 2 }) }),
      { tui: blockedTui },
    )
    expect(blockedStatus).toHaveBeenLastCalledWith('待审批')
  })

  it('恢复时缺凭证：保持会话，不抛错', async () => {
    const { io } = await repl(
      ['/resume task_9', '/exit'],
      fakeSession({
        resumeTask: async () => {
          throw new AppError('MODEL_AUTH_FAILED', '缺少凭证', {
            details: { reason: 'missing_credentials' },
          })
        },
      }),
    )
    expect(io.stderrText()).toContain('缺少凭证')
  })
})

describe('cli/repl · /paste 多行输入', () => {
  it('逐行收集，单独一个 . 结束并作为一条需求发送', async () => {
    const runOnce = vi.fn(async () => ({ ...drive(), taskId: 't', outcome: completed([]) }))
    await repl(['/paste', '第一行', '', '第三行', '.', '/exit'], fakeSession({ runOnce }))
    expect(runOnce).toHaveBeenCalledWith(expect.objectContaining({ prompt: '第一行\n\n第三行' }))
  })

  it('/cancel 放弃本次输入，不创建任务', async () => {
    const runOnce = vi.fn()
    const { io } = await repl(['/paste', '半句话', '/cancel', '/exit'], fakeSession({ runOnce }))
    expect(runOnce).not.toHaveBeenCalled()
    expect(io.stdoutText()).toContain('已取消多行输入。')
  })

  it('全空的多行内容不发送', async () => {
    const runOnce = vi.fn()
    await repl(['/paste', '   ', '.', '/exit'], fakeSession({ runOnce }))
    expect(runOnce).not.toHaveBeenCalled()
  })
})

describe('cli/repl · 任务结果分流', () => {
  it('成功任务更新 last，供 /files /cost /status 读取', async () => {
    const runOnce = vi.fn(async () => ({
      ...drive(),
      taskId: 'task_ok',
      outcome: completed(['x.ts']),
    }))
    const { tui, setStatus } = fakeTui()
    const { io } = await repl(['do it', '/files', '/exit'], fakeSession({ runOnce }), { tui })
    expect(io.stdoutText()).toContain('x.ts')
    expect(setStatus).toHaveBeenLastCalledWith('就绪')
  })

  it('终态结论由渲染器输出，行式 REPL 不再追加第二条结论（OUT-WORD-8）', async () => {
    const blocked = await repl(
      ['do it', '/exit'],
      fakeSession({
        runOnce: async () => ({ ...drive({ exitCode: 2 }), taskId: 't', outcome: completed([]) }),
      }),
    )
    expect(blocked.io.stderrText()).not.toContain('任务被中断或卡在审批上')
    expect(blocked.io.stderrText()).not.toContain('/resume 继续')

    const failed = await repl(
      ['do it', '/exit'],
      fakeSession({
        runOnce: async () => ({ ...drive({ exitCode: 1 }), taskId: 't', outcome: completed([]) }),
      }),
    )
    expect(failed.io.stderrText()).not.toContain('任务未成功完成')
    expect(failed.io.stderrText()).not.toContain('退出码 1')
  })

  it('缺凭证（非 missing_credentials）额外提示 401/403 的常见原因', async () => {
    const { io } = await repl(
      ['do it', '/exit'],
      fakeSession({
        runOnce: async () => {
          throw new AppError('MODEL_AUTH_FAILED', 'HTTP 401 unauthorized', {
            details: { reason: 'invalid_key' },
          })
        },
      }),
    )
    expect(io.stderrText()).toContain('HTTP 401 unauthorized')
    expect(io.stderrText()).toContain('401/403 通常是 Key 无效或无权限')
  })

  it('缺模型名被识别为"还没开始"，不打印任务失败', async () => {
    const { tui, setStatus } = fakeTui()
    const { io } = await repl(
      ['do it', '/exit'],
      fakeSession({
        runOnce: async () => {
          throw new AppError('INVALID_INPUT', '未指定模型', {
            details: { reason: 'missing_model' },
          })
        },
      }),
      { tui },
    )
    expect(io.stderrText()).toContain('未指定模型')
    expect(setStatus).toHaveBeenCalledWith('未指定模型')
    expect(io.stderrText()).not.toContain('任务未成功完成')
  })

  it('既不是缺凭证也不是缺模型的错误必须冒泡，不能被 REPL 当成"未就绪"吞掉', async () => {
    await expect(
      repl(
        ['do it'],
        fakeSession({
          runOnce: async () => {
            throw new AppError('INTERNAL_ERROR', 'store corrupted')
          },
        }),
      ),
    ).rejects.toThrow('store corrupted')
  })
})
