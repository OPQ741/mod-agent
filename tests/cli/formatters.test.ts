/**
 * CLI 错误 / 验证文案与事件载荷读取的纯函数单测。
 *
 * 这些函数直接决定终端上给用户看的主句与下一步建议，每个分支对应一类真实故障，
 * 所以按错误码逐条钉住输出；不涉及 I/O。
 */

import { describe, expect, it } from 'vitest'

import {
  formatApprovalReason,
  formatTaskFailure,
  formatToolFailure,
} from '../../src/cli/ui/output/formatters/error'
import {
  validationCheckLabel,
  validationStatusLabel,
} from '../../src/cli/ui/output/formatters/validation'
import { payloadOf } from '../../src/cli/ui/output/event-view'
import type { TaskEvent } from '../../src/shared/contracts'

describe('cli/ui/output/formatters/error: formatToolFailure', () => {
  it('INVALID_INPUT 对计划工具的固定错误给出可操作提示', () => {
    expect(
      formatToolFailure(
        'INVALID_INPUT',
        'Not in plan mode and this task has no plan yet. Call plan.enter_plan_mode first.',
      ),
    ).toBe('当前不在计划模式，也还没有已提交的计划；请先调用 plan.enter_plan_mode 再提交')
    expect(formatToolFailure('INVALID_INPUT', 'Duplicate step id: step_1')).toBe(
      '计划步骤 id 重复：Duplicate step id: step_1',
    )
    expect(formatToolFailure('INVALID_INPUT', 'step b depends on unknown step x')).toBe(
      '计划步骤依赖了不存在的 id：step b depends on unknown step x',
    )
    expect(formatToolFailure('INVALID_INPUT', 'Dependency cycle: a -> b -> a')).toBe(
      '计划步骤依赖成环：Dependency cycle: a -> b -> a',
    )
  })

  it('INVALID_INPUT 其它消息列出参数问题；空消息给通用提示', () => {
    expect(formatToolFailure('INVALID_INPUT', '  path   must be   string  ')).toBe(
      '参数不合法：path must be string',
    )
    expect(formatToolFailure('INVALID_INPUT')).toBe('参数不合法，请检查工具调用参数')
    expect(formatToolFailure('INVALID_INPUT', '   ')).toBe('参数不合法，请检查工具调用参数')
  })

  it('READ_BEFORE_EDIT 区分文件不存在与尚未读取', () => {
    expect(formatToolFailure('READ_BEFORE_EDIT', 'File not found: src/a.ts')).toBe(
      '文件不存在：修改已有文件前要先读它；新建文件请用 repo.write_file',
    )
    expect(formatToolFailure('READ_BEFORE_EDIT', 'must read before edit')).toBe(
      '修改前需先读取该文件：先用 repo.read_file 读取当前内容，再重试编辑',
    )
  })

  it('编辑类错误码逐条映射', () => {
    expect(formatToolFailure('MTIME_CHANGED')).toBe(
      '文件在你读取后已被外部改动，需要重新读取后再编辑',
    )
    expect(formatToolFailure('EDIT_NOT_FOUND')).toBe(
      '要替换的原文不存在，文件未改动；请重新阅读文件后重试',
    )
    expect(formatToolFailure('EDIT_NOT_UNIQUE')).toBe(
      '要替换的原文匹配到多处，请补充上下文使其唯一，或显式允许多处替换',
    )
    expect(formatToolFailure('PATCH_CONFLICT', 'file already exists')).toBe(
      '目标文件已存在；覆盖需显式传 overwrite:true，或改用 repo.edit_file',
    )
    expect(formatToolFailure('PATCH_CONFLICT', 'content mismatch')).toBe(
      '文件内容与预期不一致，本次未写入',
    )
    expect(formatToolFailure('PATCH_CONFLICT')).toBe('文件内容与预期不一致，本次未写入')
  })

  it('工具与权限类错误码映射到固定文案', () => {
    expect(formatToolFailure('FILE_TOO_LARGE')).toBe('文件超过大小限制')
    expect(formatToolFailure('PATH_POLICY_VIOLATION')).toBe(
      '路径不在允许写入的工作区内，已拒绝执行',
    )
    expect(formatToolFailure('TOOL_SCHEMA_INVALID', ' missing field: path ')).toBe(
      '工具参数不符合要求：missing field: path',
    )
    expect(formatToolFailure('TOOL_SCHEMA_INVALID')).toBe('工具参数不符合要求')
    expect(formatToolFailure('TOOL_NOT_FOUND')).toBe(
      '工具不可用或尚未启用；可先用 tool_search 激活',
    )
    expect(formatToolFailure('TOOL_PERMISSION_DENIED')).toBe('权限策略拒绝了这次操作')
    expect(formatToolFailure('DENIAL_LIMIT_REACHED')).toBe('权限策略拒绝了这次操作')
    expect(formatToolFailure('TOOL_TIMEOUT')).toBe('执行超时')
    expect(formatToolFailure('TOOL_CANCELLED')).toBe('执行已取消')
    expect(formatToolFailure('COMMAND_EXIT_NONZERO')).toBe('命令退出码非 0，执行失败')
    expect(formatToolFailure('MCP_TIMEOUT')).toBe('外部工具服务连接失败或超时')
    expect(formatToolFailure('MCP_CONNECT_FAILED')).toBe('外部工具服务连接失败或超时')
  })

  it('未知 / 缺失错误码时回落到消息本身或带错误码的兜底句，并折叠空白、截断长文本', () => {
    expect(formatToolFailure('SOME_UNKNOWN_CODE', 'direct   message')).toBe('direct message')
    expect(formatToolFailure('SOME_UNKNOWN_CODE')).toBe('执行失败（SOME_UNKNOWN_CODE）')
    expect(formatToolFailure(undefined, 'raw failure')).toBe('raw failure')
    expect(formatToolFailure(undefined)).toBe('执行失败')
    const long = 'x'.repeat(130)
    expect(formatToolFailure('SOME_UNKNOWN_CODE', long)).toBe(`${'x'.repeat(119)}…`)
    expect(formatToolFailure('INVALID_INPUT', long)).toBe(`参数不合法：${'x'.repeat(119)}…`)
  })
})

