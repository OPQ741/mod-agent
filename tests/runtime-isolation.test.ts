/**
 * Runtime 的**任务隔离**与**单飞锁**（可靠性基线 P1）。
 *
 * 背景：`AgentRuntime` 是 CLI 与 SDK 共用的内核。一旦上层把它交给调度器
 * 同时跑多个任务，任何"runtime 级"的可变状态都会变成跨任务污染：
 *
 * - 计划模式曾是 `private planModeActive`：任务 A 进入后没来得及退出，
 *   任务 B 的下一次请求也变成只读，而且没有任何报错；
 * - 延迟工具激活曾是 runtime 级 Set：A 激活的 schema 会出现在 B 的工具表里；
 * - 同一个 taskId 可以同时跑两个循环：事件 seq 按"已有事件数 + 1"分配，
 *   两边会撞序号、重复工具副作用、互相覆盖任务状态。
 *
 * 这三条都靠"任务结束即销毁任务级状态 + 同一 taskId 只允许一个循环"收口。
 * 这里断言的都是**用户可观察结果**：模型这一轮到底看到了哪些工具、
 * 工具到底有没有执行、第二个循环有没有被拒绝。
 */

import { mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  collect,
  createTempWorkspace,
  createTestRuntime,
  settingsWith,
  MemoryStore,
  Metrics,
  noopLogger,
  ScriptedProvider,
  type TempWorkspace,
} from "./helpers.js"
import { final, toolUse } from "../src/model/scripted.js"
import type { ModelProvider, ModelRequest, ModelResponse } from "../src/model/types.js"
import { AgentRuntime } from "../src/runtime/runtime.js"
import { SqliteStore } from "../src/store/sqlite.js"

const workspaces: TempWorkspace[] = []

afterEach(async () => {
  while (workspaces.length > 0) {
    const ws = workspaces.pop()
    if (ws) await ws.cleanup()
  }
})

async function workspace(): Promise<TempWorkspace> {
  const ws = await createTempWorkspace()
  workspaces.push(ws)
  return ws
}

describe("Runtime · 任务级状态隔离", () => {
  it("任务 A 的计划模式与延迟激活都不会泄漏给任务 B", async () => {
    const ws = await workspace()
    const seen: string[][] = []
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [
        // 任务 A：先激活延迟工具，再进入计划模式，最后**不退出**就交付
        toolUse("tool_search", { query: "plan" }),
        toolUse("plan.enter_plan_mode", { reason: "multi-file change" }),
        final("A done"),
        // 任务 B：只跑一轮 final
        final("B done"),
      ],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      onRequest: (request: ModelRequest) => seen.push(request.tools.map((tool) => tool.name)),
    })

    const taskA = await runtime.createTask({ title: "A", userRequest: "plan it", mode: "edit" })
    const { outcome: outcomeA } = await collect(runtime.run(taskA))
    expect(outcomeA.status).toBe("completed")

    // 第一轮：延迟工具还没激活，只以名字形式出现在系统提示词里
    expect(seen[0]).not.toContain("plan.enter_plan_mode")
    // tool_search 之后：下一轮必须带完整 schema（否则激活等于没做）
    expect(seen[1]).toContain("plan.enter_plan_mode")
    // 计划模式在"进入"那一轮**执行后**生效：再下一轮的装配里写工具已被收走
    expect(seen[2]).not.toContain("repo.write_file")

    const taskB = await runtime.createTask({ title: "B", userRequest: "edit it", mode: "edit" })
    const { outcome: outcomeB } = await collect(runtime.run(taskB))
    expect(outcomeB.status).toBe("completed")

    // 任务 B 是独立任务：计划模式必须已解除，延迟激活也不能继承
    expect(seen[3]).toContain("repo.write_file")
    expect(seen[3]).not.toContain("plan.enter_plan_mode")
  })

  it("模型点名未激活的延迟工具：不执行，并提示先 tool_search", async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [
        // 跳过 tool_search，直接调用延迟工具
        toolUse("plan.enter_plan_mode", { reason: "skip activation" }),
        final("done"),
      ],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
    })
    const taskId = await runtime.createTask({ title: "t", userRequest: "x", mode: "edit" })
    const { events, outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe("completed")
    // 没有真正执行：连 tool.started 都不该出现
    expect(events.some((event) => event.type === "tool.started")).toBe(false)
    // 回喂给模型的是可读的补救提示，而不是"未知工具"或静默成功
    const messages = await runtime.store.getMessages(taskId)
    expect(JSON.stringify(messages)).toContain("has not been activated")
    expect(JSON.stringify(messages)).toContain("tool_search")
  })
})

