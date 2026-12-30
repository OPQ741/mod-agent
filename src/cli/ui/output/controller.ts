/**
 * 行式 text 的输出控制器（CLI 输出规范 §2.2、§7）。
 *
 * 每任务一条 lane：事件先经 `project.ts` 投影成显示项，再进 lane 的有序队列，
 * 由 controller 写成 `io.out` / `io.err`。事件回调入队即返回，不做 IO 等待；
 * 底层流返回 `false` 时暂停派发并等 `drain`，流报错（含 EPIPE）时降级丢弃后续显示输出，
 * 绝不把异常抛回 driver，也不改写 `DriveResult` / 退出码（OUT-GUARD-2/9）。
 *
 * 队列分级（OUT-FLOW-2）：
 * - fact：`final` 等其它显示项，不丢不合并；
 * - delta：`assistant-delta`，合并到队尾相邻 delta；`deltaFlushMs > 0` 时还有时间窗；
 * - progress：`tool-progress`，同一 `callId` 只保留队尾最新一条。
 */

import type { TaskEvent, TransientUiEvent } from '../../../shared/contracts'
import type { DriveResult } from '../../../runtime/driver'
import type { CliIo, CliOutputStream } from '../../io'
import { renderDisplayItem } from './presenters/line'
import {
  initialPresentationState,
  projectEvent,
  projectFinal,
  projectTransient,
} from './presenters/project'
import type {
  DisplayItem,
  ProjectionContext,
  RenderedLine,
  TaskPresentationState,
} from './presenters/types'

export interface HeartbeatOptions {
  /** 等待模型响应多久后出第一条（毫秒），默认 5000。 */
  firstMs?: number
  /** 之后每隔多久重复一条（毫秒），默认 10000。 */
  intervalMs?: number
}

export interface OutputControllerOptions {
  /** 投影上下文；未指定时按 `edit` 模式、非 verbose。 */
  context?: ProjectionContext
  /**
   * 行式 delta 合并窗口（毫秒）。默认 50（规范 OUT-FLOW-2）；
   * P2 曾显式传 0 保持逐块同步写出，P4 起行式适配器使用默认值。
   */
  deltaFlushMs?: number
  /** 心跳开关；`false` 关闭，不传时默认开启（首次 5s、之后每 10s；OUT-FLOW-7）。 */
  heartbeat?: HeartbeatOptions | false
  /** 视图钩子：默认 `renderDisplayItem`；测试可注入以观察 progress 合并等传输行为。 */
  renderItem?: (item: DisplayItem) => RenderedLine | readonly RenderedLine[] | undefined
}

export interface OutputDiagnostics {
  projectionErrors: number
  degraded: boolean
  paused: boolean
}

export interface OutputController {
  onEvent(event: TaskEvent): void
  onTransient(event: TransientUiEvent): void
  final(taskId: string, result: DriveResult): void
  /** 等所有 lane 队列排空且 writer 不在 paused（或已降级）时 resolve，并释放订阅/计时器。 */
  flush(): Promise<void>
  /** 只读诊断计数（测试与排查用）。 */
  diagnostics(): OutputDiagnostics
}

interface ItemEntry {
  readonly type: 'item'
  readonly item: DisplayItem
}

interface ProgressEntry {
  readonly type: 'progress'
  readonly item: DisplayItem
}

interface DeltaEntry {
  readonly type: 'delta'
  text: string
  ready: boolean
}

interface LineEntry {
  readonly type: 'line'
  readonly line: RenderedLine
}

type QueueEntry = ItemEntry | ProgressEntry | DeltaEntry | LineEntry

interface Lane {
  readonly taskId: string
  state: TaskPresentationState
  readonly queue: QueueEntry[]
  closed: boolean
  heartbeatTimer: ReturnType<typeof setTimeout> | undefined
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  ) {
    timer.unref()
  }
}

