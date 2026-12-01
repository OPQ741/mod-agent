import { spawn } from "node:child_process"
import { once } from "node:events"
import { describe, expect, it } from "vitest"
import { AgentRuntime } from "../src/runtime/runtime.js"
import { final } from "../src/model/scripted.js"
import type { ToolCallRecord } from "../src/store/types.js"
import {
  collect,
  createTempWorkspace,
  Metrics,
  noopLogger,
  ScriptedProvider,
  settingsWith,
} from "./helpers.js"

describe("Runtime · SQLite process recovery", () => {
  it("recovers an interrupted task and marks non-idempotent outcomes unknown after reopen", async () => {
    const ws = await createTempWorkspace("runtime-recovery-")
    const sqliteFile = ws.abs("agent-state.sqlite")
    const createRuntime = () =>
      AgentRuntime.create({
        workspaceRoot: ws.root,
        sqliteFile,
        settings: settingsWith({ permissionMode: "acceptEdits" }),
        provider: new ScriptedProvider([final("recovered")]),
        logger: noopLogger(),
        metrics: new Metrics(),
      })

    let crashedRuntime: AgentRuntime | undefined
    let recoveredRuntime: AgentRuntime | undefined
    try {
      crashedRuntime = await createRuntime()
      const taskId = await crashedRuntime.createTask({
        title: "recover after process exit",
        userRequest: "Continue the interrupted task",
        mode: "edit",
      })

      const task = await crashedRuntime.store.getTask(taskId)
      if (!task) throw new Error("task fixture missing")
      await crashedRuntime.store.updateTask(taskId, { status: "executing" }, task.stateVersion)

      const openCall: ToolCallRecord = {
        id: "call_interrupted_non_idempotent",
        taskId,
        toolName: "command.run",
        inputHash: "input-hash",
        idempotencyKey: "side-effect-key",
        idempotency: "non_idempotent",
        status: "started",
        startedAt: "2026-12-01T00:00:00.000Z",
        retryCount: 0,
      }
      await crashedRuntime.store.startToolCall(openCall)

      // A crashed process leaves its persisted lease behind until its TTL expires.
      // Use an old acquisition time to exercise the same takeover path deterministically.
      expect(
        await crashedRuntime.store.acquireTaskLease(
          taskId,
          "crashed-process-owner",
          30_000,
          new Date("2020-01-01T00:00:00.000Z"),
        ),
      ).toBe(true)

      // Closing the SQLite handle models process teardown while preserving on-disk state.
      await crashedRuntime.close()
      crashedRuntime = undefined

      recoveredRuntime = await createRuntime()
      const result = await recoveredRuntime.resume(taskId)

      expect(result).toEqual({
        resumed: true,
        openCalls: 1,
        unknownOutcomes: ["call_interrupted_non_idempotent"],
      })
      expect(await recoveredRuntime.store.openToolCalls(taskId)).toEqual([])

      const events = await recoveredRuntime.store.readAllEvents(taskId)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "task.status_changed",
          payload: expect.objectContaining({
            reason: "recovered_after_process_exit",
            unknownOutcomes: ["call_interrupted_non_idempotent"],
          }),
        }),
      )

      const { outcome } = await collect(recoveredRuntime.run(taskId))
      expect(outcome.status).toBe("completed")
    } finally {
      await recoveredRuntime?.close()
      await crashedRuntime?.close()
      await ws.cleanup()
    }
  })
  it("recovers SQLite state after a child process is force-killed", async () => {
    const ws = await createTempWorkspace("runtime-hard-kill-")
    const sqliteFile = ws.abs("agent-state.sqlite")
    const now = new Date()
    const createRuntime = () =>
      AgentRuntime.create({
        workspaceRoot: ws.root,
        sqliteFile,
        settings: settingsWith({ permissionMode: "acceptEdits" }),
        provider: new ScriptedProvider([final("recovered after hard kill")]),
        logger: noopLogger(),
        metrics: new Metrics(),
        now: () => new Date(now.getTime() + 31_000),
      })

    let runtime: AgentRuntime | undefined
    let child: ReturnType<typeof spawn> | undefined
    try {
      runtime = await AgentRuntime.create({
        workspaceRoot: ws.root,
        sqliteFile,
        settings: settingsWith({ permissionMode: "acceptEdits" }),
        provider: new ScriptedProvider([final("recovered after hard kill")]),
        logger: noopLogger(),
        metrics: new Metrics(),
        now: () => now,
      })
      const taskId = await runtime.createTask({
        title: "recover after SIGKILL",
        userRequest: "Continue after the worker exits",
        mode: "edit",
      })
      await runtime.close()
      runtime = undefined

      const script = [
        'import { DatabaseSync } from "node:sqlite"',
        "const [databasePath, taskId, timestamp] = process.argv.slice(1)",
        "const db = new DatabaseSync(databasePath)",
        "const now = new Date(Number(timestamp))",
        "const expires = new Date(now.getTime() + 30_000)",
        'db.prepare("UPDATE coding_tasks SET status = ?, state_version = state_version + 1, updated_at = ? WHERE id = ?").run("executing", now.toISOString(), taskId)',
        'db.prepare("INSERT INTO task_leases (task_id, owner_id, acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(taskId, "hard-killed-process", now.toISOString(), now.toISOString(), expires.toISOString())',
        'db.prepare("INSERT INTO tool_calls (id, task_id, tool_name, input_hash, idempotency_key, idempotency, status, started_at, retry_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("call_hard_killed", taskId, "command.run", "input-hash", "side-effect-key", "non_idempotent", "started", now.toISOString(), 0)',
        'process.stdout.write("ready\\n")',
        "setInterval(() => {}, 1_000)",
      ].join("\n")
      child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, sqliteFile, taskId, String(now.getTime())],
        { stdio: ["ignore", "pipe", "pipe"] },
      )

      await new Promise<void>((resolve, reject) => {
        let output = ""
        const timeout = setTimeout(
          () => reject(new Error("SQLite crash fixture did not start")),
          10_000,
        )
        const onData = (chunk: string): void => {
          output += chunk
          if (output.includes("ready")) {
            clearTimeout(timeout)
            child?.stdout?.off("data", onData)
            resolve()
          }
        }
        child?.stdout?.setEncoding("utf8")
        child?.stdout?.on("data", onData)
        child?.once("error", (error) => {
          clearTimeout(timeout)
          reject(error)
        })
        child?.once("exit", (code) => {
          if (!output.includes("ready")) {
            clearTimeout(timeout)
            reject(new Error("SQLite crash fixture exited before becoming ready: " + code))
          }
        })
      })

      const exited = once(child, "exit")
      expect(child.kill("SIGKILL")).toBe(true)
      await exited

      runtime = await createRuntime()
      const result = await runtime.resume(taskId)
      expect(result).toEqual({
        resumed: true,
        openCalls: 1,
        unknownOutcomes: ["call_hard_killed"],
      })
      expect(await runtime.store.openToolCalls(taskId)).toEqual([])

      const { outcome } = await collect(runtime.run(taskId))
      expect(outcome.status).toBe("completed")
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGKILL")
        await exited
      }
      await runtime?.close()
      await ws.cleanup()
    }
  })
})
