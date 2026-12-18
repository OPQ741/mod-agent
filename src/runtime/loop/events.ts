/**
 * 主循环的事件出口。
 *
 * `EventSink` 是事件序号的唯一分配者：`reserve()` 只分配不落库，`commit()` 才推进游标。
 * 这样"状态迁移 + 事件"可以进同一个事务；两条路径各自读全量事件再 +1 会撞
 * `(task_id, seq)` 唯一约束。
 */

import type { TaskEvent, TaskEventPayload, TaskEventType } from '../../shared/contracts'
import { redactSecrets } from '../../shared/sanitize'
import { isRecord } from '../../shared/guards'
import type { Store } from '../../store/types'

/** `reserveMany` 的入参：把 type 与 payload 绑在一起，写错字段在编译期报错。 */
export type EventReserveInput = {
  [K in TaskEventType]: {
    type: K
    payload: TaskEventPayload<K>
    parentCallId?: string | null
  }
}[TaskEventType]

/**
 * 失败事件的 `message` 会原样落库，并被 CLI 和 `--resume` 历史再次打印。
 * 上游错误体可能回显 API Key，所以入库前脱敏。只处理 `message`，不改事件结构。
 */
function redactFailurePayload(payload: unknown): unknown {
  if (!isRecord(payload)) return payload
  const message = payload.message
  if (typeof message !== 'string') return payload
  const { text } = redactSecrets(message)
  return text === message ? payload : { ...payload, message: text }
}

export class EventSink {
  private seq: number
  constructor(
    private readonly store: Store,
    private readonly taskId: string,
    startSeq: number,
  ) {
    this.seq = startSeq
  }

  /** 发一条事件。载荷类型由 `TaskEventPayloads` 约束，字段写错或漏写会在编译期报错。 */
  async emit<K extends TaskEventType>(
    type: K,
    payload: TaskEventPayload<K>,
    parentCallId?: string | null,
  ): Promise<TaskEvent> {
    let event = this.reserve(type, payload, parentCallId)
    try {
      await this.store.appendEvents(this.taskId, [event])
    } catch {
      // 唯一能自愈的失败是 seq 已被别的写入方占掉（外部取消或另一执行方追加了事件）。
      // 对齐库里的最大 seq 后重试一次；其它错误（磁盘、连接已关）会在重试时原样抛出。
      await this.resync()
      event = this.reserve(type, payload, parentCallId)
      await this.store.appendEvents(this.taskId, [event])
    }
    this.commit(event)
    return event
  }

  /** 按库里已有的最大 seq 校准游标（用于 resume 与 seq 冲突后的自愈）。 */
  private async resync(): Promise<void> {
    const tail = await this.store.readEventsSince(this.taskId, this.seq)
    for (const event of tail) {
      if (event.seq > this.seq) this.seq = event.seq
    }
  }

  /**
   * 预分配下一个事件，不落库、不推进游标。
   *
   * 用于"状态迁移 + 事件"同事务写入：事件要先有 seq 才能放进 `store.transition()` 的事务，
   * 事务提交成功后调用方再 `commit()`。失败路径不推进，事件表里不会留空洞。
   */
  reserve<K extends TaskEventType>(
    type: K,
    payload: TaskEventPayload<K>,
    parentCallId?: string | null,
  ): TaskEvent {
    const seq = this.seq + 1
    return {
      eventId: `${this.taskId}:${seq}`,
      taskId: this.taskId,
      seq,
      type,
      timestamp: new Date().toISOString(),
      payload: type === 'task.failed' ? redactFailurePayload(payload) : payload,
      parentCallId: parentCallId ?? null,
    }
  }

  /** 一次预分配多条事件，供"状态迁移 + 多条事件"同事务写入（seq 连续且互不冲突）。 */
  reserveMany(entries: readonly EventReserveInput[]): TaskEvent[] {
    return entries.map((entry, index) => {
      const seq = this.seq + index + 1
      return {
        eventId: `${this.taskId}:${seq}`,
        taskId: this.taskId,
        seq,
        type: entry.type,
        timestamp: new Date().toISOString(),
        payload: entry.type === 'task.failed' ? redactFailurePayload(entry.payload) : entry.payload,
        parentCallId: entry.parentCallId ?? null,
      }
    })
  }

  /** 事务成功后确认这条事件的序号；失败路径不要调用，否则后续 emit 会撞唯一约束。 */
  commit(event: TaskEvent): TaskEvent {
    if (event.seq > this.seq) this.seq = event.seq
    return event
  }

  get currentSeq(): number {
    return this.seq
  }
}

/**
 * 下一个可用的事件序号基数：库里最大 seq，而不是事件条数。
 * 历史里一旦有空洞（写入失败、手工清理），按条数续号会撞上已有 seq。
 */
export function nextEventSeq(events: readonly TaskEvent[]): number {
  let max = 0
  for (const event of events) {
    if (event.seq > max) max = event.seq
  }
  return max
}
