import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"

import {
  collect,
  createTempWorkspace,
  createTestRuntime,
  settingsWith,
  type TempWorkspace,
} from "./helpers.js"
import { final, toolUse } from "../src/model/scripted.js"
import { createSymbolIndexService } from "../src/tools/builtin/symbols.js"

const workspaces: TempWorkspace[] = []

afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.cleanup()
})

describe("repo.symbols / repo.definition", () => {
  it("缓存过期后增量识别新增、修改和删除的源文件", async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write("src/first.ts", "export function firstVersion(): void {}")
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 1,
    })

    const initial = await service.symbols({ query: "firstVersion", limit: 10 })
    expect(initial.symbols).toHaveLength(1)

    await ws.write("src/first.ts", "export function updatedVersion(): void {}")
    await ws.write("src/second.ts", "export function secondFile(): void {}")
    await new Promise((resolve) => setTimeout(resolve, 5))

    const refreshed = await service.symbols({ query: "Version", limit: 10 })
    expect(refreshed.symbols.map((symbol) => symbol.name)).toContain("updatedVersion")
    expect(refreshed.symbols.map((symbol) => symbol.name)).not.toContain("firstVersion")
    expect((await service.symbols({ query: "secondFile", limit: 10 })).symbols).toHaveLength(1)

    await fs.rm(ws.abs("src/second.ts"))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect((await service.symbols({ query: "secondFile", limit: 10 })).symbols).toHaveLength(0)
  })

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