describe('cli/ui/output/formatters/error: formatTaskFailure', () => {
  it('BUDGET_EXCEEDED 解析出维度与用量，未知维度保留原键名', () => {
    expect(
      formatTaskFailure('BUDGET_EXCEEDED', 'Budget exceeded on toolCalls: used 30, limit 20'),
    ).toBe('工具调用次数已达上限（已用 30，上限 20）；调高预算后可用 /resume 继续')
    expect(formatTaskFailure('BUDGET_EXCEEDED', 'Budget exceeded on rounds: used 5, limit 3')).toBe(
      '轮次已达上限（已用 5，上限 3）；调高预算后可用 /resume 继续',
    )
    expect(
      formatTaskFailure('BUDGET_EXCEEDED', 'Budget exceeded on costUsd: used $0.5, limit $0.2'),
    ).toBe('费用已达上限（已用 $0.5，上限 $0.2）；调高预算后可用 /resume 继续')
    expect(
      formatTaskFailure('BUDGET_EXCEEDED', 'Budget exceeded on wallClockMs: used 6000, limit 3000'),
    ).toBe('运行时长已达上限（已用 6000，上限 3000）；调高预算后可用 /resume 继续')
    expect(
      formatTaskFailure('BUDGET_EXCEEDED', 'Budget exceeded on inputTokens: used 1000, limit 500'),
    ).toBe('输入 token已达上限（已用 1000，上限 500）；调高预算后可用 /resume 继续')
    expect(
      formatTaskFailure('BUDGET_EXCEEDED', 'Budget exceeded on customKey: used 1, limit 0'),
    ).toBe('customKey已达上限（已用 1，上限 0）；调高预算后可用 /resume 继续')
  })

  it('BUDGET_EXCEEDED 消息格式不匹配时退回通用预算说明', () => {
    expect(formatTaskFailure('BUDGET_EXCEEDED', 'something else')).toBe(
      '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续',
    )
    expect(formatTaskFailure('BUDGET_EXCEEDED')).toBe(
      '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续',
    )
  })

  it('模型类错误码按消息有无给出主句', () => {
    expect(formatTaskFailure('MODEL_AUTH_FAILED')).toBe(
      '模型鉴权失败：检查 API Key 与后端配置后重试',
    )
    expect(formatTaskFailure('MODEL_RATE_LIMIT')).toBe('模型请求被限流：稍后重试或降低请求频率')
    expect(formatTaskFailure('MODEL_TIMEOUT')).toBe('模型响应超时：检查网络或代理后重试')
    expect(formatTaskFailure('MODEL_NETWORK', 'connection reset')).toBe(
      '模型网络请求失败：connection reset',
    )
    expect(formatTaskFailure('MODEL_NETWORK')).toBe('模型网络请求失败：检查网络或代理后重试')
    expect(formatTaskFailure('MODEL_EXHAUSTED')).toBe(
      '模型多次重试仍然失败：检查服务状态与网络后重试',
    )
    expect(formatTaskFailure('MODEL_BAD_REQUEST', 'invalid parameter')).toBe(
      '模型拒绝了请求：invalid parameter',
    )
    expect(formatTaskFailure('MODEL_BAD_REQUEST')).toBe('模型拒绝了请求参数')
    expect(formatTaskFailure('MODEL_INVALID_OUTPUT', 'bad json')).toBe(
      '模型返回内容无法解析：bad json',
    )
    expect(formatTaskFailure('MODEL_INVALID_OUTPUT')).toBe('模型返回内容无法解析')
  })

  it('循环与工具类错误码映射', () => {
    expect(formatTaskFailure('NO_PROGRESS')).toBe(
      '多轮执行没有产生新进展：任务已停止，请缩小范围或补充信息后用 /resume 继续',
    )
    expect(formatTaskFailure('TEST_FAILED')).toBe(
      '回归测试未通过且修复轮次已用尽：查看下方验证结果，修复后可用 /resume 继续',
    )
    expect(formatTaskFailure('CHANGE_SCOPE_EXCEEDED')).toBe(
      '改动超出允许范围，任务已停止：请缩小任务范围后重试',
    )
    expect(formatTaskFailure('TOOL_FAILED', 'spawn ENOENT')).toBe('工具执行异常：spawn ENOENT')
    expect(formatTaskFailure('TOOL_FAILED')).toBe('工具执行异常，任务已停止')
  })

  it('无错误码 / 未知错误码的回落：Budget exhausted 英文句、原消息、兜底句', () => {
    expect(formatTaskFailure(undefined, 'Budget exhausted for this task')).toBe(
      '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续',
    )
    expect(formatTaskFailure(undefined, 'plain   failure')).toBe('plain failure')
    expect(formatTaskFailure(undefined)).toBe('执行失败')
    expect(formatTaskFailure('SOME_UNKNOWN')).toBe('执行失败（SOME_UNKNOWN）')
    expect(formatTaskFailure('SOME_UNKNOWN', 'detail')).toBe('detail')
    const long = 'y'.repeat(130)
    expect(formatTaskFailure('MODEL_NETWORK', long)).toBe(`模型网络请求失败：${'y'.repeat(119)}…`)
    expect(formatTaskFailure(undefined, long)).toBe(`${'y'.repeat(119)}…`)
  })
})

