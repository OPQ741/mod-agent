/**
 * 显示项 → 行式文本（视图层，CLI 输出规范 §2.2 / §5.5）。
 *
 * P2 阶段的行式文案与流归属与改造前逐字一致（旧 presenter 与 `renderFinalText` 的输出），
 * 保证用户可见输出零变化；P3–P6 再按规范 §6 的矩阵切换成中文词表与通道。
 * 视图只读 `DisplayItem` 的字段做排版，不判断业务语义，也不按 `event.type` 分支。
 */

import type { TaskEvent, ValidationReport } from '../../../shared/contracts'
import type { PendingApproval } from '../../../runtime/driver'
import type { BudgetUsage } from '../../../shared/contracts'
import { formatToolFailure } from '../formatters/error'
import { formatUsageTokens } from '../formatters/tokens'
import { formatUsageSummary } from '../formatters/usage'
import { validationStatusLabel } from '../formatters/validation'
import { initialPresentationState, projectEvent } from './project'
import type { DisplayItem, ProjectionContext, RenderedLine } from './types'

const SINGLE_EVENT_CONTEXT: ProjectionContext = { mode: 'edit', verbose: false }

function errLine(text: string): RenderedLine {
  return { stream: 'err', text: `${text}\n` }
}

/** 终态结果块的行格式化输入（与 `FinalSummaryView` 同字段的子集）。 */
export interface FinalTextInput {
  summary?: string
  omitSummary: boolean
  changedFiles: readonly string[]
  validation?: ValidationReport
  permissionDenials: readonly { toolName: string; reason: string }[]
  pendingApproval?: PendingApproval
  usage?: BudgetUsage
  durationMs: number
}

/**
 * 终态结果块（P2 沿用改造前 `renderFinalText` 的文案与顺序）。
 *
 * P3 起改为规范 §5.5 的结果块 + stderr 脚注，届时只改这里与通道路由。
 */
export function renderFinalLines(input: FinalTextInput): string {
  const lines: string[] = []
  if (input.summary && !input.omitSummary) lines.push(input.summary)
  if (input.changedFiles.length) {
    lines.push(`改动 ${input.changedFiles.length} 个文件：`)
    for (const file of input.changedFiles) lines.push(`  - ${file}`)
  }
  if (input.validation) {
    lines.push(`验证：${validationStatusLabel(input.validation.status)}`)
    for (const check of input.validation.checks) {
      lines.push(
        `  - ${check.id}: ${check.status}${check.exitCode !== undefined ? ` (exit ${check.exitCode})` : ''}`,
      )
    }
  }
  if (input.permissionDenials.length) {
    lines.push('被拒绝的动作：')
    for (const denial of input.permissionDenials) {
      lines.push(`  - ${denial.toolName}: ${denial.reason}`)
    }
  }
  if (input.pendingApproval) {
    lines.push(`停在审批：${input.pendingApproval.tool}（${input.pendingApproval.approvalId}）`)
    lines.push('用 --resume <task-id> 在交互环境下批准后继续。')
  }
  if (input.usage) {
    lines.push(`${formatUsageSummary(input.usage)} · ${input.durationMs}ms`)
  }
  return lines.join('\n')
}

/**
 * 一条显示项在行式 text 下的落点；返回 undefined 表示这项不占行（如 `assistant-closed`、
 * `tool-progress`）。`text` 已带行尾换行（或正文原样），可直接交给 writer。
 */
