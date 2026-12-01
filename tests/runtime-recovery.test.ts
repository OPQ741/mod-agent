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
})