describe("Runtime · 并发独立任务压力", () => {
  it("12 个不同任务并发执行时状态、消息与事件序列互不污染", async () => {
    const ws = await workspace()
    const taskCount = 12
    const runtime = await createTestRuntime({
      workspace: ws,
      script: Array.from({ length: taskCount }, (_, index) => final(`result-${index}`)),
      settings: settingsWith({ permissionMode: "acceptEdits" }),
    })
    const taskIds: string[] = []
    for (let index = 0; index < taskCount; index += 1) {
      taskIds.push(
        await runtime.createTask({
          title: `parallel-${index}`,
          userRequest: `request-token-${index}-unique`,
          mode: "edit",
        }),
      )
    }

    const results = await Promise.all(taskIds.map((taskId) => collect(runtime.run(taskId))))
    expect(results).toHaveLength(taskCount)
    expect(results.every(({ outcome }) => outcome.status === "completed")).toBe(true)

    for (let index = 0; index < taskCount; index += 1) {
      const taskId = taskIds[index]!
      const state = await runtime.store.getTask(taskId)
      const messages = await runtime.store.getMessages(taskId)
      const events = await runtime.store.readAllEvents(taskId)
      expect(state?.status).toBe("completed")
      expect(JSON.stringify(messages)).toContain(`request-token-${index}-unique`)
      for (let other = 0; other < taskCount; other += 1) {
        if (other !== index) {
          expect(JSON.stringify(messages)).not.toContain(`request-token-${other}-unique`)
        }
      }
      expect(events.length).toBeGreaterThan(0)
      expect(events.map((event) => event.seq)).toEqual(
        [...events].map((event) => event.seq).sort((left, right) => left - right),
      )
      expect(new Set(events.map((event) => event.seq)).size).toBe(events.length)
    }
  })
})

