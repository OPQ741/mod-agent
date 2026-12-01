#!/usr/bin/env node
/**
 * End-to-end Agent benchmark.
 *
 * Unlike bench-tui.mjs, this exercises the real CLI -> Runtime -> ModelGateway ->
 * tool executor -> SQLite/event pipeline with an offline ScriptedProvider.
 * It is a regression signal, not a substitute for profiling against live models.
 *
 * Usage: npm run bench:agent
 * Environment:
 *   AGENT_BENCH_FILES  number of source files in the synthetic workspace (default 1000)
 *   AGENT_BENCH_READS  number of real repo.read_file calls per run (default 30)
 *   AGENT_BENCH_RUNS   independent CLI sessions (default 3)
 */
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const distCli = path.join(repoRoot, "dist", "cli", "index.js")
const distIo = path.join(repoRoot, "dist", "cli", "io.js")

function boundedInt(name, fallback, max) {
  const parsed = Number(process.env[name])
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(max, Math.floor(parsed)) : fallback
}

function percentile(values, fraction) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

function nanosecondsToMilliseconds(value) {
  return Number.isFinite(value) ? Number((value / 1_000_000).toFixed(3)) : 0
}

async function main() {
  await fs.access(distCli).catch(() => {
    throw new Error("dist/cli/index.js not found; run npm run build first")
  })
  const { runCli } = await import(pathToFileURL(distCli).href)
  const { createMemoryIo } = await import(pathToFileURL(distIo).href)

  const fileCount = boundedInt("AGENT_BENCH_FILES", 1_000, 10_000)
  const readCount = boundedInt("AGENT_BENCH_READS", 30, 100)
  const runCount = boundedInt("AGENT_BENCH_RUNS", 3, 10)
  const durations = []
  const runs = []
  let peakRssBytes = process.memoryUsage().rss
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 })
  const eventLoopUtilizationStart = performance.eventLoopUtilization()
  eventLoopDelay.enable()

  try {
    for (let run = 0; run < runCount; run += 1) {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mod-agent-bench-"))
      const workspace = path.join(tempRoot, "workspace")
      const homeDir = path.join(tempRoot, "home")
      await fs.mkdir(path.join(workspace, "src", "bench"), { recursive: true })
      await fs.mkdir(homeDir, { recursive: true })

      try {
        for (let index = 0; index < fileCount; index += 1) {
          const file = path.join(
            workspace,
            "src",
            "bench",
            `file-${String(index).padStart(5, "0")}.ts`,
          )
          await fs.writeFile(
            file,
            `// benchmark-marker ${index}\nexport const value${index} = ${index}\n`,
            "utf8",
          )
        }

        const steps = [
          ...Array.from({ length: Math.min(readCount, fileCount) }, (_, index) => ({
            type: "tool_use",
            callId: `bench-read-${run}-${index}`,
            toolName: "repo.read_file",
            args: {
              path: path.join(
                workspace,
                "src",
                "bench",
                `file-${String(index).padStart(5, "0")}.ts`,
              ),
              limit: 20,
            },
          })),
          { type: "final", summary: "offline benchmark completed" },
        ]
        const scriptPath = path.join(tempRoot, "script.json")
        await fs.writeFile(scriptPath, JSON.stringify(steps), "utf8")

        const baseIo = createMemoryIo()
        const startedAt = performance.now()
        const memorySampler = setInterval(() => {
          peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss)
        }, 10)
        memorySampler.unref?.()

        let exitCode
        try {
          exitCode = await runCli(
            [
              "--trust-workspace",
              "-p",
              "Inspect the requested benchmark files.",
              "--script",
              scriptPath,
              "--output-format",
              "json",
              "--mode",
              "edit",
              "--permission-mode",
              "bypassPermissions",
              "--no-validation",
              "--max-rounds",
              String(readCount + 5),
            ],
            { cwd: workspace, homeDir, env: {}, io: baseIo },
          )
        } finally {
          clearInterval(memorySampler)
        }
        const durationMs = performance.now() - startedAt
        peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss)
        const output = JSON.parse(baseIo.stdoutText())
        if (exitCode !== 0 || output.type !== "result") {
          throw new Error(
            `Agent benchmark run ${run + 1} failed (exit=${exitCode}):\n` +
              `stderr: ${baseIo.stderrText().slice(-1000)}\n` +
              `stdout: ${baseIo.stdoutText().slice(-2000)}`,
          )
        }

        durations.push(durationMs)
        runs.push({
          run: run + 1,
          durationMs: Number(durationMs.toFixed(2)),
          turns: output.num_turns ?? null,
          toolCalls: output.usage?.toolCalls ?? null,
          exitCode,
        })
      } finally {
        await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
      }
    }
  } finally {
    eventLoopDelay.disable()
  }

  const eventLoopUtilization = performance.eventLoopUtilization(eventLoopUtilizationStart)
  process.stdout.write(
    JSON.stringify(
      {
        benchmark: "end-to-end-agent-cli",
        fileCount,
        readCount: Math.min(readCount, fileCount),
        runCount,
        durationMs: {
          min: Number(Math.min(...durations).toFixed(2)),
          median: Number(percentile(durations, 0.5).toFixed(2)),
          p95: Number(percentile(durations, 0.95).toFixed(2)),
          max: Number(Math.max(...durations).toFixed(2)),
        },
        eventLoopDelayMs: {
          p50: nanosecondsToMilliseconds(eventLoopDelay.percentile(50)),
          p95: nanosecondsToMilliseconds(eventLoopDelay.percentile(95)),
          max: nanosecondsToMilliseconds(eventLoopDelay.max),
        },
        eventLoopUtilization: Number(eventLoopUtilization.utilization.toFixed(4)),
        peakRssBytes,
        finalHeapUsedBytes: process.memoryUsage().heapUsed,
        runs,
      },
      null,
      2,
    ) + "\n",
  )
}

main().catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`Agent benchmark failed: ${message}\n`)
  process.exitCode = 1
})
