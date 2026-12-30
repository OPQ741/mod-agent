import { performance } from 'node:perf_hooks'

// `dist/cli/tui.js` 是构建产物，没有 .d.ts：这里只声明 bench 用到的导出形状
// （跑之前先 `pnpm run build`）。
interface BenchIo {
  isTty: boolean
  out(text: string): void
  err(text: string): void
  ask(): Promise<null>
  close(): void
}

interface BenchEvent {
  eventId: string
  taskId: string
  seq: number
  timestamp: string
  type: string
  payload: Record<string, unknown>
}

interface BenchTui {
  event(event: BenchEvent): void
  close(): void
}

type CreateScrollbackTuiIo = (
  io: BenchIo,
  options: {
    workspace: string
    mode: string
    columns: number
    rows: number
    attachResize: boolean
  },
) => BenchTui

const tuiEntry = new URL('../../dist/cli/tui.js', import.meta.url).href
const { createScrollbackTuiIo } = (await import(tuiEntry)) as {
  createScrollbackTuiIo: CreateScrollbackTuiIo
}

const requestedCount = Number(process.env.TUI_BENCH_EVENTS)
const eventCount =
  Number.isFinite(requestedCount) && requestedCount > 0
    ? Math.min(100_000, Math.floor(requestedCount))
    : 10_000
let capturedBytes = 0
const base: BenchIo = {
  isTty: true,
  out(text: string): void {
    capturedBytes += Buffer.byteLength(text)
  },
  err(text: string): void {
    capturedBytes += Buffer.byteLength(text)
  },
  async ask() {
    return null
  },
  close() {},
}
const tui = createScrollbackTuiIo(base, {
  workspace: '/tmp/mod-agent-tui-benchmark',
  mode: 'edit',
  columns: 120,
  rows: 32,
  attachResize: false,
})

const memoryBefore = process.memoryUsage()
const startedAt = performance.now()
for (let index = 0; index < eventCount; index += 1) {
  const cycle = Math.floor(index / 4)
  const callId = `call-${cycle}`
  const common = {
    eventId: `bench:${index + 1}`,
    taskId: 'tui-benchmark',
    seq: index + 1,
    timestamp: '2026-11-30T00:00:00.000Z',
  }

  switch (index % 4) {
    case 0:
      tui.event({
        ...common,
        type: 'agent.message_delta',
        payload: { turn: cycle + 1, text: `assistant delta ${cycle} ` },
      })
      break
    case 1:
      tui.event({
        ...common,
        type: 'tool.started',
        payload: { callId, tool: 'command.run', risk: 'execute' },
      })
      break
    case 2:
      tui.event({
        ...common,
        type: 'tool.progress',
        payload: { callId, tool: 'command.run', stream: 'stdout', text: `progress ${cycle}\n` },
      })
      break
    case 3:
      tui.event({
        ...common,
        type: 'tool.completed',
        payload: { callId, tool: 'command.run', status: 'succeeded', durationMs: 8 },
      })
      break
  }
}
const dispatchMs = performance.now() - startedAt
await new Promise((resolve) => setTimeout(resolve, 60))
const totalMs = performance.now() - startedAt
tui.close()
const memoryAfter = process.memoryUsage()

process.stdout.write(
  JSON.stringify(
    {
      eventCount,
      dispatchMs: Number(dispatchMs.toFixed(2)),
      totalMs: Number(totalMs.toFixed(2)),
      eventsPerSecond: Math.round(eventCount / (dispatchMs / 1_000)),
      capturedBytes,
      heapUsedBeforeBytes: memoryBefore.heapUsed,
      heapUsedAfterBytes: memoryAfter.heapUsed,
      heapUsedDeltaBytes: memoryAfter.heapUsed - memoryBefore.heapUsed,
      rssBeforeBytes: memoryBefore.rss,
      rssAfterBytes: memoryAfter.rss,
      rssDeltaBytes: memoryAfter.rss - memoryBefore.rss,
    },
    null,
    2,
  ) + '\n',
)
