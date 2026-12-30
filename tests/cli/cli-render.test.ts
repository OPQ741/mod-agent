/**
 * CLI 渲染层（`src/cli/render.ts`）的逐分支回归。
 *
 * 这一层是"事件流 → 人 / 脚本可读输出"的唯一出口，三条约束必须被用例钉住：
 * 1. 19 种事件类型每一种都要有稳定文案，新增事件不能悄悄落到 default 分支；
 * 2. `task.warning` 的 9 种 reason 各自读自己的字段，不能只打印一个 JSON；
 * 3. `json` 返回体在"没有 outcome"时不能伪装成成功（is_error 必须为 true）。
 *
 * 之前这些分支只靠端到端用例间接覆盖，出错时只能看到"输出少了一行"，
 * 定位不到是哪条分支。这里改成纯函数直测。
 */

import { describe, expect, it } from 'vitest'

import {
  buildJsonResult,
  parseOutputFormat,
  renderEventText,
  renderFinalText,
  type JsonResult,
} from '../../src/cli/ui/output/render'
import type {
  TaskEvent,
  TaskEventPayloads,
  TaskEventType,
  ValidationReport,
} from '../../src/shared/contracts'
import type { LoopOutcome } from '../../src/runtime/loop/index'
import type { BudgetUsage } from '../../src/shared/contracts'

