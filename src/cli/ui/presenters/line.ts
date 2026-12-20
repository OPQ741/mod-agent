/**
 * 显示项 → 行式文本（视图层，CLI 输出规范 §2.2 / §5.5）。
 *
 * P3 起 task.* 生命周期行与终态摘要切换到规范 §5.5 / §6 的中文词表与通道路由：
 * 结果块写 stdout，终态脚注（用量统计）写 stderr。工具 / 模型 / 审批等其余行
 * 仍沿用 P2 文案，由 P4–P6 逐块切换。
 *
 * 视图只读 `DisplayItem` 的字段做排版，不判断业务语义，也不按 `event.type` 分支。
 */

import type { TaskEvent, ValidationReport } from '../../../shared/contracts'
import { formatToolFailure } from '../formatters/error'
import { formatUsageTokens } from '../formatters/tokens'
import { validationCheckLabel } from '../formatters/validation'
import { initialPresentationState, projectEvent } from './project'
import type {
  DisplayItem,
  DisplayTone,
  FinalSummaryView,
  ProjectionContext,
  RenderedLine,
} from './types'
import {
  DISPLAY_SYMBOLS,
  formatDurationMs,
  toolDisplayName,
  truncateDisplayText,
} from './vocabulary'

const SINGLE_EVENT_CONTEXT: ProjectionContext = { mode: 'edit', verbose: false }

function errLine(text: string): RenderedLine {
  return { stream: 'err', text: `${text}\n` }
}

/** 终态摘要的一行（结果块与脚注共用，text 与 TUI 都从这里取同一份结构与文案）。 */
export interface FinalSummaryLine {
  text: string
  stream: 'out' | 'err'
  tone: DisplayTone
  /** 失败 / 警告类行，TUI 用来决定是否按错误样式折行。 */
  error: boolean
}

function validationOverallLabel(status: ValidationReport['status']): string {
  switch (status) {
    case 'passed':
      return '通过'
    case 'failed':
      return '未通过'
    case 'partial':
      return '部分完成'
    case 'not_run':
      return '未运行验证'
  }
}

function conclusionMarker(view: FinalSummaryView): { text: string; tone: DisplayTone } {
  if (view.cancel || view.subtype === 'cancelled') {
    return { text: `${DISPLAY_SYMBOLS.interrupt} 已中断`, tone: 'warning' }
  }
  if (view.pendingApproval || view.subtype === 'approval_required' || view.exitCode === 2) {
    return { text: `${DISPLAY_SYMBOLS.pause} 阻塞`, tone: 'warning' }
  }
  if (view.exitCode === 0) {
    return { text: `${DISPLAY_SYMBOLS.ok} 完成`, tone: 'success' }
  }
  return { text: `${DISPLAY_SYMBOLS.fail} 失败`, tone: 'error' }
}

function changeStat(file: FinalSummaryView['changedFiles'][number]): string {
  if (file.additions === undefined) return ''
  return ` · +${file.additions}/-${file.deletions ?? 0}`
}

/**
 * 终态摘要的逐行内容（规范 §5.5）：先 stdout 结果块，后 stderr 脚注。
 *
 * 行式 text 与 TUI 共用本函数，保证字段、顺序与词表同源（OUT-WORD-9）。
 */