export function renderDisplayItem(item: DisplayItem): RenderedLine | undefined {
  switch (item.kind) {
    case 'assistant-delta':
      return { stream: 'out', text: item.text }
    case 'assistant-closed':
      return undefined
    case 'tool-progress':
      return undefined
    case 'status-line': {
      const line =
        item.detail && item.detail.length > 0 ? `${item.label} ${item.detail}` : item.label
      return errLine(line)
    }
    case 'model-round': {
      const toolCalls = item.toolCalls > 0 ? ` · ${item.toolCalls} 个工具调用` : ''
      return errLine(
        `[模型] 第 ${item.turn} 轮完成 · ${item.durationMs}ms · ${formatUsageTokens(item.inputTokens, item.outputTokens)} · ${item.stopReason}${toolCalls}`,
      )
    }
    case 'tool-started': {
      const detail = item.detail ? ` ${item.detail}` : ''
      return errLine(`[工具] ${item.tool}${detail} 开始`)
    }
    case 'tool-finished': {
      const ms = item.durationMs ? ` · ${item.durationMs}ms` : ''
      const truncated = item.truncated ? ' · 已截断' : ''
      const errorCode = item.errorCode ? ` · ${item.errorCode}` : ''
      const why = item.errorText ? `（${formatToolFailure(item.errorCode, item.errorText)}）` : ''
      return errLine(`[工具] ${item.tool} ${item.status}${ms}${truncated}${errorCode}${why}`)
    }
    case 'file-changed': {
      const stat =
        item.additions === undefined ? '' : ` · +${item.additions}/-${item.deletions ?? 0}`
      return errLine(`[改动] ${item.path}${stat}`)
    }
    case 'plan': {
      const file = item.planFilePath ? ` · ${item.planFilePath}` : ''
      if (item.updated) {
        return errLine(
          `[计划] v${item.revision} 已更新 · ${item.done}/${item.stepCount} 完成${file}`,
        )
      }
      return errLine(`[计划] 已提交 ${item.stepCount} 个步骤${file}`)
    }
    case 'approval-requested': {
      const target = item.detail ? ` ${item.detail}` : ''
      return errLine(`[审批] ${item.tool}${target} 需要批准：${item.reasonText}`)
    }
    case 'approval-decided':
      return errLine(`[审批] ${item.decision} · ${item.tool} · by ${item.by}`)
    case 'approval-expired':
      return errLine(`[审批] 已过期 · ${item.tool} · 截止 ${item.expiresAt}`)
    case 'validation-started':
      return errLine(`[验证] 开始：${item.checkIds.join(', ')}`.trimEnd())
    case 'validation-finished':
      return errLine(`[验证] ${item.status}`)
    case 'retry':
      return errLine(
        `[重试] 第 ${item.attempt}/${item.maxRetries} 次 · 等待 ${item.delayMs}ms · ${item.errorText}`,
      )
    case 'warning':
      return errLine(`[警告] ${item.text}`)
    case 'failure':
      return errLine(`[失败] ${item.code}：${item.message}`)
    case 'cancelled':
      return errLine(`[取消] ${item.reasonText || '已取消'}`)
    case 'final': {
      const view = item.view
      const body = renderFinalLines({
        ...(view.summary !== undefined ? { summary: view.summary } : {}),
        omitSummary: view.omitSummary,
        changedFiles: view.changedFiles,
        ...(view.validation ? { validation: view.validation } : {}),
        permissionDenials: view.permissionDenials,
        ...(view.pendingApproval ? { pendingApproval: view.pendingApproval } : {}),
        ...(view.usage ? { usage: view.usage } : {}),
        durationMs: view.durationMs,
      })
      // 流式正文没以换行结尾时先补一个，避免摘要与正文粘成一行；没有正文时保持旧行为不加空行。
      const prefix = view.omitSummary ? '\n' : ''
      const text = body.length > 0 ? `${body}\n` : ''
      const combined = `${prefix}${text}`
      return combined.length > 0 ? { stream: 'out', text: combined } : undefined
    }
    case 'generic':
      return errLine(`[${item.eventType}] ${item.payloadText}`)
    default: {
      // 穷尽性哨兵：新增显示项 kind 而漏写格式化分支时，编译会在此报错。
      const exhaustive: never = item
      return exhaustive
    }
  }
}

/**
 * 单条事件的旧式行文本（P2 过渡用）：用初始投影状态跑 `projectEvent`，
 * 取第一条写 stderr 的行并去掉行尾换行。`presentTextEvent` 与旧域 presenter 都走这里。
 */
export function presentSingleEventText(event: TaskEvent): string | undefined {
  try {
    const state = initialPresentationState(event.taskId)
    const { items } = projectEvent(state, event, SINGLE_EVENT_CONTEXT)
    for (const item of items) {
      const rendered = renderDisplayItem(item)
      if (rendered && rendered.stream === 'err') {
        return rendered.text.endsWith('\n') ? rendered.text.slice(0, -1) : rendered.text
      }
    }
    return undefined
  } catch {
    return undefined
  }
}
