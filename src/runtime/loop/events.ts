/**
 * 主循环的事件出口（从 `loop.ts` 搬出，纯搬移、行为不变）。
 *
 * `EventSink` 是**事件序号的唯一分配者**：它持有自增游标，`reserve()` 只分配不落库，
 * `commit()` 才推进。这层分离是为了让"状态迁移 + 事件"能进同一个事务；两条各自
 * 读全量事件再 +1 的路径必然撞 `(task_id, seq)` 唯一约束。
 */

import type { TaskEvent, TaskEventPayload, TaskEventType } from '../../shared/contracts'
import { redactSecrets } from '../../shared/sanitize'
import type { Store } from '../../store/types'

/**
 * 失败事件的 `message` 会原样落库，并被 CLI 和 `--resume` 历史再次打印。
 *
 * 上游错误体可能回显 API Key（部分中转站会这么做），所以要在**入库前**脱敏：
 * 事后再擦已经晚了，副本早已进了事件表。只处理 `message` 一个字段，
 * 不改变事件结构。
 */
function redactFailurePayload(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null) return payload
  const record = payload as Record<string, unknown>
  if (typeof record.message !== 'string') return payload
  const { text } = redactSecrets(record.message)
  return text === record.message ? payload : { ...record, message: text }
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

  /**
   * 发一条事件。
   *
   * 载荷类型由 `TaskEventPayloads` 约束：事件类型写对、载荷字段写错（或漏字段）
   * 会在编译期报错，而不是等到某个消费端读到 `undefined` 才发现。
   */
  async emit<K extends TaskEventType>(
    type: K,
    payload: TaskEventPayload<K>,
    parentCallId?: string | null,
  ): Promise<TaskEvent> {
    let event = this.reserve(type, payload, parentCallId)
    try {
      await this.store.appendEvents(this.taskId, [event])
    } catch {
      /**
       * 唯一能自愈的失败是 seq 已被别的写入方占掉（外部取消/另一执行方追加了事件）。
       * 对齐库里的真实最大 seq 后重试一次；其它错误（磁盘、连接已关）会在重试时
       * 原样抛出，不要在这里把真实故障伪装成"重试成功"。
       */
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
   * 预分配下一个事件，但**不落库、不推进游标**。
   *
   * 用于"状态迁移 + 事件"同事务写入：事件得先有 seq 才能塞进 `store.transition()`
   * 所在的事务里；只有事务提交成功，调用方才允许 `commit()` 推进游标。失败路径
   * 不推进，于是不会在事件表里留下空洞（下一顺位会被下一条事件正常用掉）。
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

  /** 事务成功后确认这条事件的序号；失败路径必须**不要**调用，否则后续 emit 会撞唯一约束。 */
  commit(event: TaskEvent): TaskEvent {
    if (event.seq > this.seq) this.seq = event.seq
    return event
  }

  get currentSeq(): number {
    return this.seq
  }
}

/**
 * 下一个可用的事件序号 = 库里**最大 seq + 1**，而不是"事件条数 + 1"。
 *
 * 用条数续号只在事件严格连续时才成立：一旦历史里出现过空洞（写入失败、手工
 * 清理、外部写入方跳过号），续号会撞上已存在的 seq，表现为恢复后第一条事件
 * 就报唯一约束冲突。
 */
export function nextEventSeq(events: readonly TaskEvent[]): number {
  let max = 0
  for (const event of events) {
    if (event.seq > max) max = event.seq
  }
  return max
}
