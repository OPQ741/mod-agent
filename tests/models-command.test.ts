import { describe, expect, it, vi } from "vitest"
import {
  probeProfileInference,
  type ModelCommandContext,
} from "../src/cli/models-command.js"
import type { ModelProfile } from "../src/model/profiles.js"
import type { McpHttpResponse } from "../src/mcp/http-security.js"
import { saveModelProfiles } from "../src/model/profiles.js"
import { saveProfileCredential } from "../src/cli/credentials.js"
import { createTempWorkspace } from "./helpers.js"
import type { CliIo } from "../src/cli/io.js"

function response(status: number, payload: unknown): McpHttpResponse {
  return {
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: JSON.stringify(payload),
  }
}

function context(homeDir: string, env: NodeJS.ProcessEnv = {}): ModelCommandContext {
  return {
    homeDir,
    env,
    io: { out: () => undefined, err: () => undefined } as unknown as CliIo,
    setExitCode: () => undefined,
  }
}

const openAiProfile: ModelProfile = {
  id: "local-openai",
  credentialRef: "local-openai",
  provider: "openai-compat",
  model: "test-model",
  baseUrl: "https://gateway.example/v1",
  authRequired: true,
  allowPrivateNetwork: false,
}

const anthropicProfile: ModelProfile = {
  id: "local-anthropic",
  credentialRef: "local-anthropic",
  provider: "anthropic",
  model: "claude-test",
  baseUrl: "https://api.anthropic.com",
  authRequired: true,
  allowPrivateNetwork: false,
}

describe("models probe: actual inference", () => {
  it(
    "OpenAI-compatible profile sends a real chat-completions request with its own key",
    async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential(
        { credentialRef: "local-openai", apiKey: "sk-profile-secret" },
        ws.root,
      )
      const send = vi.fn(async () =>
        response(200, { choices: [{ message: { content: "OK" } }] }),
      )
      const result = await probeProfileInference(openAiProfile, context(ws.root), send as never)
      expect(result.ok).toBe(true)
      expect(result.message).toContain("实际推理成功")
      expect(result.message).not.toContain("sk-profile-secret")

      const [url, headers, rawBody, _signal, allowPrivateNetwork] = send.mock.calls[0] as unknown as [

        string,
        Record<string, string>,
        string,
        AbortSignal,
        boolean,
      ]
      expect(url).toBe("https://gateway.example/v1/chat/completions")
      expect(headers.authorization).toBe("Bearer sk-profile-secret")
      expect(JSON.parse(rawBody)).toMatchObject({
        model: "test-model",
        messages: [{ role: "user" }],
      })
      expect(allowPrivateNetwork).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })

  it(
    "Anthropic profile uses the Messages endpoint and Anthropic authentication headers",
    async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential(
        { credentialRef: "local-anthropic", apiKey: "anthropic-secret" },
        ws.root,
      )
      const send = vi.fn(async () =>
        response(200, { content: [{ type: "text", text: "OK" }] }),
      )
      const result = await probeProfileInference(anthropicProfile, context(ws.root), send as never)
      expect(result.ok).toBe(true)

      const [url, headers, rawBody] = send.mock.calls[0] as unknown as [
        string,
        Record<string, string>,
        string,
      ]
      expect(url).toBe("https://api.anthropic.com/v1/messages")
      expect(headers["x-api-key"]).toBe("anthropic-secret")
      expect(headers["anthropic-version"]).toBe("2023-06-01")
      expect(JSON.parse(rawBody)).toMatchObject({
        model: "claude-test",
        max_tokens: 16,
        messages: [{ role: "user" }],
      })
    } finally {
      await ws.cleanup()
    }
  })

  it("fails before network access when a required key is missing", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      const send = vi.fn()
      const result = await probeProfileInference(openAiProfile, context(ws.root), send as never)
      expect(result.ok).toBe(false)
      expect(result.message).toContain("要求认证")
      expect(send).not.toHaveBeenCalled()
    } finally {
      await ws.cleanup()
    }
  })

  it(
    "does not report success for a 2xx response without a recognized text completion",
    async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential({ credentialRef: "local-openai", apiKey: "sk-test" }, ws.root)
      const result = await probeProfileInference(
        openAiProfile,
        context(ws.root),
        (async () => response(200, { choices: [] })) as never,
      )
      expect(result).toMatchObject({ ok: false })
      expect(result.message).toContain("没有可识别的文本推理结果")
    } finally {
      await ws.cleanup()
    }
  })

  it("returns a clear auth failure for 401/403 without leaking the key", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential({ credentialRef: "local-openai", apiKey: "sk-secret" }, ws.root)
      const result = await probeProfileInference(
        openAiProfile,
        context(ws.root),
        (async () => response(401, { error: "unauthorized" })) as never,
      )
      expect(result.ok).toBe(false)
      expect(result.message).toContain("鉴权失败")
      expect(result.message).not.toContain("sk-secret")
    } finally {
      await ws.cleanup()
    }
  })

  it("uses the explicit private-network opt-in from the profile", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential({ credentialRef: "local-openai", apiKey: "sk-test" }, ws.root)
      await saveModelProfiles(
        { version: 1, profiles: [{ ...openAiProfile, allowPrivateNetwork: true }] },
        ws.root,
      )
      const send = vi.fn(async () => response(200, { choices: [{ message: { content: "OK" } }] }))
      await probeProfileInference(
        { ...openAiProfile, allowPrivateNetwork: true },
        context(ws.root),
        send as never,
      )
      const call = send.mock.calls[0] as unknown as [
        string,
        Record<string, string>,
        string,
        AbortSignal,
        boolean,
      ]
      expect(call[4]).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })
})