function evt<K extends TaskEventType>(type: K, payload: TaskEventPayloads[K]): TaskEvent {
  return {
    eventId: 'evt_1',
    taskId: 'task_1',
    seq: 1,
    type,
    timestamp: '2026-12-12T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

/** default 分支与"未知 reason"要用不满足契约的输入，显式绕开类型只是为了测兜底。 */
function rawEvt(type: string, payload: unknown): TaskEvent {
  return {
    eventId: 'evt_1',
    taskId: 'task_1',
    seq: 1,
    type,
    timestamp: '2026-12-12T00:00:00.000Z',
    payload,
    parentCallId: null,
  }
}

function usage(overrides: Partial<BudgetUsage> = {}): BudgetUsage {
  return {
    rounds: 2,
    toolCalls: 3,
    costUsd: 0.0123,
    inputTokens: 1000,
    outputTokens: 500,
    startedAt: 0,
    repairRounds: 0,
    ...overrides,
  }
}

const validation: ValidationReport = {
  status: 'failed',
  checks: [
    {
      id: 'typecheck',
      command: ['npm', 'run', 'typecheck'],
      status: 'failed',
      exitCode: 2,
      summary: 'TS2345',
    },
    { id: 'lint', command: ['npm', 'run', 'lint'], status: 'passed', summary: 'clean' },
  ],
  acceptance: [],
}

describe('cli/render · parseOutputFormat', () => {
  it('只接受三种格式，其余（含大小写变体）一律抛错', () => {
    expect(parseOutputFormat(undefined)).toBe('text')
    expect(parseOutputFormat('text')).toBe('text')
    expect(parseOutputFormat('json')).toBe('json')
    expect(parseOutputFormat('stream-json')).toBe('stream-json')
    expect(() => parseOutputFormat('JSON')).toThrow('Unsupported --output-format: JSON')
    expect(() => parseOutputFormat('')).toThrow('Expected text | json | stream-json')
  })
})

describe('cli/render · 每类事件都有人读文案', () => {
  it('task.status_changed：行式默认只输出节点状态中文标签，中间态不占行（OUT-WORD-2）', () => {
    // 中间态（executing / planning / completed …）由模型行、工具行与 final 表达，不单独出行。
    expect(renderEventText(evt('task.status_changed', { from: 'queued', to: 'executing' }))).toBe(
      undefined,
    )
    expect(
      renderEventText(
        evt('task.status_changed', { from: null, to: 'completed', subtype: 'success' }),
      ),
    ).toBeUndefined()
    expect(renderEventText(evt('task.status_changed', { to: 'planning' }))).toBeUndefined()

    // 节点状态：中文标签直接成行。
    expect(
      renderEventText(evt('task.status_changed', { from: 'executing', to: 'awaiting_approval' })),
    ).toBe('等待审批')
    expect(renderEventText(evt('task.status_changed', { from: 'queued', to: 'queued' }))).toBe(
      '排队中',
    )
    expect(renderEventText(evt('task.status_changed', { from: 'executing', to: 'paused' }))).toBe(
      '已暂停',
    )
    expect(renderEventText(evt('task.status_changed', { from: 'paused', to: 'cancelling' }))).toBe(
      '取消中',
    )
    expect(renderEventText(evt('task.status_changed', { from: 'paused', to: 'expired' }))).toBe(
      '已过期',
    )
  })

  it('tool.started / tool.completed：耗时、截断、错误码都可选', () => {
    expect(
      renderEventText(evt('tool.started', { callId: 'c1', tool: 'repo.read_file', risk: 'read' })),
    ).toBe('[工具] repo.read_file 开始')

    expect(
      renderEventText(
        evt('tool.completed', {
          callId: 'c1',
          tool: 'repo.read_file',
          status: 'succeeded',
          durationMs: 42,
          truncated: true,
        }),
      ),
    ).toBe('[工具] repo.read_file succeeded · 42ms · 已截断')
    expect(
      renderEventText(
        evt('tool.completed', {
          callId: 'c1',
          tool: 'command.run',
          status: 'failed',
          durationMs: 0,
          truncated: false,
          errorCode: 'COMMAND_EXIT_NONZERO',
        }),
      ),
    ).toBe('[工具] command.run failed · COMMAND_EXIT_NONZERO')
  })

  it('审批三态：required / decided / expired', () => {
    expect(
      renderEventText(
        evt('approval.required', {
          approvalId: 'apr_1',
          tool: 'command.run',
          parameterHash: 'h',
          reason: '写文件',
          expiresAt: '2026-12-18T12:00:00.000Z',
        }),
      ),
    ).toBe('[审批] command.run 需要批准：写文件')
    expect(
      renderEventText(
        evt('approval.decided', {
          approvalId: 'apr_1',
          tool: 'command.run',
          parameterHash: 'h',
          decision: 'denied',
          by: 'user',
        }),
      ),
    ).toBe('[审批] denied · command.run · by user')
    expect(
      renderEventText(
        evt('approval.expired', {
          approvalId: 'apr_1',
          tool: 'command.run',
          expiresAt: '2026-12-12T00:10:00.000Z',
        }),
      ),
    ).toBe('[审批] 已过期 · command.run · 截止 2026-12-12T00:10:00.000Z')
  })

  it('文件、验证、检查点事件', () => {
    expect(renderEventText(evt('file.changed', { path: 'src/a.ts' }))).toBe('[改动] src/a.ts')
    // 带统计时只多一段 +N/-M；diff 正文不进 text 格式（脚本按行解析会被冲垮）
    expect(
      renderEventText(
        evt('file.changed', { path: 'src/a.ts', additions: 2, deletions: 1, diff: '+x' }),
      ),
    ).toBe('[改动] src/a.ts · +2/-1')
    expect(renderEventText(evt('validation.started', { checks: ['typecheck', 'test'] }))).toBe(
      '[验证] 开始：typecheck, test',
    )
    expect(renderEventText(evt('validation.completed', { status: 'passed', checks: 2 }))).toBe(
      '[验证] passed',
    )
    expect(renderEventText(evt('checkpoint.created', { checkpointId: 'cp_1', version: 3 }))).toBe(
      '[检查点] v3',
    )
  })

  it('计划事件区分"提交"与"修订"，路径可选', () => {
    expect(
      renderEventText(
        evt('task.plan_ready', {
          revision: 1,
          steps: 3,
          done: 0,
          blocked: 0,
          plan: {},
          planFilePath: '.mod/plans/t1.md',
        }),
      ),
    ).toBe('[计划] 已提交 3 个步骤 · .mod/plans/t1.md')
    expect(
      renderEventText(
        evt('task.plan_updated', {
          revision: 2,
          steps: 3,
          done: 1,
          blocked: 0,
          plan: {},
          planFilePath: null,
        }),
      ),
    ).toBe('[计划] v2 已更新 · 1/3 完成')
  })

  it('失败与取消：取消原因为空时给兜底文案', () => {
    expect(renderEventText(evt('task.failed', { code: 'TEST_FAILED', message: '2 failed' }))).toBe(
      '[失败] TEST_FAILED：2 failed',
    )
    expect(renderEventText(evt('task.cancelled', { reason: '' }))).toBe('[取消] 已取消')
    expect(renderEventText(evt('task.cancelled', { reason: '用户按了 Ctrl-C' }))).toBe(
      '[取消] 用户按了 Ctrl-C',
    )
  })

  it('retry.api 读的是 retryDelayMs（历史 bug：曾经读不存在的 delayMs）', () => {
    expect(
      renderEventText(
        evt('retry.api', {
          attempt: 2,
          maxRetries: 3,
          retryDelayMs: 1500,
          error: '429',
        }),
      ),
    ).toBe('[重试] 第 2/3 次 · 等待 1500ms · 429')
  })

  it('高频噪声事件刻意不占一行', () => {
    expect(
      renderEventText(
        evt('tool.progress', { callId: 'c1', tool: 'command.run', stream: 'stdout', text: 'line' }),
      ),
    ).toBeUndefined()
    expect(renderEventText(evt('agent.message_delta', { turn: 1, text: 'hello' }))).toBeUndefined()
    expect(
      renderEventText(
        evt('task.completed', {
          subtype: 'success',
          validationStatus: 'passed',
          changedFiles: ['a.ts'],
          turns: 1,
          permissionDenials: [],
        }),
      ),
    ).toBeUndefined()
  })

  it('未知事件类型走 default，仍输出类型与载荷', () => {
    expect(renderEventText(rawEvt('mcp.server.notice', { server: 'fs' }))).toBe(
      '[mcp.server.notice] {"server":"fs"}',
    )
  })

  it('default 分支对不可序列化的载荷降级为 String()，不抛错', () => {
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    expect(renderEventText(rawEvt('vendor.custom', circular))).toBe(
      '[vendor.custom] [object Object]',
    )
  })
})

describe('cli/render · task.warning 的每种 reason', () => {
  const warning = (payload: unknown): string | undefined =>
    renderEventText(rawEvt('task.warning', payload))

  it('上下文压缩：带上前后 token 与折叠条数', () => {
    expect(
      warning({
        reason: 'context_compacted',
        beforeTokens: 9000,
        afterTokens: 3000,
        folded: 12,
        summarized: true,
      }),
    ).toBe('[警告] 上下文已压缩：9000 → 3000 tokens（折叠 12 条）')
  })

  it('进度守卫：两种 reason 同一句人话', () => {
    expect(warning({ reason: 'no_progress', diagnosis: 'same diff' })).toBe(
      '[警告] 进度守卫触发：连续动作没有产生新进展',
    )
    expect(warning({ reason: 'no_progress_compressed', diagnosis: 'same diff' })).toBe(
      '[警告] 进度守卫触发：连续动作没有产生新进展',
    )
  })

  it('澄清、取消、控制请求被忽略', () => {
    expect(warning({ reason: 'clarification_required', question: '用哪个目录？' })).toBe(
      '[警告] 模型提问：用哪个目录？',
    )
    expect(warning({ reason: 'cancelled', message: '用户取消' })).toBe('[警告] 用户取消')
    expect(warning({ reason: 'pause_ignored', status: 'executing', detail: '调用不可中断' })).toBe(
      '[警告] 控制请求被忽略（调用不可中断）',
    )
    expect(warning({ reason: 'cancel_ignored', status: 'executing', detail: '正在落盘' })).toBe(
      '[警告] 控制请求被忽略（正在落盘）',
    )
  })

  it('截断、断流、拒绝上限、验证失败：带次数与恢复额度', () => {
    expect(warning({ reason: 'output_truncated', attempt: 2, limit: 3 })).toBe(
      '[警告] 模型输出被截断（第 2/3 次续写）',
    )
    expect(
      warning({
        reason: 'stream_interrupted',
        message: 'ECONNRESET',
        recoveredToolCalls: 2,
        recoveriesLeft: 1,
      }),
    ).toBe('[警告] 流式输出中断：ECONNRESET（已恢复 2 个工具调用，剩余 1 次）')
    expect(warning({ reason: 'denial_limit_reached', message: 'm', denials: 5 })).toBe(
      '[警告] 审批拒绝次数达到上限（5）',
    )
    expect(
      warning({ reason: 'validation_failed', attempt: 1, limit: 3, diagnosis: 'TS2345' }),
    ).toBe('[警告] 验证未通过（第 1/3 轮修复）')
  })

  it('未知 reason 不吞掉载荷：退回 JSON', () => {
    expect(warning({ reason: 'brand_new_reason', extra: 1 })).toBe(
      '[警告] {"reason":"brand_new_reason","extra":1}',
    )
  })
})

describe('cli/render · buildJsonResult', () => {
  it('没有 outcome：is_error=true、subtype 明确、用量归零', () => {
    const result = buildJsonResult({
      taskId: 't1',
      durationMs: 5,
      metrics: { counters: {}, timings: {} },
    })
    expect(result).toMatchObject<Partial<JsonResult>>({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      task_id: 't1',
      result: '',
      num_turns: 0,
      total_cost_usd: 0,
      changed_files: [],
      permission_denials: [],
      duration_ms: 5,
    })
    expect(result.usage).toMatchObject({ rounds: 0, toolCalls: 0, costUsd: 0 })
    expect(result.validation).toBeUndefined()
    expect(result.pending_approval).toBeUndefined()
  })

  it('成功交付：把 outcome 与 usage 映射成 snake_case 字段，成本保留 6 位', () => {
    const outcome: LoopOutcome = {
      status: 'completed',
      subtype: 'success',
      summary: 'done',
      turns: 4,
      permissionDenials: [{ toolName: 'repo.write_file', reason: 'denied' }],
      validation,
      changedFiles: ['a.ts', 'b.ts'],
    }
    const result = buildJsonResult({
      taskId: 't1',
      outcome,
      durationMs: 1000,
      usage: usage({ costUsd: 0.123456789 }),
      metrics: { counters: { 'policy.decision.allow': 2 }, timings: {} },
    })
    expect(result).toMatchObject({
      is_error: false,
      subtype: 'success',
      result: 'done',
      num_turns: 4,
      changed_files: ['a.ts', 'b.ts'],
      permission_denials: [{ toolName: 'repo.write_file', reason: 'denied' }],
      total_cost_usd: 0.123457,
      validation,
      metrics: { counters: { 'policy.decision.allow': 2 }, timings: {} },
    })
    expect(result.pending_approval).toBeUndefined()
  })

  it('被审批挡住时带 pending_approval，且 num_turns 回落到 usage.rounds', () => {
    const result = buildJsonResult({
      taskId: 't1',
      outcome: {
        status: 'awaiting_approval',
        subtype: 'approval_required',
        turns: 0,
        permissionDenials: [],
        changedFiles: [],
      },
      durationMs: 10,
      usage: usage({ rounds: 3 }),
      metrics: { counters: {}, timings: {} },
      pendingApproval: {
        approvalId: 'apr_1',
        tool: 'command.run',
        parameterHash: 'h',
        reason: '需要写工作区外文件',
      },
    })
    expect(result.pending_approval?.approvalId).toBe('apr_1')
    // outcome.turns 显式为 0 时仍然是 0（这里验证 ?? 而不是 || 的语义）
    expect(result.num_turns).toBe(0)
    expect(result.is_error).toBe(true)
  })
})

describe('cli/render · renderFinalText', () => {
  it('没有任何结果时仍给出“未修改文件”，不编造其它内容', () => {
    expect(renderFinalText({ durationMs: 3 })).toBe('未修改文件')
  })

  it('完整摘要：正文、改动、验证、拒绝与审批（用量脚注不在 stdout 结果块里）', () => {
    const text = renderFinalText({
      taskId: 'task_1',
      outcome: {
        status: 'completed',
        subtype: 'success',
        summary: '修好了 add',
        turns: 2,
        permissionDenials: [{ toolName: 'repo.write_file', reason: 'no tty' }],
        validation,
        changedFiles: ['src/math.js', 'test/math.test.js'],
      },
      durationMs: 1234,
      usage: usage(),
      pendingApproval: {
        approvalId: 'apr_9',
        tool: 'command.run',
        parameterHash: 'h',
        reason: 'r',
      },
    })
    expect(text).toContain('修好了 add')
    expect(text).toContain('修改文件（2 个）：')
    expect(text).toContain('  - src/math.js')
    expect(text).toContain('验证结果：未通过')
    expect(text).toContain('  ✗ 类型检查 · 未通过（退出码 2） · TS2345')
    expect(text).toContain('  ✓ Lint · 通过')
    expect(text).not.toContain('Lint · 通过（退出码')
    expect(text).toContain('被拒绝的动作：')
    expect(text).toContain('  - repo.write_file：no tty')
    expect(text).toContain('⏸ 等待审批：运行命令（apr_9）')
    expect(text).toContain('下一步：在交互终端运行 mod --resume task_1 批准后继续')
    // 用量统计行按 OUT-CHANNEL-2 迁到 stderr，stdout 结果块不再拼 `轮次 … / tokens …`。
    expect(text).not.toContain('轮次 2')
    expect(text).not.toContain('tokens')
  })

  it('omitSummary：正文已流式输出过，不再复读', () => {
    const text = renderFinalText({
      outcome: {
        status: 'completed',
        subtype: 'success',
        summary: '重复正文',
        turns: 1,
        permissionDenials: [],
        changedFiles: [],
      },
      durationMs: 1,
      omitSummary: true,
    })
    expect(text).toBe('未修改文件')
    expect(text).not.toContain('重复正文')
  })

  it('plan 模式无改动写明 plan 模式；没有验证报告时既不假装通过、也不打印空的验证段', () => {
    const planText = renderFinalText({
      outcome: {
        status: 'completed',
        subtype: 'success',
        turns: 1,
        permissionDenials: [],
        changedFiles: [],
      },
      durationMs: 1,
      mode: 'plan',
    })
    expect(planText).toBe('未修改文件（plan 模式）')

    const text = renderFinalText({
      outcome: {
        status: 'completed',
        subtype: 'success',
        turns: 1,
        permissionDenials: [],
        changedFiles: ['only.ts'],
      },
      durationMs: 1,
    })
    expect(text).toContain('  - only.ts')
    expect(text).not.toContain('验证结果')
  })
})