describe('cli/ui/output/formatters/error: formatApprovalReason', () => {
  it('空原因返回“未说明”', () => {
    expect(formatApprovalReason(undefined)).toBe('未说明')
    expect(formatApprovalReason('')).toBe('未说明')
    expect(formatApprovalReason('   ')).toBe('未说明')
  })

  it('已知策略模板翻译成中文，匹配大小写不敏感', () => {
    expect(formatApprovalReason('Default mode requires interactive confirmation')).toBe(
      '默认权限档位下，这项操作需要你确认',
    )
    expect(formatApprovalReason('default mode requires interactive confirmation')).toBe(
      '默认权限档位下，这项操作需要你确认',
    )
    expect(
      formatApprovalReason('Auto-mode classifier is unsure; falling back to confirmation'),
    ).toBe('自动判定没有把握，需要你确认')
    expect(
      formatApprovalReason('acceptEdits mode still asks for commands and external effects'),
    ).toBe('acceptEdits 档位下，命令和外部副作用仍需确认')
  })

  it('显式 ask 规则提取规则内容，未知原因原样（去首尾空白）返回', () => {
    expect(formatApprovalReason('Explicit ask rule: command:rm -rf')).toBe(
      '命中要求确认的规则：command:rm -rf',
    )
    expect(formatApprovalReason('  custom policy reason  ')).toBe('custom policy reason')
  })
})

