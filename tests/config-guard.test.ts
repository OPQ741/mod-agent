/**
 * 配置层与凭证边界。
 *
 * 规范（见 usage.md §4.3 / security.md）：模型端点只能是 http(s)、模型名必填、
 * 凭证只放环境变量或 ~/.mod/credentials。这里把这些约束钉在测试里，
 * 避免以后"顺手放宽一个 url() 校验"或"忘了模型名为空"而悄悄退化。
 */

import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { HttpUrlSchema, SettingsSchema, loadSettings } from "../src/config/settings.js"
import { AnthropicProvider } from "../src/model/anthropic.js"
import { AgentRuntime } from "../src/runtime/runtime.js"
import { MemoryStore } from "../src/store/memory.js"
import { Metrics, noopLogger } from "../src/observability/logger.js"
import { AppError } from "../src/shared/errors.js"
import { collect, createTempWorkspace, createTestRuntime, settingsWith } from "./helpers.js"

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

describe("配置：端点协议与模型名", () => {
  it("baseUrl 只接受 http(s)：ftp / file 在解析阶段就被拒", () => {
    expect(HttpUrlSchema.safeParse("https://api.example.com/v1").success).toBe(true)
    expect(HttpUrlSchema.safeParse("http://127.0.0.1:11434/v1").success).toBe(true)
    expect(HttpUrlSchema.safeParse("ftp://example.com").success).toBe(false)
    expect(HttpUrlSchema.safeParse("file:///etc/passwd").success).toBe(false)
    expect(HttpUrlSchema.safeParse("not-a-url").success).toBe(false)
    // userinfo 会被 fetch 拒绝，且等于把凭证写进配置/命令行
    expect(HttpUrlSchema.safeParse("https://user:pass@example.com/v1").success).toBe(false)
  })

  it("model / provider 首尾空格会被 trim，纯空白视为未设置", () => {
    expect(SettingsSchema.parse({ model: "  claude-sonnet-4  " }).model).toBe("claude-sonnet-4")
    expect(SettingsSchema.parse({ provider: " openai-compat " }).provider).toBe("openai-compat")
    expect(SettingsSchema.safeParse({ model: "   " }).success).toBe(false)
  })

  it("交互式模型请求默认使用有限超时与重试预算", () => {
    const limits = SettingsSchema.parse({}).limits
    expect(limits.modelTimeoutMs).toBe(300_000)
    expect(limits.modelMaxRetries).toBe(2)
    // 用户仍可针对慢速模型 / 特殊网关显式延长等待。
    expect(
      SettingsSchema.parse({
        limits: { modelTimeoutMs: 900_000, modelMaxRetries: 5 },
      }).limits,
    ).toMatchObject({ modelTimeoutMs: 900_000, modelMaxRetries: 5 })
  })

  it("未知配置字段会告警并忽略拼写错误", async () => {
    const home = await tempDir("mod-home-")
    const cwd = await tempDir("mod-ws-")
    await fs.mkdir(path.join(home, ".mod"), { recursive: true })
    await fs.writeFile(
      path.join(home, ".mod", "settings.json"),
      JSON.stringify({ model: "gpt-4o-mini", baseURL: "https://api.example.com/v1" }),
      "utf8",
    )

    const loaded = await loadSettings({ cwd, homeDir: home })
    expect(loaded.settings.model).toBe("gpt-4o-mini")
    expect(loaded.settings.baseUrl).toBeUndefined()
    expect(loaded.warnings.join("\n")).toContain("未知配置字段")
    expect(loaded.warnings.join("\n")).toContain("baseURL")
  })

  it("嵌套对象中的未知字段会使该配置层失败并指出字段路径", async () => {
    const home = await tempDir("mod-home-")
    const cwd = await tempDir("mod-ws-")
    await fs.mkdir(path.join(home, ".mod"), { recursive: true })
    await fs.writeFile(
      path.join(home, ".mod", "settings.json"),
      JSON.stringify({ permissions: { allow: [], allowAll: true } }),
      "utf8",
    )
    const loaded = await loadSettings({ cwd, homeDir: home })
    expect(loaded.settings.permissions.allow).toEqual([])
    expect(loaded.warnings.join("\n")).toContain("permissions")
    expect(loaded.warnings.join("\n")).toContain("Unrecognized key")
  })

  it("坏 baseUrl 的整个配置层被跳过并给原因，而不是半截生效", async () => {
    const home = await tempDir("mod-home-")
    const cwd = await tempDir("mod-ws-")
    await fs.mkdir(path.join(home, ".mod"), { recursive: true })
    await fs.writeFile(
      path.join(home, ".mod", "settings.json"),
      JSON.stringify({ model: "claude-sonnet-4", baseUrl: "ftp://example.com" }),
      "utf8",
    )

    const loaded = await loadSettings({ cwd, homeDir: home })
    expect(loaded.settings.baseUrl).toBeUndefined()
    expect(loaded.settings.model).toBeUndefined()
    expect(loaded.warnings.join("\n")).toContain("Skipped")
  })

  it("坏 JSON 的配置层被跳过，警告不回显文件内容（避免把误放的 Key 抄进终端）", async () => {
    const home = await tempDir("mod-home-")
    const cwd = await tempDir("mod-ws-")
    await fs.mkdir(path.join(home, ".mod"), { recursive: true })
    await fs.writeFile(
      path.join(home, ".mod", "settings.json"),
      '{"apiKey": "sk-ant-SHOULD-NOT-LEAK",',
      "utf8",
    )

    const loaded = await loadSettings({ cwd, homeDir: home })
    const warnings = loaded.warnings.join("\n")
    expect(warnings).toContain("不是合法的 JSON")
    expect(warnings).not.toContain("SHOULD-NOT-LEAK")
  })
})

