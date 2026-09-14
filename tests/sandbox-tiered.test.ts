/**
 * 分层沙箱测试。
 *
 * 要钉死的是**路由边界**，不是"跑得快"：
 * 1. 只有单段、只读、参数安全的 git 检查走轻档；
 * 2. 显式 `networkProfile: "none"` 永远走重档（进程后端做不到真断网）；
 * 3. 任何复合命令 / 路径穿越 / 可写开关 / 无法静态解析的形状 → 重档；
 * 4. 打开沙箱时选择结果是组合后端，coverage 文本必须声明"轻档没有隔离"。
 */

import { describe, expect, it } from "vitest"

import {
  DockerBackend,
  RestrictedSubprocessBackend,
  selectSandbox,
  type SandboxBackend,
} from "../src/sandbox/index.js"
import { routeSandboxTier, TieredSandboxBackend } from "../src/sandbox/tiered.js"
import { settingsWith } from "./helpers.js"
import type { CommandResult } from "../src/shared/contracts.js"

const OK: CommandResult = {
  exitCode: 0,
  stdout: "",
  stderr: "",
  durationMs: 1,
  timedOut: false,
  cancelled: false,
  truncated: false,
  outputLimitExceeded: false,
}

function fakeBackend(id: string, calls: string[]): SandboxBackend {
  return {
    id,
    capabilities: { networkIsolation: id !== "light", filesystemIsolation: id !== "light" },
    defaultNetworkProfile: id === "light" ? "inherit" : "none",
    async isAvailable() {
      return true
    },
    async exec(request) {
      calls.push(`${id}:${request.executable}`)
      return OK
    },
  }
}

describe("sandbox/tiered: 路由边界", () => {
  it("只读 git 检查走轻档", () => {
    expect(routeSandboxTier({ executable: "git", args: ["status", "--short"] })).toBe("light")
    expect(routeSandboxTier({ executable: "git", args: ["diff", "--stat"] })).toBe("light")
    expect(routeSandboxTier({ executable: "git", args: ["log", "-5", "--oneline"] })).toBe("light")
    expect(routeSandboxTier({ executable: "git", args: ["show", "HEAD"] })).toBe("light")
  })

  it("重命令 / 写操作走重档", () => {
    expect(routeSandboxTier({ executable: "npm", args: ["test"] })).toBe("isolated")
    expect(routeSandboxTier({ executable: "git", args: ["commit", "-m", "x"] })).toBe("isolated")
    expect(routeSandboxTier({ executable: "git", args: ["checkout", "main"] })).toBe("isolated")
    expect(routeSandboxTier({ executable: "git", args: ["status"], networkProfile: "none" })).toBe(
      "isolated",
    )
  })

  it("逃逸与不可解析形状一律走重档", () => {
    // 复合命令
    expect(routeSandboxTier({ executable: "git", args: ["status", "&&", "rm", "-rf", "."] })).toBe(
      "isolated",
    )
    // 改工作树 / 改配置 / 写文件 / 索引外对比
    for (const flag of ["-C", "-c", "--git-dir", "--work-tree", "--output", "--no-index"]) {
      expect(routeSandboxTier({ executable: "git", args: ["status", flag, "somewhere"] })).toBe(
        "isolated",
      )
    }
    // 绝对路径与路径穿越
    expect(routeSandboxTier({ executable: "git", args: ["diff", "/etc/passwd"] })).toBe("isolated")
    expect(routeSandboxTier({ executable: "git", args: ["log", "../../outside"] })).toBe("isolated")
    // 未知开关不在白名单
    expect(routeSandboxTier({ executable: "git", args: ["status", "--unknown-flag"] })).toBe(
      "isolated",
    )
  })

  it("显式 inherit 允许轻档；未指定同样允许（默认交给后端）", () => {
    expect(
      routeSandboxTier({ executable: "git", args: ["status"], networkProfile: "inherit" }),
    ).toBe("light")
    expect(routeSandboxTier({ executable: "git", args: ["status"] })).toBe("light")
  })
})

describe("sandbox/tiered: 组合后端分发", () => {
  it("按路由把请求交给对应后端，能力位按重档声明", async () => {
    const calls: string[] = []
    const tiered = new TieredSandboxBackend({
      light: fakeBackend("light", calls),
      isolated: fakeBackend("isolated", calls),
    })
    expect(tiered.capabilities).toEqual({ networkIsolation: true, filesystemIsolation: true })
    expect(tiered.defaultNetworkProfile).toBe("none")

    await tiered.exec({ executable: "git", args: ["status"], cwd: "D:/w", reason: "test" })
    await tiered.exec({ executable: "npm", args: ["test"], cwd: "D:/w", reason: "test" })
    await tiered.exec({
      executable: "git",
      args: ["status"],
      cwd: "D:/w",
      reason: "test",
      networkProfile: "none",
    })

    expect(calls).toEqual(["light:git", "isolated:npm", "isolated:git"])
  })
})

describe("sandbox: 打开沙箱后的选择结果", () => {
  it("Docker 可用 → 组合后端，coverage 明确声明轻档未隔离", async () => {
    const selection = await selectSandbox({
      settings: settingsWith({ sandbox: { enabled: true } }),
      workspaceRoot: process.cwd(),
      assertCwd: (cwd) => cwd,
      probeDocker: async () => true,
    })
    expect(selection.backend).toBeInstanceOf(TieredSandboxBackend)
    expect(selection.degraded).toBe(false)
    const coverage = selection.coverage.join("\n")
    expect(coverage).toMatch(/light tier has no network or filesystem isolation/)
    expect(coverage).toMatch(/read-only git inspection runs on the host/)
  })

  it("Docker 不可用且允许降级 → 单后端受限子进程，仍标记 degraded", async () => {
    const selection = await selectSandbox({
      settings: settingsWith({ sandbox: { enabled: true, failIfUnavailable: false } }),
      workspaceRoot: process.cwd(),
      assertCwd: (cwd) => cwd,
      probeDocker: async () => false,
    })
    expect(selection.backend).toBeInstanceOf(RestrictedSubprocessBackend)
    expect(selection.degraded).toBe(true)
  })

  it("关闭沙箱 → 受限子进程（不是组合后端）", async () => {
    const selection = await selectSandbox({
      settings: settingsWith({ sandbox: { enabled: false } }),
      workspaceRoot: process.cwd(),
      assertCwd: (cwd) => cwd,
      probeDocker: async () => true,
    })
    expect(selection.backend).toBeInstanceOf(RestrictedSubprocessBackend)
    expect(selection.backend).not.toBeInstanceOf(DockerBackend)
    expect(selection.degraded).toBe(false)
  })
})