export function renderFinalSummaryLines(view: FinalSummaryView): FinalSummaryLine[] {
  const lines: FinalSummaryLine[] = []
  const result = (text: string, tone: DisplayTone = 'plain'): void => {
    lines.push({ text, stream: 'out', tone, error: false })
  }

  if (view.summary && !view.omitSummary) result(view.summary)

  if (view.changedFiles.length > 0) {
    result(`修改文件（${view.changedFiles.length} 个）：`)
    for (const file of view.changedFiles) {
      result(`  - ${file.path}${changeStat(file)}`)
    }
  } else {
    result(view.mode === 'plan' ? '未修改文件（plan 模式）' : '未修改文件', 'dim')
  }

  if (view.validation) {
    const validation = view.validation
    result(`验证结果：${validationOverallLabel(validation.status)}`)
    for (const check of validation.checks) {
      const label = validationCheckLabel(check.id)
      if (check.status === 'passed') {
        result(`  ${DISPLAY_SYMBOLS.ok} ${label} · 通过`, 'success')
      } else if (check.status === 'failed') {
        const exit = check.exitCode !== undefined ? `（退出码 ${check.exitCode}）` : ''
        const summary = typeof check.summary === 'string' ? check.summary.trim() : ''
        const detail =
          summary.length > 0 ? ` · ${truncateDisplayText(summary.replace(/\s+/gu, ' '), 120)}` : ''
        lines.push({
          text: `  ${DISPLAY_SYMBOLS.fail} ${label} · 未通过${exit}${detail}`,
          stream: 'out',
          tone: 'error',
          error: true,
        })
      } else if (check.status === 'blocked') {
        lines.push({
          text: `  ${DISPLAY_SYMBOLS.warn} ${label} · 被策略跳过，不算通过`,
          stream: 'out',
          tone: 'warning',
          error: true,
        })
      } else {
        result(`  - ${label} · 未运行`, 'dim')
      }
    }
  }

  if (view.pendingApproval) {
    const approval = view.pendingApproval
    const detail = approval.detail ? ` ${approval.detail}` : ''
    lines.push({
      text: `${DISPLAY_SYMBOLS.pause} 等待审批：${toolDisplayName(approval.tool)}${detail}（${approval.approvalId}）`,
      stream: 'out',
      tone: 'warning',
      error: true,
    })
    const taskId = view.taskId.length > 0 ? view.taskId : '<taskId>'
    result(`下一步：在交互终端运行 mod --resume ${taskId} 批准后继续`, 'dim')
  }

  if (view.permissionDenials.length > 0) {
    result('被拒绝的动作：')
    for (const denial of view.permissionDenials) {
      result(`  - ${denial.toolName}：${denial.reason}`)
    }
  }

  const marker = conclusionMarker(view)
  const footerParts = [marker.text]
  if (view.usage) {
    footerParts.push(`模型调用 ${view.usage.rounds}`)
    footerParts.push(`工具 ${view.usage.toolCalls}`)
    footerParts.push(`${formatUsageTokens(view.usage.inputTokens, view.usage.outputTokens)} tokens`)
    footerParts.push(`$${view.usage.costUsd.toFixed(4)}`)
  }
  footerParts.push(formatDurationMs(view.durationMs))
  lines.push({
    text: footerParts.join(' · '),
    stream: 'err',
    tone: marker.tone,
    error: marker.tone === 'error' || marker.tone === 'warning',
  })

  return lines
}

/**
 * 一条显示项在行式 text 下的落点；返回 undefined 表示这项不占行（如 `assistant-closed`、
 * `tool-progress`）。`final` 会拆成 stdout 结果块 + stderr 脚注两条，其余项恰好一条。
 * 每条 `text` 已带行尾换行（或正文原样），可直接交给 writer。
 */
