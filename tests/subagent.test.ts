import { afterEach, describe, expect, it } from "vitest"

import {
  collect,
  createTempWorkspace,
  createTestRuntime,
  settingsWith,
  type TempWorkspace,
} from "./helpers.js"
import { final, toolUse } from "../src/model/scripted.js"

const workspaces: TempWorkspace[] = []

afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.cleanup()
})

describe("agent.spawn 子 Agent", () => {
  it("父任务拿到独立子任务的摘要，子任务以 plan 模式落库", async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write("src/a.ts", "export const a = 1\n")

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: "edit",
        permissionMode: "bypassPermissions",
        permissions: { allow: ["agent.spawn"], ask: [], deny: [] },
      }),
      script: [
        toolUse("agent.spawn", { task: "find where a is used", maxRounds: 3 }),
        final("child summary: a is exported from src/a.ts"),
        final("parent done"),
      ],
    })
    const taskId = await runtime.createTask({
      title: "parent",
      userRequest: "investigate",
      mode: "edit",
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe("completed")
    const tasks = await runtime.store.listTasks()
    const child = tasks.find((task) => task.title.startsWith("subagent:"))
    expect(child).toMatchObject({ mode: "plan", status: "completed" })
    expect(child?.userRequest).toBe("find where a is used")

    const parentMessages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(parentMessages).toContain("child summary: a is exported from src/a.ts")
    await runtime.close()
  })

  it("子 Agent 的工具面只有只读工具，不能递归 spawn", async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write("src/a.ts", "export const a = 1\n")

    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({
        mode: "edit",
        permissionMode: "bypassPermissions",
        permissions: { allow: ["agent.spawn"], ask: [], deny: [] },
      }),
      script: [
        toolUse("agent.spawn", { task: "recon", maxRounds: 2 }),
        toolUse("agent.spawn", { task: "nested" }),
        final("child could not recurse"),
        final("parent done"),
      ],
    })
    const taskId = await runtime.createTask({
      title: "parent",
      userRequest: "investigate",
      mode: "edit",
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe("completed")
    const messages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(messages).toContain("agent.spawn")
    // 子 Agent 的 plan 工具表里没有 agent.spawn；模型请求它会得到 TOOL_NOT_FOUND
    const child = (await runtime.store.listTasks()).find((task) =>
      task.title.startsWith("subagent:"),
    )
    expect(child).toBeDefined()
    const childMessages = JSON.stringify(await runtime.store.getMessages(child!.id))
    expect(childMessages).toContain("not available in the current task mode")
    expect(await runtime.store.listTasks()).toHaveLength(2)
    await runtime.close()
  })
})
