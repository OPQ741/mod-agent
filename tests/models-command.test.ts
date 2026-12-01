import { describe, expect, it } from "vitest"
import { probeProfileInference, type ModelCommandContext } from "../src/cli/models-command.js"
import type { ModelProfile } from "../src/model/profiles.js"
import type { McpHttpResponse, postMcpHttp } from "../src/mcp/http-security.js"
import { saveProfileCredential } from "../src/cli/credentials.js"
import { createTempWorkspace } from "./helpers.js"
import type { CliIo } from "../src/cli/io.js"

interface CapturedRequest {
  url: string
  headers: Record<string, string>
  body: string
  allowPrivateNetwork: boolean
}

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

function createSender(requests: CapturedRequest[], result: McpHttpResponse): typeof postMcpHttp {
  return async (url, headers, body, _signal, allowPrivateNetwork) => {
    requests.push({
      url,
      headers,
      body,
      allowPrivateNetwork: allowPrivateNetwork ?? false,
    })
    return result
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
  it("OpenAI-compatible probe sends a chat request", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential(
        { credentialRef: "local-openai", apiKey: "sk-profile-secret" },
        ws.root,
      )
      const requests: CapturedRequest[] = []
      const send = createSender(
        requests,
        response(200, { choices: [{ message: { content: "OK" } }] }),
      )
      const result = await probeProfileInference(openAiProfile, context(ws.root), send)

      expect(result.ok).toBe(true)
      expect(result.message).toContain("实际推理成功")
      expect(result.message).not.toContain("sk-profile-secret")
      expect(requests[0]).toMatchObject({
        url: "https://gateway.example/v1/chat/completions",
        allowPrivateNetwork: false,
      })
      expect(requests[0]?.headers.authorization).toMatch(/^Bearer .+/)
      expect(JSON.parse(requests[0]!.body)).toMatchObject({
        model: "test-model",
        messages: [{ role: "user" }],
      })
    } finally {
      await ws.cleanup()
    }
  })

  it("Anthropic probe uses the Messages endpoint and auth headers", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential(
        { credentialRef: "local-anthropic", apiKey: "anthropic-secret" },
        ws.root,
      )
      const requests: CapturedRequest[] = []
      const send = createSender(
        requests,
        response(200, { content: [{ type: "text", text: "OK" }] }),
      )
      const result = await probeProfileInference(anthropicProfile, context(ws.root), send)

      expect(result.ok).toBe(true)
      expect(requests[0]).toMatchObject({
        url: "https://api.anthropic.com/v1/messages",
        headers: { "anthropic-version": "2023-06-01" },
      })
      expect(requests[0]?.headers["x-api-key"]).toBeTruthy()
      expect(JSON.parse(requests[0]!.body)).toMatchObject({
        model: "claude-test",
        max_tokens: 16,
        messages: [{ role: "user" }],
      })

      const v1Requests: CapturedRequest[] = []
      await probeProfileInference(
        { ...anthropicProfile, baseUrl: "https://api.anthropic.com/v1" },
        context(ws.root),
        createSender(
          v1Requests,
          response(200, { content: [{ type: "text", text: "OK" }] }),
        ),
      )
      expect(v1Requests[0]?.url).toBe("https://api.anthropic.com/v1/messages")
    } finally {
      await ws.cleanup()
    }
  })

  it("fails before network access when a required key is missing", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      let calls = 0
      const send = (async () => {
        calls += 1
        return response(200, {})
      }) as typeof postMcpHttp
      const result = await probeProfileInference(openAiProfile, context(ws.root), send)

      expect(result.ok).toBe(false)
      expect(result.message).toContain("要求认证")
      expect(calls).toBe(0)
    } finally {
      await ws.cleanup()
    }
  })

  it("rejects a 2xx response without text output", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential({ credentialRef: "local-openai", apiKey: "sk-test" }, ws.root)
      const result = await probeProfileInference(
        openAiProfile,
        context(ws.root),
        (async () => response(200, { choices: [] })) as typeof postMcpHttp,
      )

      expect(result).toMatchObject({ ok: false })
      expect(result.message).toContain("没有可识别的文本推理结果")
    } finally {
      await ws.cleanup()
    }
  })

  it("returns a clear auth failure without leaking the key", async () => {
    const ws = await createTempWorkspace("models-probe-")
    try {
      await saveProfileCredential({ credentialRef: "local-openai", apiKey: "sk-secret" }, ws.root)
      const result = await probeProfileInference(
        openAiProfile,
        context(ws.root),
        (async () => response(401, { error: "unauthorized" })) as typeof postMcpHttp,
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
      const requests: CapturedRequest[] = []
      const send = createSender(
        requests,
        response(200, { choices: [{ message: { content: "OK" } }] }),
      )
      await probeProfileInference(
        { ...openAiProfile, allowPrivateNetwork: true },
        context(ws.root),
        send,
      )

      expect(requests[0]?.allowPrivateNetwork).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })
})
