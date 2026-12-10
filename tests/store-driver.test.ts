/**
 * SQLite 驱动层契约（ADR 2026-12-10 · 决策 1）。
 *
 * 这一层存在的意义就是"把 experimental 模块关在一个文件里"，所以测试只断言契约：
 * 能打开、能建父目录、失败时给可读原因——不测 `node:sqlite` 自身的 SQL 语义
 * （那属于 `sandbox-store.test.ts`）。
 */

import { describe, expect, it } from "vitest"
import path from "node:path"

import { openDatabase } from "../src/store/driver.js"
import { createTempWorkspace } from "./helpers.js"

describe("store/driver", () => {
  it("自动创建不存在的父目录后打开库文件", async () => {
    const ws = await createTempWorkspace()
    try {
      const file = path.join(ws.root, "nested", "deeper", "state.sqlite")
      const opened = await openDatabase(file)
      expect(opened.reason).toBeUndefined()
      expect(opened.db).toBeDefined()
      opened.db!.exec("CREATE TABLE probe (id INTEGER)")
      opened.db!.prepare("INSERT INTO probe (id) VALUES (?)").run(1)
      expect(opened.db!.prepare("SELECT COUNT(*) AS n FROM probe").get()).toMatchObject({ n: 1 })
      opened.db!.close()
      expect(await ws.exists("nested/deeper/state.sqlite")).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it("父路径是文件时返回可读原因，而不是抛栈", async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write("blocked", "not a directory\n")
      const opened = await openDatabase(path.join(ws.root, "blocked", "state.sqlite"))
      expect(opened.db).toBeUndefined()
      expect(opened.reason).toMatch(/无法打开/u)
    } finally {
      await ws.cleanup()
    }
  })
})
