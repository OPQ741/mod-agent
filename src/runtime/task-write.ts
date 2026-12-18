/**
 * 任务状态写入的唯一入口：乐观锁 + 重试 + 状态机守卫。
 *
 * `store.updateTask(id, patch, expectedVersion)` 是一次 CAS，版本号对不上就抛
 * `VersionConflictError`。一个任务上至少有两个并发写入者：取消/暂停（外部意图）
 * 和主循环收尾。窗口很小，但重叠时冲突会冒到 CLI 或掀翻生成器，
 * 表现为任务已结束而库里仍是 `executing`。
 *
 * 冲突只说明读到的版本旧了，所以这里统一重读再重试。
 * 重试要配守卫，否则会把"用户已取消"覆盖成"成功交付"：
 * `stopIf` 在每次重读后判定，命中就放弃写入并返回现状。
 * 状态机的合法性判断本身可以当守卫，终态任务的转换会被 `canTransition` 拒绝。
 */

import { AppError } from '../shared/errors'
import type { TaskEvent, TaskStatus } from '../shared/contracts'
import { VersionConflictError, type Store, type TaskState } from '../store/types'

/** 冲突重试的默认退避（毫秒）。第三次之后不再等待，避免取消被拖成秒级。 */
const DEFAULT_BACKOFF: readonly number[] = [0, 5, 20]

/** 默认重试次数上限。并发写入者只有两个，3 次足够，再多说明是逻辑错误。 */
const DEFAULT_RETRIES = 3

interface TaskWriteOptions {
  /** 每次重读后判定，为真则不写，直接返回现状。例如 `(state) => isTerminalStatus(state.status)`。 */
  stopIf?: (state: TaskState) => boolean
  /** 冲突重试次数，默认 3。 */
  retries?: number
  /** 重试退避，按尝试序号取；不足时沿用最后一个。 */
  backoffMs?: readonly number[]
  /** 注入 sleep（测试里用零等待，不必真的等）。 */
  sleep?: (ms: number) => Promise<void>
}

/**
 * 原子写的结果。用判别式联合，失败时一定带 `reason`，
 * 调用方判断 `!result.applied` 后可直接使用。
 */
type TaskWriteResult =
  | {
      applied: true
      state: TaskState
      /** 写入前的状态，用于发 `from → to` 事件。 */
      previous: TaskState
      /** 期间观察到的版本冲突次数，仅用于观测。 */
      conflicts: number
    }
  | {
      applied: false
      /** 现状，调用方据此收场。 */
      state: TaskState
      conflicts: number
      /** 放弃写入的原因：状态守卫命中，或冲突重试耗尽。 */
      reason: 'state_guard' | 'version_conflict'
    }

export async function updateTaskWithRetry(
  store: Store,
  taskId: string,
  patch: Partial<TaskState>,
  options: TaskWriteOptions = {},
): Promise<TaskWriteResult> {
  const retries = options.retries ?? DEFAULT_RETRIES
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF
  const sleep = options.sleep ?? delay
  let conflicts = 0

  for (let attempt = 0; ; attempt += 1) {
    const state = await store.getTask(taskId)
    if (!state) {
      throw new AppError('INVALID_INPUT', `Task not found: ${taskId}`, { details: { taskId } })
    }
    if (options.stopIf?.(state)) {
      return { applied: false, state, conflicts, reason: 'state_guard' }
    }

    try {
      const next = await store.updateTask(taskId, patch, state.stateVersion)
      return { applied: true, state: next, previous: state, conflicts }
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err
      conflicts += 1
      if (attempt >= retries) {
        // 重试用尽：带回现状，由调用方记告警，不向用户抛错
        const latest = await store.getTask(taskId)
        return {
          applied: false,
          state: latest ?? state,
          conflicts,
          reason: 'version_conflict',
        }
      }
      const wait = backoff[Math.min(attempt, backoff.length - 1)] ?? 0
      if (wait > 0) await sleep(wait)
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 原子迁移的结果：`applied` 为真时 `events` 与状态是在同一个事务里落库的。 */
type TransitionWriteResult =
  | (Extract<TaskWriteResult, { applied: true }> & { events: TaskEvent[] })
  | Extract<TaskWriteResult, { applied: false }>

/**
 * 状态迁移的写法：状态与事件同事务，冲突按退避重试，守卫命中就放弃。
 *
 * 不复用 `updateTaskWithRetry` 再单独 `emit`，因为那是两次写入，中间崩溃会留下
 * "库里已完成、事件流里没有这次转换"的状态（ADR-2 / data-and-events.md）。
 * `store.transition()` 把两者放进一个事务，这里把乐观锁冲突转成重读重试。
 *
 * 一次迁移可带多条事件（例如 `status_changed` + 统一协议的生命周期事件），
 * 它们与状态一起落库，不会出现外部客户端看得到 started 却看不到状态变化的半条事实。
 *
 * 事件 seq 由调用方先 `reserve` / `reserveMany`，成功后再 `commit`，失败路径不推进游标，避免事件表出现空洞。
 */
export async function transitionWithRetry(
  store: Store,
  taskId: string,
  to: TaskStatus,
  buildEvents: (from: TaskStatus) => readonly TaskEvent[],
  options: TaskWriteOptions & { patch?: Partial<TaskState> } = {},
): Promise<TransitionWriteResult> {
  const retries = options.retries ?? DEFAULT_RETRIES
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF
  const sleep = options.sleep ?? delay
  let conflicts = 0

  for (let attempt = 0; ; attempt += 1) {
    const state = await store.getTask(taskId)
    if (!state) {
      throw new AppError('INVALID_INPUT', `Task not found: ${taskId}`, { details: { taskId } })
    }
    // 已是目标状态：另一个执行方已写成，不再补事件
    if (state.status === to) {
      return { applied: false, state, conflicts, reason: 'state_guard' }
    }
    if (options.stopIf?.(state)) {
      return { applied: false, state, conflicts, reason: 'state_guard' }
    }

    const events = [...buildEvents(state.status)]
    try {
      const next = await store.transition(taskId, to, events, state.stateVersion, options.patch)
      return { applied: true, state: next, previous: state, events, conflicts }
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err
      conflicts += 1
      if (attempt >= retries) {
        const latest = await store.getTask(taskId)
        return {
          applied: false,
          state: latest ?? state,
          conflicts,
          reason: 'version_conflict',
        }
      }
      const wait = backoff[Math.min(attempt, backoff.length - 1)] ?? 0
      if (wait > 0) await sleep(wait)
    }
  }
}