export function renderDisplayItem(item: DisplayItem): readonly RenderedLine[] | undefined {
  switch (item.kind) {
    case 'assistant-delta':
      return [{ stream: 'out', text: item.text }]
    case 'assistant-closed':
      return undefined
    case 'tool-progress':
      return undefined
    case 'status-line': {
      const line =
        item.detail && item.detail.length > 0 ? `${item.label} ${item.detail}` : item.label
      return [errLine(line)]
    }
    case 'model-round': {
      const toolCalls = item.toolCalls > 0 ? ` · ${item.toolCalls} 个工具调用` : ''
      return [
        errLine(
          `[模型] 第 ${item.turn} 轮完成 · ${item.durationMs}ms · ${formatUsageTokens(item.inputTokens, item.outputTokens)} · ${item.stopReason}${toolCalls}`,
        ),
      ]
    }
    case 'tool-started': {
      const detail = item.detail ? ` ${item.detail}` : ''
      return [errLine(`[工具] ${item.tool}${detail} 开始`)]
    }
    case 'tool-finished': {
      const ms = item.durationMs ? ` · ${item.durationMs}ms` : ''
      const truncated = item.truncated ? ' · 已截断' : ''
      const errorCode = item.errorCode ? ` · ${item.errorCode}` : ''
      const why = item.errorText ? `（${formatToolFailure(item.errorCode, item.errorText)}）` : ''
      return [errLine(`[工具] ${item.tool} ${item.status}${ms}${truncated}${errorCode}${why}`)]
    }
    case 'file-changed': {
      const stat =
        item.additions === undefined ? '' : ` · +${item.additions}/-${item.deletions ?? 0}`
      return [errLine(`[改动] ${item.path}${stat}`)]
    }
    case 'plan': {
      const file = item.planFilePath ? ` · ${item.planFilePath}` : ''
      if (item.updated) {
        return [
          errLine(`[计划] v${item.revision} 已更新 · ${item.done}/${item.stepCount} 完成${file}`),
        ]
      }
      return [errLine(`[计划] 已提交 ${item.stepCount} 个步骤${file}`)]
    }
    case 'approval-requested': {
      const target = item.detail ? ` ${item.detail}` : ''
      return [errLine(`[审批] ${item.tool}${target} 需要批准：${item.reasonText}`)]
    }
    case 'approval-decided':
      return [errLine(`[审批] ${item.decision} · ${item.tool} · by ${item.by}`)]
    case 'approval-expired':
      return [errLine(`[审批] 已过期 · ${item.tool} · 截止 ${item.expiresAt}`)]
    case 'validation-started':
      return [errLine(`[验证] 开始：${item.checkIds.join(', ')}`.trimEnd())]
    case 'validation-finished':
      return [errLine(`[验证] ${item.status}`)]
    case 'retry':
      return [
        errLine(
          `[重试] 第 ${item.attempt}/${item.maxRetries} 次 · 等待 ${item.delayMs}ms · ${item.errorText}`,
        ),
      ]
    case 'warning':
      return [errLine(`[警告] ${item.text}`)]
    case 'failure':
      return [errLine(`[失败] ${item.code}：${item.message}`)]
    case 'cancelled':
      return [errLine(`[取消] ${item.reasonText || '已取消'}`)]
    case 'final': {
      const view = item.view
      const summaryLines = renderFinalSummaryLines(view)
      const outLines = summaryLines.filter((line) => line.stream === 'out')
      const errLines = summaryLines.filter((line) => line.stream === 'err')
      const chunks: RenderedLine[] = []
      if (outLines.length > 0) {
        // 流式正文没以换行结尾时先补一个，避免摘要与正文粘成一行。
        const prefix = view.omitSummary ? '\n' : ''
        chunks.push({
          stream: 'out',
          text: `${prefix}${outLines.map((line) => line.text).join('\n')}\n`,
        })
      }
      if (errLines.length > 0) {
        chunks.push({
          stream: 'err',
          text: `${errLines.map((line) => line.text).join('\n')}\n`,
        })
      }
      return chunks.length > 0 ? chunks : undefined
    }
    case 'generic':
      return [errLine(`[${item.eventType}] ${item.payloadText}`)]
    default: {
      // 穷尽性哨兵：新增显示项 kind 而漏写格式化分支时，编译会在此报错。
      const exhaustive: never = item
      return exhaustive
    }
  }
}

/**
 * 单条事件的旧式行文本（过渡用）：用初始投影状态跑 `projectEvent`，
 * 取第一条写 stderr 的行并去掉行尾换行。`presentTextEvent` 与旧域 presenter 都走这里。
 */
export function presentSingleEventText(event: TaskEvent): string | undefined {
  try {
    const state = initialPresentationState(event.taskId)
    const { items } = projectEvent(state, event, SINGLE_EVENT_CONTEXT)
    for (const item of items) {
      const rendered = renderDisplayItem(item)
      if (!rendered) continue
      for (const line of rendered) {
        if (line.stream === 'err') {
          return line.text.endsWith('\n') ? line.text.slice(0, -1) : line.text
        }
      }
    }
    return undefined
  } catch {
    return undefined
  }
}
