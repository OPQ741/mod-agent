#!/usr/bin/env node
/**
 * Long-running, offline Runtime endurance soak.
 *
 * This is deliberately opt-in (not part of normal CI): by default it runs for
 * 30 minutes, repeatedly creates/completes tasks through the real Runtime,
 * persists them in SQLite, and periodically closes/reopens the database.
 *
 * Usage:
 *   npm run soak:runtime
 *   AGENT_SOAK_DURATION_MS=60000 AGENT_SOAK_MAX_TASKS=100 npm run soak:runtime
 *
 * Environment:
 *   AGENT_SOAK_DURATION_MS  wall-clock ceiling (default 30m; max 6h)
 *   AGENT_SOAK_MAX_TASKS    optional task-count ceiling (default unlimited)
 *   AGENT_SOAK_REOPEN_EVERY close/reopen SQLite after N tasks (default 100)
 *   AGENT_SOAK_MAX_RSS_MB    fail above this RSS limit (default 1024; 0 disables)
 *   AGENT_SOAK_MAX_HEAP_MB   fail above this heap limit (default 512; 0 disables)
 */
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const distRoot = path.join(repoRoot, "dist")

function boundedInt(name, fallback, min, max) {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

async function main() {
  const durationMs = boundedInt(
    "AGENT_SOAK_DURATION_MS",
    30 * 60 * 1_000,
    1_000,
    6 * 60 * 60 * 1_000,
  )
  const maxTasks = boundedInt("AGENT_SOAK_MAX_TASKS", 0, 0, 1_000_000)
  const reopenEvery = boundedInt("AGENT_SOAK_REOPEN_EVERY", 100, 1, 10_000)
  const maxRssMb = boundedInt("AGENT_SOAK_MAX_RSS_MB", 1_024, 0, 16_384)
  const maxHeapMb = boundedInt("AGENT_SOAK_MAX_HEAP_MB", 512, 0, 8_192)

  await fs.access(path.join(distRoot, "runtime", "runtime.js")).catch(() => {
    throw new Error("dist runtime not found; run npm run build first")
  })

  const [
    { AgentRuntime },
    { ScriptedProvider, final },
    { SqliteStore },
    { DEFAULT_SETTINGS },
    { Logger, Metrics },
  ] = await Promise.all([
    import(pathToFileURL(path.join(distRoot, "runtime", "runtime.js")).href),
    import(pathToFileURL(path.join(distRoot, "model", "scripted.js")).href),
    import(pathToFileURL(path.join(distRoot, "store", "sqlite.js")).href),
    import(pathToFileURL(path.join(distRoot, "config", "settings.js")).href),
    import(pathToFileURL(path.join(distRoot, "observability", "logger.js")).href),
  ])

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mod-agent-runtime-soak-"))
  const workspaceRoot = path.join(tempRoot, "workspace")
  const databaseFile = path.join(tempRoot, "state", "runtime.sqlite")
  await fs.mkdir(workspaceRoot, { recursive: true })

  const eventLoop = monitorEventLoopDelay({ resolution: 20 })
  eventLoop.enable()
  const startedAt = performance.now()
  const initialMemory = process.memoryUsage()
  let peakRssBytes = initialMemory.rss
  let peakHeapUsedBytes = initialMemory.heapUsed
  let completedTasks = 0
  let reopenCount = 0
  let lastTaskId
  let store
  let runtime
  let provider

  const openRuntime = async () => {
    const opened = await SqliteStore.open(databaseFile)
    if (!opened.store) throw new Error(`SQLite open failed: ${opened.reason ?? "unknown error"}`)
    store = opened.store
    provider = new ScriptedProvider([])
    runtime = await AgentRuntime.create({
      workspaceRoot,
      settings: DEFAULT_SETTINGS,
      provider,
      store,
      logger: new Logger({ level: "error", sink: () => {} }),
      metrics: new Metrics(),
    })
  }

  const closeRuntime = async () => {
    if (runtime) {
      await runtime.close()
      runtime = undefined
      store = undefined
      provider = undefined
    } else if (store) {
      await store.close()
      store = undefined
      provider = undefined
    }
  }

  try {
    await openRuntime()
    while (
      performance.now() - startedAt < durationMs &&
      (maxTasks === 0 || completedTasks < maxTasks)
    ) {
      provider.append(final(`offline soak task ${completedTasks + 1} completed`))
      lastTaskId = await runtime.createTask({
        title: `runtime soak ${completedTasks + 1}`,
        userRequest: "Complete this offline Runtime endurance-check task.",
        mode: "edit",
      })

      const iterator = runtime.run(lastTaskId)
      let outcome
      for (;;) {
        const next = await iterator.next()
        if (next.done) {
          outcome = next.value
          break
        }
      }

      const state = await store.getTask(lastTaskId)
      const events = await store.readAllEvents(lastTaskId)
      if (outcome.status !== "completed" || state?.status !== "completed") {
        throw new Error(
          [
            `Task ${lastTaskId} did not complete`,
            `outcome=${outcome.status}`,
            `state=${state?.status ?? "missing"}`,
          ].join(" "),
        )
      }
      for (let index = 0; index < events.length; index += 1) {
        if (events[index]?.seq !== index + 1) {
          throw new Error(`Task ${lastTaskId} has a broken event sequence at index ${index}`)
        }
      }

      completedTasks += 1
      const memory = process.memoryUsage()
      peakRssBytes = Math.max(peakRssBytes, memory.rss)
      peakHeapUsedBytes = Math.max(peakHeapUsedBytes, memory.heapUsed)
      if (maxRssMb > 0 && memory.rss > maxRssMb * 1024 * 1024) {
        throw new Error(`RSS limit exceeded: ${memory.rss} bytes > ${maxRssMb} MiB`)
      }
      if (maxHeapMb > 0 && memory.heapUsed > maxHeapMb * 1024 * 1024) {
        throw new Error(`Heap limit exceeded: ${memory.heapUsed} bytes > ${maxHeapMb} MiB`)
      }

      if (completedTasks % reopenEvery === 0) {
        await closeRuntime()
        await openRuntime()
        reopenCount += 1
        const persisted = await store.getTask(lastTaskId)
        if (!persisted || persisted.status !== "completed") {
          throw new Error(`Task ${lastTaskId} was lost across SQLite close/reopen`)
        }
      }
    }

    await closeRuntime()
    await openRuntime()
    if (lastTaskId) {
      const persisted = await store.getTask(lastTaskId)
      if (!persisted || persisted.status !== "completed") {
        throw new Error(`Final task ${lastTaskId} was not durable after final reopen`)
      }
    }

    const elapsedMs = performance.now() - startedAt
    eventLoop.disable()
    process.stdout.write(
      JSON.stringify(
        {
          benchmark: "runtime-sqlite-endurance-soak",
          completedTasks,
          reopenEvery,
          reopenCount,
          elapsedMs: Number(elapsedMs.toFixed(2)),
          durationLimitMs: durationMs,
          maxTasks: maxTasks || null,
          memoryLimitsMiB: { rss: maxRssMb || null, heap: maxHeapMb || null },
          peakRssBytes,
          peakHeapUsedBytes,
          finalMemory: process.memoryUsage(),
          eventLoopDelayMs: {
            p50: Number((eventLoop.percentile(50) / 1e6).toFixed(3)),
            p95: Number((eventLoop.percentile(95) / 1e6).toFixed(3)),
            max: Number((eventLoop.max / 1e6).toFixed(3)),
          },
          databaseBytes: (await fs.stat(databaseFile)).size,
          lastTaskId: lastTaskId ?? null,
          status: "passed",
        },
        null,
        2,
      ) + "\n",
    )
  } finally {
    eventLoop.disable()
    await closeRuntime().catch(() => {})
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

main().catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`Runtime endurance soak failed: ${message}\n`)
  process.exitCode = 1
})