describe("Runtime · 动态项目规则刷新", () => {
  it("任务运行期间规则文件内容变化时，下一轮注入新版本", async () => {
    const ws = await workspace()
    await ws.write("src/a.ts", "export const source = true")
    await ws.write("src/AGENTS.md", "SRC_RULE_V1")

    const seen: string[] = []
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [toolUse("repo.read_file", { path: ws.abs("src/a.ts") }), final("done")],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      onRequest: (request: ModelRequest, stepIndex: number) => {
        seen.push(JSON.stringify(request.messages))
        if (stepIndex === 0) writeFileSync(ws.abs("src/AGENTS.md"), "SRC_RULE_V2")
      },
    })
    const taskId = await runtime.createTask({
      title: "refresh changed rules",
      userRequest: "Update src/a.ts",
      mode: "edit",
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe("completed")
    expect(seen[0]).toContain("SRC_RULE_V1")
    expect(seen[1]).toContain("SRC_RULE_V2")
  })

  it("任务运行期间规则文件被删除时，下一轮标记旧规则不再适用", async () => {
    const ws = await workspace()
    await ws.write("src/a.ts", "export const source = true")
    await ws.write("src/AGENTS.md", "SRC_RULE_TO_REMOVE")

    const seen: string[] = []
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [toolUse("repo.read_file", { path: ws.abs("src/a.ts") }), final("done")],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      onRequest: (request: ModelRequest, stepIndex: number) => {
        seen.push(JSON.stringify(request.messages))
        if (stepIndex === 0) unlinkSync(ws.abs("src/AGENTS.md"))
      },
    })
    const taskId = await runtime.createTask({
      title: "remove stale rules",
      userRequest: "Update src/a.ts",
      mode: "edit",
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe("completed")
    expect(seen[0]).toContain("SRC_RULE_TO_REMOVE")
    expect(seen[1]).toContain("project rule no longer applies or is unavailable")
  })

  it("跨目录读取文件后，在下一轮请求中补充目标目录的 AGENTS.md", async () => {
    const ws = await workspace()
    await ws.write("src/a.ts", "export const source = true")
    await ws.write("docs/b.ts", "export const docs = true")
    await ws.write("AGENTS.md", "ROOT_RULE_MARKER")
    await ws.write("src/AGENTS.md", "SRC_RULE_MARKER")
    await ws.write("docs/AGENTS.md", "DOCS_RULE_MARKER")

    const seen: string[] = []
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [
        toolUse("repo.read_file", { path: ws.abs("src/a.ts") }),
        toolUse("repo.read_file", { path: ws.abs("docs/b.ts") }),
        final("done"),
      ],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      onRequest: (request: ModelRequest) => seen.push(JSON.stringify(request.messages)),
    })
    const taskId = await runtime.createTask({
      title: "cross-directory rules",
      userRequest: "Update src/a.ts",
      mode: "edit",
    })
    const { outcome } = await collect(runtime.run(taskId))

    expect(outcome.status).toBe("completed")
    expect(seen).toHaveLength(3)
    expect(seen[0]).toContain("SRC_RULE_MARKER")
    expect(seen[0]).not.toContain("DOCS_RULE_MARKER")
    expect(seen[1]).not.toContain("DOCS_RULE_MARKER")
    expect(seen[2]).toContain("DOCS_RULE_MARKER")
  })

  it("恢复任务时从持久化的 repo.read_file 调用重建动态规则上下文", async () => {
    const ws = await workspace()
    await ws.write("docs/b.ts", "export const docs = true")
    await ws.write("docs/AGENTS.md", "DOCS_RESUMED_RULE")

    const seen: string[] = []
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [final("continued")],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      onRequest: (request: ModelRequest) => seen.push(JSON.stringify(request.messages)),
    })
    const taskId = await runtime.createTask({
      title: "resume dynamic rules",
      userRequest: "Continue the previous implementation",
      mode: "edit",
    })
    const filePath = ws.abs("docs/b.ts")
    await runtime.store.appendMessages(taskId, [
      { role: "user", content: "Read docs/b.ts and continue." },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "previous-read-1",
            name: "repo.read_file",
            input: { path: filePath },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "previous-read-1",
        name: "repo.read_file",
        content: JSON.stringify({ path: filePath, content: "export const docs = true" }),
      },
    ])

    // 通过 Store 构造一个已暂停的持久化任务，模拟进程退出后再次恢复。
    const beforePause = await runtime.store.getTask(taskId)
    if (!beforePause) throw new Error("task fixture missing")
    await runtime.store.updateTask(taskId, { status: "paused" }, beforePause.stateVersion)
    const resumed = await runtime.resume(taskId)
    expect(resumed.resumed).toBe(true)

    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe("completed")
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain("DOCS_RESUMED_RULE")
  })

  it("does not restore rules through a symlink escaping the workspace", async () => {
    const ws = await workspace()
    await ws.write("docs/seed.ts", "export const seed = true")
    const outside = `${ws.root}-outside`
    mkdirSync(outside, { recursive: true })
    writeFileSync(path.join(outside, "AGENTS.md"), "OUTSIDE_SYMLINK_RULE")
    writeFileSync(path.join(outside, "outside.ts"), "export const outside = true")
    symlinkSync(outside, ws.abs("docs/linked"), process.platform === "win32" ? "junction" : "dir")

    try {
      const seen: string[] = []
      const runtime = await createTestRuntime({
        workspace: ws,
        script: [final("continued")],
        settings: settingsWith({ permissionMode: "acceptEdits" }),
        onRequest: (request: ModelRequest) => seen.push(JSON.stringify(request.messages)),
      })
      const taskId = await runtime.createTask({
        title: "resume symlinked read",
        userRequest: "Continue the previous implementation",
        mode: "edit",
      })
      const filePath = ws.abs("docs/linked/outside.ts")
      await runtime.store.appendMessages(taskId, [
        { role: "user", content: "Read the linked file and continue." },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "previous-symlink-read",
              name: "repo.read_file",
              input: { path: filePath },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "previous-symlink-read",
          name: "repo.read_file",
          content: JSON.stringify({ path: filePath, content: "export const outside = true" }),
        },
      ])

      const beforePause = await runtime.store.getTask(taskId)
      if (!beforePause) throw new Error("task fixture missing")
      await runtime.store.updateTask(taskId, { status: "paused" }, beforePause.stateVersion)
      await runtime.resume(taskId)
      const { outcome } = await collect(runtime.run(taskId))

      expect(outcome.status).toBe("completed")
      expect(seen).toHaveLength(1)
      expect(seen[0]).not.toContain("OUTSIDE_SYMLINK_RULE")
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe("Runtime · 启动清理过期审批", () => {
  it("进程启动时把过期 pending 审批标成 expired", async () => {
    const ws = await workspace()
    const store = new MemoryStore()
    await store.createApproval({
      id: "apr_old",
      taskId: "task_old",
      toolCallId: "call_old",
      toolName: "command.run",
      requestSummary: "old request",
      parameterHash: "abc123",
      policyVersion: "v1",
      status: "pending",
      requestedAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-01T00:30:00.000Z",
    })
    await AgentRuntime.create({
      workspaceRoot: ws.root,
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      provider: new ScriptedProvider([final("done")]),
      store,
      logger: noopLogger(),
      metrics: new Metrics(),
    })
    expect((await store.getApproval("apr_old"))?.status).toBe("expired")
  })
})

describe("Runtime · 恢复必须在原工作区", () => {
  it("在另一个工作区恢复任务会被拒绝，并告诉用户去哪里恢复", async () => {
    const wsA = await workspace()
    const wsB = await workspace()
    // 两个 runtime 共用同一个存储：模拟"同一个状态文件、换了当前目录"的 CLI 场景
    const store = new MemoryStore()
    const provider = new ScriptedProvider([final("done")])
    const options = {
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      provider,
      store: ownerOpened.store,
      logger: noopLogger(),
      metrics: new Metrics(),
    }
    const runtimeA = await AgentRuntime.create({ ...options, workspaceRoot: wsA.root })
    const taskId = await runtimeA.createTask({ title: "t", userRequest: "x", mode: "edit" })
    const runtimeB = await AgentRuntime.create({ ...options, workspaceRoot: wsB.root })

    /**
     * 静默在错误目录里续跑比直接报错危险：工具会对着 B 读写，
     * 而任务记录、检查点、diff 都属于 A。
     */
    await expect(runtimeB.resume(taskId)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(wsA.root),
    })
  })

  it("同一工作区（Windows 大小写不同）仍可恢复", async () => {
    if (process.platform !== "win32") return
    const wsA = await workspace()
    const store = new MemoryStore()
    const provider = new ScriptedProvider([final("done")])
    const options = {
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      provider,
      store,
      logger: noopLogger(),
      metrics: new Metrics(),
    }
    const runtime = await AgentRuntime.create({ ...options, workspaceRoot: wsA.root })
    const taskId = await runtime.createTask({ title: "t", userRequest: "x", mode: "edit" })
    const alias = await AgentRuntime.create({ ...options, workspaceRoot: wsA.root.toUpperCase() })
    await expect(alias.resume(taskId)).resolves.toBeDefined()
  })
})

describe("Runtime · 跨 Runtime 任务租约", () => {
  it("两个 Runtime 共享 Store 时，同一 taskId 只能由一个 Runtime 执行", async () => {
    const ws = await workspace()
    const store = new MemoryStore()
    const settings = settingsWith({ permissionMode: "acceptEdits" })
    const createRuntime = (summary: string) =>
      AgentRuntime.create({
        workspaceRoot: ws.root,
        settings,
        provider: new ScriptedProvider([final(summary)]),
        store,
        logger: noopLogger(),
        metrics: new Metrics(),
      })

    const runtimeA = await createRuntime("first")
    const runtimeB = await createRuntime("second")
    const taskId = await runtimeA.createTask({ title: "t", userRequest: "x", mode: "edit" })

    const first = runtimeA.run(taskId)
    await first.next()

    const second = runtimeB.run(taskId)
    await expect(second.next()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("leased by another Runtime"),
    })

    const { outcome } = await collect(first)
    expect(outcome.status).toBe("completed")

    // 任务结束后租约会释放，另一个 Runtime 不再被租约拦截。
    const retry = runtimeB.run(taskId)
    await expect(retry.next()).resolves.toBeDefined()
  })

  it("续约失败后中止当前模型请求，并释放租约供新 owner 接管", async () => {
    const ws = await workspace()
    const store = new MemoryStore()
    let renewCalls = 0
    store.renewTaskLease = async () => {
      renewCalls += 1
      return false
    }

    let notifyRequestStarted!: () => void
    const requestStarted = new Promise<void>((resolve) => {
      notifyRequestStarted = resolve
    })
    let providerSignal: AbortSignal | undefined
    const provider: ModelProvider = {
      id: "blocked-provider",
      capabilities: {
        toolCalling: true,
        streaming: false,
        structuredOutput: false,
        vision: false,
      },
      generate: async (_request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> => {
        providerSignal = signal
        notifyRequestStarted()
        return new Promise<ModelResponse>((_resolve, reject) => {
          const abort = () => reject(signal?.reason ?? new Error("aborted"))
          if (signal?.aborted) abort()
          else signal?.addEventListener("abort", abort, { once: true })
        })
      },
    }
    const runtime = await AgentRuntime.create({
      workspaceRoot: ws.root,
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      provider,
      store,
      logger: noopLogger(),
      metrics: new Metrics(),
    })
    const taskId = await runtime.createTask({
      title: "lease heartbeat",
      userRequest: "wait for the model",
      mode: "edit",
    })

    vi.useFakeTimers()
    try {
      const running = collect(runtime.run(taskId))
      await requestStarted
      await vi.advanceTimersByTimeAsync(10_000)

      const { outcome } = await running
      expect(renewCalls).toBe(1)
      expect(providerSignal?.aborted).toBe(true)
      expect(outcome.status).toBe("cancelled")
      expect(outcome.subtype).toBe("cancelled")

      // Runtime 收尾后，新的 owner 能获取这条任务租约。
      expect(await store.acquireTaskLease(taskId, "successor", 1_000)).toBe(true)
    } finally {
      vi.useRealTimers()
      await runtime.close()
    }
  })
})

describe("Runtime · 运行中任务取消", () => {
  it("用户取消会立即中断当前 Provider 请求并收口任务状态", async () => {
    const ws = await workspace()
    let notifyRequestStarted!: () => void
    const requestStarted = new Promise<void>((resolve) => {
      notifyRequestStarted = resolve
    })
    let providerSignal: AbortSignal | undefined
    let requestCount = 0
    const provider: ModelProvider = {
      id: "blocking-provider",
      capabilities: {
        toolCalling: true,
        streaming: false,
        structuredOutput: false,
        vision: false,
      },
      generate: async (_request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> => {
        requestCount += 1
        providerSignal = signal
        notifyRequestStarted()
        return new Promise<ModelResponse>((_resolve, reject) => {
          const abort = () => reject(signal?.reason ?? new Error("aborted"))
          if (signal?.aborted) abort()
          else signal?.addEventListener("abort", abort, { once: true })
        })
      },
    }
    const runtime = await AgentRuntime.create({
      workspaceRoot: ws.root,
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      provider,
      store: new MemoryStore(),
      logger: noopLogger(),
      metrics: new Metrics(),
    })
    try {
      const taskId = await runtime.createTask({
        title: "cancel active provider request",
        userRequest: "wait for the provider",
        mode: "edit",
      })
      const running = collect(runtime.run(taskId))
      await requestStarted
      await runtime.cancel(taskId, "integration test cancellation")

      const { outcome } = await running
      expect(providerSignal?.aborted).toBe(true)
      expect(requestCount).toBe(1)
      expect(outcome.status).toBe("cancelled")
      expect(outcome.subtype).toBe("cancelled")
      expect((await runtime.store.getTask(taskId))?.status).toBe("cancelled")
    } finally {
      await runtime.close()
    }
  }, 15_000)

  it("另一个 Runtime 发起取消后，当前执行方会轮询持久化状态并中断请求", async () => {
    const ws = await workspace()
    const file = ws.abs("cross-runtime.sqlite")
    const ownerOpened = await SqliteStore.open(file)
    const controllerOpened = await SqliteStore.open(file)
    if (!ownerOpened.store || !controllerOpened.store) {
      await ownerOpened.store?.close()
      await controllerOpened.store?.close()
      throw new Error("SQLite stores unavailable for cross-Runtime cancellation test")
    }
    let notifyRequestStarted!: () => void
    const requestStarted = new Promise<void>((resolve) => {
      notifyRequestStarted = resolve
    })
    let providerSignal: AbortSignal | undefined
    const provider: ModelProvider = {
      id: "cross-runtime-blocking-provider",
      capabilities: {
        toolCalling: true,
        streaming: false,
        structuredOutput: false,
        vision: false,
      },
      generate: async (_request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> => {
        providerSignal = signal
        notifyRequestStarted()
        return new Promise<ModelResponse>((_resolve, reject) => {
          const abort = () => reject(signal?.reason ?? new Error("aborted"))
          if (signal?.aborted) abort()
          else signal?.addEventListener("abort", abort, { once: true })
        })
      },
    }
    const options = {
      workspaceRoot: ws.root,
      settings: settingsWith({ permissionMode: "acceptEdits" }),
      provider,
      store: ownerOpened.store,
      logger: noopLogger(),
      metrics: new Metrics(),
    }
    const owner = await AgentRuntime.create(options)
    const controller = await AgentRuntime.create({
      ...options,
      provider: new ScriptedProvider([final("unused")]),
      store: controllerOpened.store,
    })
    vi.useFakeTimers()
    try {
      const taskId = await owner.createTask({
        title: "cross-runtime cancellation",
        userRequest: "wait for provider",
        mode: "edit",
      })
      const running = collect(owner.run(taskId))
      await requestStarted
      await controller.cancel(taskId, "remote integration test cancellation")
      await vi.advanceTimersByTimeAsync(1_000)

      const { outcome } = await running
      expect(providerSignal?.aborted).toBe(true)
      expect(outcome.status).toBe("cancelled")
      expect((await ownerOpened.store.getTask(taskId))?.status).toBe("cancelled")
    } finally {
      vi.useRealTimers()
      await owner.close()
      await controller.close()
    }
  }, 15_000)
})

describe("Runtime · 同一任务单飞锁", () => {
  it("同一 taskId 已有循环在跑时，第二个 run() 直接拒绝", async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [final("done")],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
    })
    const taskId = await runtime.createTask({ title: "t", userRequest: "x", mode: "edit" })

    const first = runtime.run(taskId)
    // 消费一次：生成器体已执行，锁必须已被持有
    await first.next()

    const second = runtime.run(taskId)
    await expect(second.next()).rejects.toMatchObject({ code: "INVALID_INPUT" })

    // 第一个循环不受影响，仍能正常收尾
    const { outcome } = await collect(first)
    expect(outcome.status).toBe("completed")
  })

  it("循环自然结束后锁会释放，不会把任务永久锁死", async () => {
    const ws = await workspace()
    const runtime = await createTestRuntime({
      workspace: ws,
      script: [final("done"), final("done again")],
      settings: settingsWith({ permissionMode: "acceptEdits" }),
    })
    const taskId = await runtime.createTask({ title: "t", userRequest: "x", mode: "edit" })
    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe("completed")

    /**
     * 已 completed 的任务再次 run() 不应因为"锁没释放"被拒。
     * 这里只断言"没有被锁挡住"：终态任务本身由状态机决定不再推进，
     * 具体返回值不是这条用例的关注点。
     */
    const again = runtime.run(taskId)
    await expect(again.next()).resolves.toBeDefined()
  })
})
