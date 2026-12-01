#!/usr/bin/env node
/**
 * Store event persistence benchmark.
 *
 * Measures appendEvents batch latency for the real SQLite and in-memory stores.
 * This is an offline microbenchmark: it does not call a model provider and does
 * not claim to represent end-to-end task latency.
 *
 * Usage: npm run bench:store
 * Environment:
 *   STORE_BENCH_BATCH_SIZE  events per transaction/batch (default 250)
 *   STORE_BENCH_BATCHES     batches per store (default 20)
 */
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const distStore = path.join(repoRoot, "dist", "store")
const distContracts = path.join(repoRoot, "dist", "shared", "contracts.js")

function boundedInt(name, fallback, max) {
  const parsed = Number(process.env[name])
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(max, parsed) : fallback
}

function percentile(values, fraction) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

function summarize(values) {
  const totalMs = values.reduce((sum, value) => sum + value, 0)
  return {
    batchLatencyMs: {
      min: Number(Math.min(...values).toFixed(3)),
      p50: Number(percentile(values, 0.5).toFixed(3)),
      p95: Number(percentile(values, 0.95).toFixed(3)),
      max: Number(Math.max(...values).toFixed(3)),
      mean: Number((totalMs / values.length).toFixed(3)),
    },
    totalAppendMs: Number(totalMs.toFixed(3)),
  }
}

function createEvents(taskId, startSeq, count) {
  const timestamp = new Date().toISOString()
  return Array.from({ length: count }, (_, index) => {
    const seq = startSeq + index
    return {
      eventId: `${taskId}:${seq}`,
      taskId,
      seq,
      type: "tool.progress",
      timestamp,
      payload: {
        callId: "benchmark-call",
        stream: "stdout",
        text: `benchmark output chunk ${seq}`,
      },
      parentCallId: null,
    }
  })
}

async function benchmarkStore(name, store, batchSize, batchCount, peak, budget, createUsage) {
  const taskId = `store-benchmark-${name}`
  await store.createTask({
    id: taskId,
    title: "Store persistence benchmark",
    userRequest: "Measure event append throughput",
    mode: "edit",
    status: "executing",
    workspaceRoot: process.cwd(),
    budget: { ...budget },
    usage: createUsage(0),
  })

  const latencies = []
  const totalEvents = batchSize * batchCount
  const loopDelay = monitorEventLoopDelay({ resolution: 10 })
  loopDelay.enable()
  const startedAt = performance.now()

  try {
    for (let batch = 0; batch < batchCount; batch += 1) {
      const events = createEvents(taskId, batch * batchSize + 1, batchSize)
      const batchStartedAt = performance.now()
      const result = await store.appendEvents(taskId, events)
      latencies.push(performance.now() - batchStartedAt)
      if (result.seq !== (batch + 1) * batchSize) {
        throw new Error(`${name} store returned unexpected sequence ${result.seq}`)
      }
      peak.rssBytes = Math.max(peak.rssBytes, process.memoryUsage().rss)
      if (batch % 2 === 1) await new Promise((resolve) => setImmediate(resolve))
    }
  } finally {
    loopDelay.disable()
  }

  const elapsedMs = performance.now() - startedAt
  const delayMs = (value) => Number((value / 1_000_000).toFixed(3))
  return {
    store: name,
    totalEvents,
    batchSize,
    batchCount,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    eventsPerSecond: Number((totalEvents / (elapsedMs / 1_000)).toFixed(1)),
    ...summarize(latencies),
    eventLoopDelaySamples: loopDelay.count,
    eventLoopDelayMs:
      loopDelay.count > 0
        ? {
            p50: delayMs(loopDelay.percentile(50)),
            p95: delayMs(loopDelay.percentile(95)),
            max: delayMs(loopDelay.max),
          }
        : null,
  }
}

async function main() {
  await fs.access(path.join(repoRoot, "dist", "store", "sqlite.js")).catch(() => {
    throw new Error("dist/store/sqlite.js not found; run npm run build first")
  })

  const [{ SqliteStore }, { MemoryStore }, contracts] = await Promise.all([
    import(pathToFileURL(path.join(distStore, "sqlite.js")).href),
    import(pathToFileURL(path.join(distStore, "memory.js")).href),
    import(pathToFileURL(distContracts).href),
  ])
  const batchSize = boundedInt("STORE_BENCH_BATCH_SIZE", 250, 2_000)
  const batchCount = boundedInt("STORE_BENCH_BATCHES", 20, 100)
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mod-agent-store-bench-"))
  const sqliteFile = path.join(tempRoot, "state.sqlite")
  const sqliteOpened = await SqliteStore.open(sqliteFile)
  if (!sqliteOpened.store) throw new Error(sqliteOpened.reason ?? "Unable to open SQLite store")

  const sqlite = sqliteOpened.store
  const memory = new MemoryStore()
  const peak = { rssBytes: process.memoryUsage().rss }

  try {
    const sqliteResult = await benchmarkStore(
      "sqlite",
      sqlite,
      batchSize,
      batchCount,
      peak,
      contracts.DEFAULT_BUDGET,
      contracts.createUsage,
    )
    const memoryResult = await benchmarkStore(
      "memory",
      memory,
      batchSize,
      batchCount,
      peak,
      contracts.DEFAULT_BUDGET,
      contracts.createUsage,
    )
    process.stdout.write(
      JSON.stringify(
        {
          benchmark: "store-event-append",
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          totalEventsPerStore: batchSize * batchCount,
          peakRssBytes: peak.rssBytes,
          results: [sqliteResult, memoryResult],
        },
        null,
        2,
      ) + "\n",
    )
  } finally {
    await Promise.all([sqlite.close(), memory.close()])
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

main().catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`Store benchmark failed: ${message}\n`)
  process.exitCode = 1
})
