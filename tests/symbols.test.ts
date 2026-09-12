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

describe("repo.symbols / repo.definition", () => {
  it("索引导出声明、类成员与变量，definition 能按 Class.method 定位", async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write(
      "src/user.ts",
      [
        "export interface User { id: string }",
        "export class Repo {",
        "  findUser(id: string): string { return id }",
        "  private cache = new Map<string, User>()",
        "}",
        "export function loadUser(id: string): User | undefined { return undefined }",
        "const internal = 1",
      ].join("\n"),
    )
    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({ mode: "plan", permissionMode: "bypassPermissions" }),
      script: [
        toolUse("repo.symbols", { query: "User", kind: "interface" }),
        toolUse("repo.definition", { symbol: "Repo.findUser" }),
        final("symbols indexed"),
      ],
    })
    const taskId = await runtime.createTask({
      title: "symbols",
      userRequest: "index",
      mode: "plan",
    })
    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe("completed")

    const messages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(messages).toContain("qualifiedName")
    expect(messages).toContain("interface")
    expect(messages).toContain("Repo.findUser")
    expect(messages).toContain("user.ts")
    await runtime.close()
  })
})
