/**
 * Output Style 的 Runtime 集成回归。
 *
 * 只测试提示词装配和独立权限边界，不依赖真实模型，也不把模型“说得更主动”
 * 当成允许工具执行的依据。
 */

import { describe, expect, it } from "vitest"

import { collect, createTempWorkspace, createTestRuntime, settingsWith } from "./helpers.js"
import { final, toolUse } from "../src/model/scripted.js"
import type { ModelRequest } from "../src/model/types.js"

describe("Runtime · Output Style", () => {
  it("配置风格进入实际模型请求；会话切换只影响后续任务", async () => {
    const workspace = await createTempWorkspace()
    const requests: ModelRequest[] = []

    try {
      const runtime = await createTestRuntime({
        workspace,
        script: [final("first task"), final("second task")],
        settings: settingsWith({
          outputStyle: "concise",
          permissionMode: "acceptEdits",
        }),
        onRequest: (request) => requests.push(request),
      })

      const firstTask = await runtime.createTask({
        title: "first",
        userRequest: "Summarize the repository.",
        mode: "edit",
      })
      await collect(runtime.run(firstTask))

      expect(requests[0]?.system).toContain("Output style: Concise")
      expect(requests[0]?.system).toContain("It does not grant permissions")

      runtime.setOutputStyle("learning")
      const secondTask = await runtime.createTask({
        title: "second",
        userRequest: "Explain the next change.",
        mode: "edit",
      })
      await collect(runtime.run(secondTask))

      expect(requests[1]?.system).toContain("Output style: Learning")
      expect(requests[1]?.system).toContain("It does not grant permissions")
      expect(runtime.getOutputStyle()).toBe("learning")
    } finally {
      await workspace.cleanup()
    }
  })

  it("Proactive 不会绕过 headless 默认权限；被拒绝的文件写入不落盘", async () => {
    const workspace = await createTempWorkspace()
    const requests: ModelRequest[] = []
    const target = workspace.abs("must-not-exist.txt")

    try {
      const runtime = await createTestRuntime({
        workspace,
        script: [
          toolUse("repo.write_file", {
            path: target,
            content: "this write must be denied",
          }),
          final("The write was blocked by policy."),
        ],
        settings: settingsWith({
          outputStyle: "proactive",
          permissionMode: "default",
        }),
        // 默认无 TTY：default 权限档不能把审批请求静默放行。
        hasTty: false,
        onRequest: (request) => requests.push(request),
      })

      const taskId = await runtime.createTask({
        title: "permission boundary",
        userRequest: "Create must-not-exist.txt.",
        mode: "edit",
      })
      const { outcome } = await collect(runtime.run(taskId))

      expect(requests[0]?.system).toContain("Output style: Proactive")
      expect(outcome.permissionDenials.some((item) => item.toolName === "repo.write_file")).toBe(
        true,
      )
      expect(await workspace.exists("must-not-exist.txt")).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })
})
