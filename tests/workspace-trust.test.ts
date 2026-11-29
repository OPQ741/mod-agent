import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { WorkspaceTrustStore } from "../src/security/workspace-trust.js"

const temporary: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const canonical = await fs.realpath(dir)
  temporary.push(canonical)
  return canonical
}

afterEach(async () => {
  while (temporary.length > 0) {
    const dir = temporary.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

describe("WorkspaceTrustStore", () => {
  it("信任状态持久化在用户目录，并可撤销", async () => {
    const home = await tempDir("mod-trust-home-")
    const workspace = await tempDir("mod-trust-repo-")
    const store = new WorkspaceTrustStore(home)

    expect(await store.isTrusted(workspace)).toBe(false)
    expect(await store.trust(workspace)).toBe(true)
    expect(await store.isTrusted(workspace)).toBe(true)
    expect(await store.trust(workspace)).toBe(false)
    expect(await store.list()).toEqual([workspace])

    const reopened = new WorkspaceTrustStore(home)
    expect(await reopened.isTrusted(workspace)).toBe(true)
    expect(await reopened.untrust(workspace)).toBe(true)
    expect(await reopened.isTrusted(workspace)).toBe(false)
    expect(await reopened.untrust(workspace)).toBe(false)
    expect(await reopened.list()).toEqual([])
  })

  it.skipIf(process.platform === "win32")("按 realpath 识别同一工作区的符号链接别名", async () => {
    const home = await tempDir("mod-trust-home-")
    const workspace = await tempDir("mod-trust-repo-")
    const alias = path.join(home, "repo-alias")
    await fs.symlink(workspace, alias, "dir")

    const store = new WorkspaceTrustStore(home)
    await store.trust(workspace)
    expect(await store.isTrusted(alias)).toBe(true)
  })

  it("信任文件损坏时拒绝静默降级成空信任列表", async () => {
    const home = await tempDir("mod-trust-home-")
    const directory = path.join(home, ".mod")
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(
      path.join(directory, "trusted-workspaces.json"),
      JSON.stringify({ version: 99, trustedWorkspaces: [] }),
      "utf8",
    )

    const store = new WorkspaceTrustStore(home)
    await expect(store.isTrusted(home)).rejects.toThrow(/invalid format/)
  })

  it.skipIf(process.platform === "win32")("拒绝通过符号链接替换信任文件", async () => {
    const home = await tempDir("mod-trust-home-")
    const outside = await tempDir("mod-trust-outside-")
    const directory = path.join(home, ".mod")
    await fs.mkdir(directory, { recursive: true })
    const outsideFile = path.join(outside, "trusted.json")
    await fs.writeFile(
      outsideFile,
      JSON.stringify({ version: 1, trustedWorkspaces: [home] }),
      "utf8",
    )
    await fs.symlink(outsideFile, path.join(directory, "trusted-workspaces.json"))

    const store = new WorkspaceTrustStore(home)
    await expect(store.isTrusted(home)).rejects.toThrow(/regular file/)
  })

  it.skipIf(process.platform === "win32")("信任文件使用仅用户可读写的权限", async () => {
    const home = await tempDir("mod-trust-home-")
    const workspace = await tempDir("mod-trust-repo-")
    const store = new WorkspaceTrustStore(home)
    await store.trust(workspace)

    const stat = await fs.stat(path.join(home, ".mod", "trusted-workspaces.json"))
    expect(stat.mode & 0o777).toBe(0o600)
  })
})