describe('cli/ui/output/formatters/validation', () => {
  it('validationStatusLabel 覆盖全部状态', () => {
    expect(validationStatusLabel('passed')).toBe('通过')
    expect(validationStatusLabel('failed')).toBe('未通过')
    expect(validationStatusLabel('partial')).toBe('部分完成')
    expect(validationStatusLabel('not_run')).toBe('未执行')
  })

  it('validationCheckLabel 识别常见别名并保留未知 id 原文', () => {
    expect(validationCheckLabel('typecheck')).toBe('类型检查')
    expect(validationCheckLabel('type-check')).toBe('类型检查')
    expect(validationCheckLabel('types')).toBe('类型检查')
    expect(validationCheckLabel('  TYPECHECK ')).toBe('类型检查')
    expect(validationCheckLabel('lint')).toBe('Lint')
    expect(validationCheckLabel('eslint')).toBe('Lint')
    expect(validationCheckLabel('test')).toBe('单元测试')
    expect(validationCheckLabel('tests')).toBe('单元测试')
    expect(validationCheckLabel('unit-test')).toBe('单元测试')
    expect(validationCheckLabel('unit-tests')).toBe('单元测试')
    expect(validationCheckLabel('unit')).toBe('单元测试')
    expect(validationCheckLabel('build')).toBe('构建')
    expect(validationCheckLabel('format')).toBe('格式检查')
    expect(validationCheckLabel('prettier')).toBe('格式检查')
    expect(validationCheckLabel('custom-check')).toBe('custom-check')
    expect(validationCheckLabel('  Custom  ')).toBe('  Custom  ')
  })
})

describe('cli/ui/event-view: payloadOf', () => {
  it('类型匹配时返回原始 payload 引用', () => {
    const payload = { callId: 'call_1', tool: 'glob' }
    const event = {
      eventId: 't:1',
      taskId: 't',
      seq: 1,
      type: 'tool.started',
      timestamp: new Date().toISOString(),
      payload,
      parentCallId: null,
    } as TaskEvent

    expect(payloadOf(event, 'tool.started')).toBe(payload)
  })

  it('事件类型不匹配时直接抛错，避免读到别的事件的载荷', () => {
    const event = {
      eventId: 't:1',
      taskId: 't',
      seq: 1,
      type: 'tool.started',
      timestamp: new Date().toISOString(),
      payload: { callId: 'call_1', tool: 'glob' },
      parentCallId: null,
    } as TaskEvent

    expect(() => payloadOf(event, 'task.completed')).toThrow(
      'event payload mismatch: expected task.completed, got tool.started',
    )
  })
})
