import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { credentialsFilePath, loadCredentials, saveCredentials } from "../src/cli/credentials.js"
import { resolveProvider } from "../src/cli/provider.js"
import { DEFAULT_SETTINGS } from "../src/config/settings.js"

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

async function tempHome(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mod-cred-")))
  temps.push(dir)
  return dir
}

describe("本地凭证文件", () => {
  it("写入 ~/.mod/credentials 后可读回，且不把 Key 放进目录名或元数据", async () => {
    const home = await tempHome()
    const file = await saveCredentials({ provider: "anthropic", apiKey: "sk-ant-test-key" }, home)

    expect(file).toBe(credentialsFilePath(home))
    const loaded = await loadCredentials(home)
    expect(loaded.error).toBeUndefined()
    expect(loaded.values?.provider).toBe("anthropic")
    expect(loaded.values?.anthropic?.apiKey).toBe("sk-ant-test-key")

    if (process.platform !== "win32") {
      const stat = await fs.stat(file)
      expect(stat.mode & 0o777).toBe(0o600)
    }
  })

  it("再次保存会原子覆盖，并保留另一个 provider 的条目", async () => {
    const home = await tempHome()
    await saveCredentials({ provider: "anthropic", apiKey: "ant-key" }, home)
    await saveCredentials(
      { provider: "openai-compat", apiKey: "oai-key", baseUrl: "https://example.test/v1" },
      home,
    )

    const loaded = await loadCredentials(home)
    expect(loaded.values?.provider).toBe("openai-compat")
    expect(loaded.values?.anthropic?.apiKey).toBe("ant-key")
    expect(loaded.values?.openai?.apiKey).toBe("oai-key")
    expect(loaded.values?.openai?.baseUrl).toBe("https://example.test/v1")
  })

  it("损坏文件只返回错误，不会把文件内容带进错误消息", async () => {
    const home = await tempHome()
    await fs.mkdir(path.join(home, ".mod"), { recursive: true })
    await fs.writeFile(path.join(home, ".mod", "credentials"), "not-json sk-secret", "utf8")

    const loaded = await loadCredentials(home)
    expect(loaded.values).toBeUndefined()
    expect(loaded.error).toBeTruthy()
    expect(loaded.error).not.toContain("sk-secret")
  })

  it("环境变量凭证优先于本地文件", async () => {
    const home = await tempHome()
    await saveCredentials({ provider: "anthropic", apiKey: "file-key" }, home)

    const resolution = await resolveProvider({
      settings: { ...DEFAULT_SETTINGS },
      env: { ANTHROPIC_API_KEY: "env-key" },
      homeDir: home,
    })

    expect(resolution.credentialsPresent).toBe(true)
    expect(resolution.credentialSource).toBe("env")
  })

  it("没有环境变量时回落到本地文件，并保留保存的 provider / baseUrl", async () => {
    const home = await tempHome()
    await saveCredentials(
      {
        provider: "openai-compat",
        apiKey: "file-openai-key",
        baseUrl: "http://localhost:11434/v1",
      },
      home,
    )

    const resolution = await resolveProvider({
      // 模型名容易被误判成 anthropic，保存的 provider 必须优先
      settings: { ...DEFAULT_SETTINGS },
      env: {},
      homeDir: home,
    })

    expect(resolution.id).toBe("openai-compat")
    expect(resolution.credentialsPresent).toBe(true)
    expect(resolution.credentialSource).toBe("file")
  })

  it("settings.baseUrl 与凭证文件端点不一致：说明 settings 覆盖了文件值", async () => {
    const home = await tempHome()
    await saveCredentials(
      { provider: "openai-compat", apiKey: "k", baseUrl: "https://file.example/v1" },
      home,
    )

    const resolution = await resolveProvider({
      settings: { ...DEFAULT_SETTINGS, baseUrl: "https://settings.example/v1" },
      env: {},
      homeDir: home,
    })

    expect(resolution.baseUrl).toBe("https://settings.example/v1")
    const notes = resolution.notes.join("\n")
    expect(notes).toContain("settings.baseUrl 覆盖")
    expect(notes).toContain("https://file.example/v1")
  })

  it("settings.provider 与凭证文件保存的 provider 不一致：说明以哪边为准", async () => {
    const home = await tempHome()
    await saveCredentials({ provider: "openai-compat", apiKey: "k" }, home)

    const resolution = await resolveProvider({
      settings: { ...DEFAULT_SETTINGS, provider: "anthropic" },
      env: {},
      homeDir: home,
    })

    expect(resolution.id).toBe("anthropic")
    expect(resolution.notes.join("\n")).toContain("凭证文件里保存的是 openai-compat")
  })
})
