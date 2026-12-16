/**
 * 主循环的装配件：构造一次工具调用所需上下文、落检查点。
 * 只吃 `deps` / `options` 与显式入参，不读主循环的局部状态。
 */

import type {
  CommandOutputChunk,
  ExecutionPlan,
  FileChangeDetail,
  TaskEvent,
  ToolExecutionContext,
} from '../../shared/contracts'
import type { Checkpoint } from '../../store/types'
import { isTerminalStatus, type TaskStatus } from '../../shared/contracts'
import { newCheckpointId } from '../../shared/ids'
import type { ModelMessage } from '../../model/types'
import { assertTransition } from '../state-machine'
import { persistArtifact } from './artifacts'
import type { EventSink } from './events'
import type { LoopDeps, LoopOptions } from './index'

/** 该状态迁移是否合法（非法迁移只返回 false，不抛）。 */
export function assertSafeTransition(from: TaskStatus, to: TaskStatus): boolean {
  if (isTerminalStatus(from)) return false
  try {
    assertTransition(from, to)
    return true
  } catch {
    return false
  }
}

export function buildToolContext(
  deps: LoopDeps,
  options: LoopOptions,
  callId: string,
  onWrite: (file: string) => void,
  workspaceRoot: string,
  onOutput?: (chunk: CommandOutputChunk) => void,
  /** 文件改动的前后内容（要 diff 的才传）；不传时上下文里没有 trackChange。 */
  onChange?: (change: FileChangeDetail) => void,
): ToolExecutionContext {
  const controller = new AbortController()
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason)
    else
      options.signal.addEventListener('abort', () => controller.abort(options.signal?.reason), {
        once: true,
      })
  }
  return {
    callId,
    taskId: options.taskId,
    workspaceRoot,
    cwd: workspaceRoot,
    signal: controller.signal,
    timeoutMs: deps.settings.limits.commandTimeoutMs,
    budgetTokens: deps.settings.limits.readMaxOutputTokens,
    runCommand: deps.runCommand,
    ...(onOutput ? { onOutput } : {}),
    logger: deps.logger,
    trackRead: (p: string, mtimeMs: number, content: string) => {
      // 已读表由本任务的 EditEngine 持有（read-before-edit 的唯一来源）
      deps.editEngine.recordRead(p, mtimeMs, content)
    },
    readState: (p: string) => {
      const record = deps.editEngine.readRecord(p)
      return record ? { read: true, mtimeMs: record.mtimeMs } : undefined
    },
    trackWrite: (p: string) => {
      onWrite(p)
    },
    ...(onChange ? { trackChange: onChange } : {}),
    persistArtifact: async (content: string, kind: string) =>
      persistArtifact(deps, options.taskId, content, kind),
    editEngine: deps.editEngine,
  }
}

/** 落检查点。事件走 `sink`，不要另算 seq，否则会和它撞 `(task_id, seq)` 唯一约束。 */
export async function saveCheckpoint(
  deps: LoopDeps,
  options: LoopOptions,
  status: TaskStatus,
  messages: readonly ModelMessage[],
  changedFiles: ReadonlySet<string>,
  sink: EventSink,
  plan?: ExecutionPlan,
): Promise<TaskEvent> {
  const existing = await deps.store.latestCheckpoint(options.taskId)
  const version = (existing?.version ?? 0) + 1
  const checkpoint = {
    id: newCheckpointId(),
    taskId: options.taskId,
    version,
    status,
    // `completedStepIds` 取自计划步骤里 status 为 done 的 id。
    // 没传新计划的调用点（压缩前）沿用上一个检查点的值。
    completedStepIds: plan
      ? plan.steps.filter((step) => step.status === 'done').map((step) => step.id)
      : (existing?.completedStepIds ?? []),
    changedFiles: [...changedFiles],
    messageCount: messages.length,
    // 计划随检查点落库，`--resume` 后才拿得回结构化计划。
    // 没传新计划的调用点（如压缩前）沿用上一个计划，不清空。
    ...(plan ? { plan } : existing?.plan ? { plan: existing.plan } : {}),
    createdAt: new Date().toISOString(),
  } satisfies Checkpoint
  await deps.store.saveCheckpoint(checkpoint)
  // 返回事件由调用方 yield，异步函数里不能 yield
  return sink.emit('checkpoint.created', { checkpointId: checkpoint.id, version })
}