describe("配置：凭证不进 settings", () => {
  it("settings 里写 apiKey：不生效，但给出指向 credentials 的告警", async () => {
    const home = await tempDir("mod-home-")
    const cwd = await tempDir("mod-ws-")
    await fs.mkdir(path.join(home, ".mod"), { recursive: true })
    await fs.writeFile(
      path.join(home, ".mod", "settings.json"),
      JSON.stringify({ model: "claude-sonnet-4", apiKey: "sk-must-not-live-here" }),
      "utf8",
    )

    const loaded = await loadSettings({ cwd, homeDir: home })
    expect(loaded.settings.model).toBe("claude-sonnet-4")
    const warnings = loaded.warnings.join("\n")
    expect(warnings).toContain("疑似凭证字段 apiKey")
    expect(warnings).toContain("~/.mod/credentials")
    // 告警里只出现字段名，不能回显值
    expect(warnings).not.toContain("sk-must-not-live-here")
  })
})

describe("内核兜底：真实后端没有模型名就不发请求", () => {
  it("createTask 在触网前抛出 missing_model（SDK 也走这条）", async () => {
    const workspaceRoot = await tempDir("mod-ws-")
    let fetched = false
    const provider = new AnthropicProvider({
      apiKey: "test-key",
      fetchImpl: (async () => {
        fetched = true
        throw new Error("network must not be called")
      }) as never,
    })
    const runtime = await AgentRuntime.create({
      workspaceRoot,
      settings: settingsWith({}),
      provider,
      store: new MemoryStore(),
      logger: noopLogger(),
      metrics: new Metrics(),
    })

    await expect(
      runtime.createTask({ title: "guard", userRequest: "hi", mode: "ask" }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "missing_model", provider: "anthropic" },
    })
    expect(fetched).toBe(false)
  })
})

describe("凭证：不进事件表", () => {
  it("模型报错回显 Key 时，task.failed 落库前已脱敏", async () => {
    const workspace = await createTempWorkspace("mod-redact-")
    temps.push(workspace.root)
    const runtime = await createTestRuntime({
      workspace,
      script: [
        (): never => {
          // 模拟中转站把整个 Key 抄进 401/400 错误体
          throw new AppError(
            "MODEL_BAD_REQUEST",
            "Incorrect API key provided: sk-ant-abcdefghijklmnopqrstuvwx",
          )
        },
      ],
    })

    const taskId = await runtime.createTask({ title: "redact", userRequest: "hi", mode: "ask" })
    const { events, outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe("failed")

    const failed = events.find((event) => event.type === "task.failed")
    const message = String((failed?.payload as { message?: string } | undefined)?.message ?? "")
    expect(message).not.toContain("sk-ant-abcdefghijklmnopqrstuvwx")
    expect(message).toContain("[REDACTED:ANTHROPIC_KEY]")
  })
})