export function createOutputController(
  io: CliIo,
  options: OutputControllerOptions = {},
): OutputController {
  const context: ProjectionContext = options.context ?? { mode: 'edit', verbose: false }
  const deltaFlushMs = options.deltaFlushMs ?? 50
  const renderItem = options.renderItem ?? renderDisplayItem
  const heartbeat =
    options.heartbeat === false
      ? undefined
      : {
          firstMs: options.heartbeat?.firstMs ?? 5000,
          intervalMs: options.heartbeat?.intervalMs ?? 10_000,
        }

  const lanes = new Map<string, Lane>()
  let paused = false
  let blockedStream: CliOutputStream | undefined
  let degraded = false
  let disposed = false
  let projectionErrors = 0
  let deltaTimer: ReturnType<typeof setTimeout> | undefined
  let drainUnsubscribe: (() => void) | undefined
  const streamUnsubscribes: Array<() => void> = []
  const flushWaiters: Array<() => void> = []

  // 流错误（含 EPIPE）与提前关闭都降级为“丢弃显示输出”，任务本身继续跑（OUT-FLOW-4）。
  if (io.onOutputEvent) {
    for (const stream of ['stdout', 'stderr'] as const) {
      streamUnsubscribes.push(io.onOutputEvent(stream, 'error', () => degrade()))
      streamUnsubscribes.push(io.onOutputEvent(stream, 'close', () => degrade()))
    }
  }

  function getLane(taskId: string): Lane {
    let lane = lanes.get(taskId)
    if (!lane) {
      lane = {
        taskId,
        state: initialPresentationState(taskId),
        queue: [],
        closed: false,
        heartbeatTimer: undefined,
      }
      lanes.set(taskId, lane)
    }
    return lane
  }

  function writeText(stream: RenderedLine['stream'], text: string): boolean {
    try {
      if (stream === 'out') {
        if (io.writeOut) return io.writeOut(text)
        io.out(text)
        return true
      }
      if (io.writeErr) return io.writeErr(text)
      io.err(text)
      return true
    } catch {
      degrade()
      return false
    }
  }

  function isLineArray(
    value: RenderedLine | readonly RenderedLine[],
  ): value is readonly RenderedLine[] {
    return Array.isArray(value)
  }

  function materialize(entry: QueueEntry): readonly RenderedLine[] | undefined {
    if (entry.type === 'delta') return [{ stream: 'out', text: entry.text }]
    if (entry.type === 'line') return [entry.line]
    try {
      const rendered = renderItem(entry.item)
      if (!rendered) return undefined
      return isLineArray(rendered) ? [...rendered] : [rendered]
    } catch {
      return undefined
    }
  }

  function allDrained(): boolean {
    for (const lane of lanes.values()) {
      if (lane.queue.length > 0) return false
    }
    return true
  }

  function clearDeltaTimer(): void {
    if (deltaTimer === undefined) return
    clearTimeout(deltaTimer)
    deltaTimer = undefined
  }

  function hasUnreadyDelta(): boolean {
    for (const lane of lanes.values()) {
      for (const entry of lane.queue) {
        if (entry.type === 'delta' && !entry.ready) return true
      }
    }
    return false
  }

  function clearDeltaTimerIfIdle(): void {
    if (deltaTimer !== undefined && !hasUnreadyDelta()) clearDeltaTimer()
  }

  function markDeltasReady(lane: Lane): void {
    for (const entry of lane.queue) {
      if (entry.type === 'delta') entry.ready = true
    }
    clearDeltaTimerIfIdle()
  }

  function scheduleDeltaFlush(): void {
    if (deltaFlushMs <= 0 || deltaTimer !== undefined) return
    const timer = setTimeout(() => {
      deltaTimer = undefined
      if (degraded || disposed) return
      for (const lane of lanes.values()) {
        for (const entry of lane.queue) {
          if (entry.type === 'delta') entry.ready = true
        }
      }
      pumpAll()
    }, deltaFlushMs)
    unrefTimer(timer)
    deltaTimer = timer
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    clearDeltaTimer()
    for (const lane of lanes.values()) clearHeartbeat(lane)
    if (drainUnsubscribe) {
      drainUnsubscribe()
      drainUnsubscribe = undefined
    }
    for (const off of streamUnsubscribes.splice(0)) {
      try {
        off()
      } catch {
        // 取消订阅失败不影响收尾。
      }
    }
    paused = false
    blockedStream = undefined
  }

  function maybeResolveFlush(): void {
    if (flushWaiters.length === 0) return
    if (!degraded && (paused || !allDrained())) return
    const waiters = flushWaiters.splice(0)
    dispose()
    for (const resolve of waiters) resolve()
  }

  function degrade(): void {
    if (degraded) return
    degraded = true
    paused = false
    blockedStream = undefined
    clearDeltaTimer()
    for (const lane of lanes.values()) {
      lane.queue.length = 0
      clearHeartbeat(lane)
    }
    maybeResolveFlush()
  }

  function pauseOn(stream: RenderedLine['stream']): void {
    paused = true
    blockedStream = stream === 'out' ? 'stdout' : 'stderr'
    if (!io.onOutputEvent) {
      // 底层报满却没有 drain 能力：无法安全等待，降级丢弃后续显示输出，避免任务挂死。
      degrade()
      return
    }
    drainUnsubscribe?.()
    const waitingStream = blockedStream
    drainUnsubscribe = io.onOutputEvent(waitingStream, 'drain', () => {
      drainUnsubscribe?.()
      drainUnsubscribe = undefined
      paused = false
      blockedStream = undefined
      pumpAll()
    })
  }

  function pumpLane(lane: Lane): void {
    while (!paused && !degraded) {
      const entry = lane.queue[0]
      if (!entry) break
      if (entry.type === 'delta' && !entry.ready) break
      const rendered = materialize(entry)
      lane.queue.shift()
      if (!rendered || rendered.length === 0) continue
      for (let index = 0; index < rendered.length; index += 1) {
        const line = rendered[index]
        if (!line) continue
        const accepted = writeText(line.stream, line.text)
        if (!accepted) {
          // 当前行已被 writer 接受（write 返回 false 表示缓冲已满，不代表丢弃），
          // 只把同一项剩下的行补回队头，等 drain 后继续写，避免丢 stderr 脚注。
          for (let rest = rendered.length - 1; rest > index; rest -= 1) {
            const pending = rendered[rest]
            if (pending) lane.queue.unshift({ type: 'line', line: pending })
          }
          if (!degraded) pauseOn(line.stream)
          return
        }
      }
    }
  }

  function pumpAll(): void {
    if (degraded || disposed) return
    for (const lane of lanes.values()) {
      if (paused) break
      pumpLane(lane)
    }
    maybeResolveFlush()
  }

  function enqueueItems(lane: Lane, items: readonly DisplayItem[]): void {
    for (const item of items) {
      if (item.kind === 'tool-progress') {
        const tail = lane.queue[lane.queue.length - 1]
        if (
          tail &&
          tail.type === 'progress' &&
          tail.item.kind === 'tool-progress' &&
          tail.item.callId === item.callId
        ) {
          lane.queue[lane.queue.length - 1] = { type: 'progress', item }
        } else {
          lane.queue.push({ type: 'progress', item })
        }
        continue
      }
      if (item.kind === 'assistant-delta') {
        const tail = lane.queue[lane.queue.length - 1]
        if (tail && tail.type === 'delta') {
          tail.text += item.text
        } else {
          lane.queue.push({ type: 'delta', text: item.text, ready: deltaFlushMs <= 0 })
        }
        if (deltaFlushMs > 0) scheduleDeltaFlush()
        continue
      }
      // 任何非 delta 项入队前，先让前面的 delta 就绪，保持到达顺序（OUT-ORDER-1）。
      markDeltasReady(lane)
      lane.queue.push({ type: 'item', item })
    }
  }

  function enqueueProjectionFallback(lane: Lane, eventType: string): void {
    const item: DisplayItem = {
      kind: 'generic',
      eventType: String(eventType),
      payloadText: '[unavailable]',
      taskId: lane.taskId,
      channel: 'status',
      displaySeq: lane.state.nextDisplaySeq,
    }
    lane.state = { ...lane.state, nextDisplaySeq: lane.state.nextDisplaySeq + 1 }
    markDeltasReady(lane)
    lane.queue.push({ type: 'item', item })
  }

  function clearHeartbeat(lane: Lane): void {
    if (lane.heartbeatTimer !== undefined) {
      clearTimeout(lane.heartbeatTimer)
      lane.heartbeatTimer = undefined
    }
  }

  function armHeartbeat(lane: Lane): void {
    if (!heartbeat) return
    clearHeartbeat(lane)
    const { firstMs, intervalMs } = heartbeat
    if (firstMs <= 0) return
    const schedule = (delayMs: number, elapsedMs: number): void => {
      const timer = setTimeout(() => {
        lane.heartbeatTimer = undefined
        if (degraded || disposed || lane.closed) return
        const seconds = Math.max(1, Math.round(elapsedMs / 1000))
        lane.queue.push({
          type: 'line',
          line: { stream: 'err', text: `… 等待模型响应（已 ${seconds}s，Ctrl-C 取消）\n` },
        })
        pumpLane(lane)
        if (intervalMs > 0) schedule(intervalMs, elapsedMs + intervalMs)
      }, delayMs)
      unrefTimer(timer)
      lane.heartbeatTimer = timer
    }
    schedule(firstMs, firstMs)
  }

  function updateHeartbeat(lane: Lane, type: string): void {
    if (!heartbeat) return
    switch (type) {
      case 'model.requested':
        armHeartbeat(lane)
        return
      case 'model.responded':
      case 'retry.api':
      case 'tool.started':
      case 'task.completed':
      case 'task.failed':
      case 'task.cancelled':
        clearHeartbeat(lane)
        return
      default:
        return
    }
  }

  function onEvent(event: TaskEvent): void {
    if (degraded || disposed) return
    const lane = getLane(event.taskId)
    if (lane.closed) return
    try {
      const projected = projectEvent(lane.state, event, context)
      lane.state = projected.state
      enqueueItems(lane, projected.items)
    } catch {
      projectionErrors += 1
      enqueueProjectionFallback(lane, event.type)
    }
    updateHeartbeat(lane, event.type)
    pumpLane(lane)
  }

  function onTransient(event: TransientUiEvent): void {
    if (degraded || disposed) return
    const lane = getLane(event.taskId)
    if (lane.closed) return
    try {
      const projected = projectTransient(lane.state, event, context)
      lane.state = projected.state
      enqueueItems(lane, projected.items)
    } catch {
      projectionErrors += 1
    }
    pumpLane(lane)
  }

  function final(taskId: string, result: DriveResult): void {
    if (degraded || disposed) return
    const lane = getLane(taskId)
    if (lane.closed) return
    clearHeartbeat(lane)
    try {
      const projected = projectFinal(lane.state, result, context)
      lane.state = projected.state
      enqueueItems(lane, projected.items)
    } catch {
      projectionErrors += 1
    }
    lane.closed = true
    pumpLane(lane)
  }

  function flush(): Promise<void> {
    if (degraded || disposed) {
      dispose()
      return Promise.resolve()
    }
    for (const lane of lanes.values()) markDeltasReady(lane)
    clearDeltaTimer()
    if (!paused) pumpAll()
    if (degraded || (paused === false && allDrained())) {
      dispose()
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      flushWaiters.push(resolve)
    })
  }

  return {
    onEvent,
    onTransient,
    final,
    flush,
    diagnostics: () => ({ projectionErrors, degraded, paused }),
  }
}
