import { describe, expect, it } from "vitest"
import {
  createModelAdapter,
  getModelAdapter,
  listModelAdapters,
} from "../src/model/adapter-registry.js"

describe("model adapter registry", () => {
  it("注册 Anthropic Messages 与 OpenAI Chat Completions 两种协议适配器", () => {
    const adapters = listModelAdapters()
    expect(adapters.map((adapter) => adapter.id)).toEqual(["anthropic", "openai-compat"])
    expect(getModelAdapter("anthropic").protocol).toBe("anthropic-messages")
    expect(getModelAdapter("openai-compat").protocol).toBe("openai-chat-completions")
  })

  it("通过注册表创建协议客户端，并保留统一 ModelProvider 契约", () => {
    const pricing = { inputUsdPerMTok: 1, outputUsdPerMTok: 2 }
    const anthropic = createModelAdapter("anthropic", { apiKey: "test-key", pricing })
    const compatible = createModelAdapter("openai-compat", {
      baseUrl: "http://127.0.0.1:11434/v1",
      pricing,
    })
    expect(anthropic.id).toBe("anthropic")
    expect(anthropic.capabilities.toolCalling).toBe(true)
    expect(compatible.id).toBe("openai-compat")
    expect(compatible.capabilities.streaming).toBe(true)
  })
})
