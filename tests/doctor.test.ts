import { describe, expect, it } from "vitest"
import { DEFAULT_SETTINGS } from "../src/config/settings.js"
import { formatDoctorReport } from "../src/cli/doctor.js"
import type { DoctorReport } from "../src/runtime/runtime.js"
import type { ProviderAuth } from "../src/cli/provider.js"

const auth: ProviderAuth = {
  id: "anthropic",
  credentialsPresent: true,
  authRequired: true,
  credentialSource: "env",
  notes: [],
}

function report(backend: string, degraded = false): DoctorReport {
  return {
    workspaceRoot: "/workspace",
    node: "22.0.0",
    platform: "linux",
    storeKind: "memory",
    sandbox: { backend, degraded, coverage: [] },
    tools: [],
    mcpServers: [],
    discoveredChecks: [],
    settingsLayers: { allowRules: 0, denyRules: 0, askRules: 0 },
    policyVersion: "test",
  }
}

describe("doctor sandbox safety messaging", () => {
  it("warns that restricted subprocess is not an OS sandbox", () => {
    const output = formatDoctorReport(report("restricted-subprocess"), auth, DEFAULT_SETTINGS)
    expect(output).toContain("当前不是 OS 级沙箱")
    expect(output).toContain("sandbox.enabled")
    expect(output).toContain("sandbox.requireIsolation=true")
    expect(output).toContain("未启用 OS 级隔离")
  })

  it("distinguishes the host git tier from isolated container commands", () => {
    const output = formatDoctorReport(report("tiered-light-isolated"), auth, {
      ...DEFAULT_SETTINGS,
      sandbox: { ...DEFAULT_SETTINGS.sandbox, enabled: true },
    })
    expect(output).toContain("只读 Git 检查仍在宿主机运行")
  })

  it("warns when an explicitly enabled sandbox has degraded", () => {
    const output = formatDoctorReport(report("restricted-subprocess", true), auth, DEFAULT_SETTINGS)
    expect(output).toContain("沙箱已降级")
  })
})
