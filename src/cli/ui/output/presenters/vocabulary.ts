/**
 * 显示层词表与单位格式（CLI 输出规范 §5）。
 *
 * 中文标签、工具显示名、耗时格式与符号集只在这里定义；投影与视图都从这里取，
 * 不允许在别处再抄一份（OUT-PIPE-1、OUT-WORD-1/3）。
 */

import type { TaskMode, TaskQueuedReason, TaskStatus } from '../../../../shared/contracts'
import { isRecord } from '../../../../shared/guards'
import { safeJson } from '../formatters/json'

/** 14 个任务阶段的中文标签（规范 §5.1）。仅供后续文案与 TUI 使用，P2 行式仍输出契约原值。 */
export const TASK_STATUS_LABELS: Readonly<Record<TaskStatus, string>> = {
  queued: '排队中',
  initializing: '初始化中',
  exploring: '分析代码',
  planning: '规划中',
  awaiting_approval: '等待审批',
  executing: '执行中',
  validating: '运行验证',
  repairing: '修复中',
  paused: '已暂停',
  cancelling: '取消中',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  expired: '已过期',
}

const TASK_STATUS_LABEL_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(TASK_STATUS_LABELS),
)

/** 状态中文标签；未知值原样返回，不猜测。 */
export function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABEL_MAP.get(status) ?? status
}

/** 四种任务模式的中文标签。 */
export const TASK_MODE_LABELS: Readonly<Record<TaskMode, string>> = {
  ask: '问答',
  plan: '计划',
  edit: '编辑',
  autopilot: '自动',
}

const TASK_MODE_LABEL_MAP: ReadonlyMap<string, string> = new Map(Object.entries(TASK_MODE_LABELS))

export function taskModeLabel(mode: string): string {
  return TASK_MODE_LABEL_MAP.get(mode) ?? mode
}

/** `task.queued` 入队原因的中文说明。 */
export const QUEUED_REASON_LABELS: Readonly<Record<TaskQueuedReason, string>> = {
  created: '新任务',
  resume_requested: '继续任务',
  recovered_after_process_exit: '进程退出后恢复',
}

const QUEUED_REASON_LABEL_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(QUEUED_REASON_LABELS),
)

export function queueReasonLabel(reason: string): string {
  return QUEUED_REASON_LABEL_MAP.get(reason) ?? reason
}

/** 内置工具的中文显示名（规范 §5.2）；表外工具与 MCP 工具原样显示。 */
export const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'repo.read_file': '读取文件',
  'repo.list_files': '列出目录',
  'repo.search_text': '搜索代码',
  'repo.symbols': '查符号',
  'repo.definition': '查定义',
  'repo.impact': '查影响',
  'repo.dependencies': '查依赖',
  'repo.git_status': '查看 Git 状态',
  'repo.read_diff': '查看差异',
  tool_search: '查找工具',
  'repo.edit_file': '修改文件',
  'repo.write_file': '写入文件',
  'repo.apply_patch': '应用补丁',
  'repo.git_stage': '暂存改动',
  'repo.git_commit': '提交改动',
  'command.run': '运行命令',
  'test.run': '运行测试',
  'plan.enter_plan_mode': '进入计划模式',
  'plan.exit_plan_mode': '退出计划模式',
  'agent.spawn': '派生子代理',
}

export function toolDisplayName(tool: string): string {
  return TOOL_DISPLAY_NAMES[tool] ?? tool
}

/** 行式符号集（规范 §5.4）；TTY 与 NO_COLOR 的降级由视图层决定。 */
export const DISPLAY_SYMBOLS = {
  ok: '✓',
  fail: '✗',
  warn: '⚠',
  pause: '⏸',
  arrow: '→',
  interrupt: '■',
  plan: '▤',
  spark: '✦',
} as const

/**
 * 耗时格式（规范 §5.3）：低于 60s 用一位小数秒，≥60s 用 `Xm YYs`。
 */
export function formatDurationMs(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (safe >= 60_000) {
    const totalSeconds = Math.floor(safe / 1000)
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  }
  return `${(safe / 1000).toFixed(1)}s`
}

/** 行式状态行的字段截断（规范 §5.4）：超长时保留前 `limit - 1` 个字符并以 `…` 收尾。 */
export function truncateDisplayText(text: string, limit: number): string {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 1)}…`
}

function warningText(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'string' ? value : value === undefined ? '' : safeJson(value)
}

function warningNumber(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '?'
}

/**
 * `task.warning` 的人话描述。
 *
 * 接收 `unknown` 并自行做运行时守卫：text presenter、TUI（事件载荷只保证是 Record）
 * 共用这一份文案，不再各自拼 `message ?? reason`。未知 reason 原样 JSON 兜底。
 */
export function describeTaskWarning(payload: unknown): string {
  const p: Record<string, unknown> = isRecord(payload) ? payload : {}
  switch (p['reason']) {
    case 'context_compacted':
      return `上下文已压缩：${warningNumber(p, 'beforeTokens')} → ${warningNumber(p, 'afterTokens')} tokens（折叠 ${warningNumber(p, 'folded')} 条）`
    case 'no_progress':
    case 'no_progress_compressed':
      return '进度守卫触发：连续动作没有产生新进展'
    case 'clarification_required':
      return `模型提问：${warningText(p, 'question')}`
    case 'cancelled':
      return warningText(p, 'message')
    case 'pause_ignored':
    case 'cancel_ignored':
      return `控制请求被忽略（${warningText(p, 'detail')}）`
    case 'output_truncated':
      return `模型输出被截断（第 ${warningNumber(p, 'attempt')}/${warningNumber(p, 'limit')} 次续写）`
    case 'stream_interrupted':
      return `流式输出中断：${warningText(p, 'message')}（已恢复 ${warningNumber(p, 'recoveredToolCalls')} 个工具调用，剩余 ${warningNumber(p, 'recoveriesLeft')} 次）`
    case 'denial_limit_reached':
      return `审批拒绝次数达到上限（${warningNumber(p, 'denials')}）`
    case 'validation_failed':
      return `验证未通过（第 ${warningNumber(p, 'attempt')}/${warningNumber(p, 'limit')} 轮修复）`
    default:
      return safeJson(payload)
  }
}
