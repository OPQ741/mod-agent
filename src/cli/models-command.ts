import { Command } from "commander"
import { EXIT_ERROR } from "../runtime/driver.js"
import {
  ModelProfileSchema,
  loadModelProfiles,
  saveModelProfiles,
  useModelProfile,
  type ModelProfile,
} from "../model/profiles.js"
import { loadCredentials, saveProfileCredential } from "./credentials.js"
import type { CliIo } from "./io.js"
import { getMcpHttp, postMcpHttp } from "../mcp/http-security.js"
import type { McpHttpResponse } from "../mcp/http-security.js"

export interface ModelCommandContext {
  io: CliIo
  env: NodeJS.ProcessEnv
  homeDir?: string
  setExitCode: (code: number) => void
}

function profileSummary(profile: ModelProfile): string {
  return [
    profile.id.padEnd(18),
    profile.provider.padEnd(15),
    profile.model,
    (profile.credentialRef ?? profile.id).padEnd(18),
    profile.baseUrl,
  ].join("  ")
}

function modelListEndpoint(profile: ModelProfile): string {
  const url = new URL(profile.baseUrl)
  const pathname = url.pathname.replace(/\/+$/, "")
  url.pathname = pathname.endsWith("/v1") ? `${pathname}/models` : `${pathname}/v1/models`
  url.search = ""
  url.hash = ""
  return url.toString()
}

async function testProfile(
  profile: ModelProfile,
  context: ModelCommandContext,
): Promise<{ ok: boolean; message: string; models?: string[] }> {
  const stored = await loadCredentials(context.homeDir)
  if (stored.error) return { ok: false, message: `凭证文件读取失败：${stored.error}` }
  const profileKey = stored.values?.profiles?.[profile.credentialRef ?? profile.id]?.apiKey
  const key =
    profile.provider === "anthropic"
      ? (context.env.ANTHROPIC_API_KEY ?? profileKey ?? stored.values?.anthropic?.apiKey)
      : (context.env.OPENAI_API_KEY ?? profileKey ?? stored.values?.openai?.apiKey)
  const authRequired = profile.provider === "anthropic" || profile.authRequired
  if (authRequired && !key) {
    const envName = profile.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"
    const credentialPath = profile.provider === "anthropic" ? "anthropic.apiKey" : "openai.apiKey"
    return {
      ok: false,
      message:
        `该 Profile 要求认证，但未找到 ${envName}、Profile 凭证（mod models set-key ${profile.id}）` +
        `或 ~/.mod/credentials 中的 ${credentialPath}`,
    }
  }
  const headers: Record<string, string> = { accept: "application/json" }
  if (profile.provider === "anthropic") {
    headers["x-api-key"] = key as string
    headers["anthropic-version"] = "2023-06-01"
  } else if (key) headers.authorization = `Bearer ${key}`

  const endpoint = modelListEndpoint(profile)
  try {
    const response = await getMcpHttp(
      endpoint,
      headers,
      AbortSignal.timeout(10_000),
      profile.allowPrivateNetwork,
    )
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        return { ok: false, message: `HTTP ${response.status}：鉴权失败，请检查 Key 和账号权限` }
      if (response.status === 404 || response.status === 405)
        return {
          ok: false,
          message: `HTTP ${response.status}：端点未提供标准 /models 列表接口；这不代表实际推理接口不可用`,
        }
      return { ok: false, message: `HTTP ${response.status}：模型列表请求失败` }
    }
    let models: string[] | undefined
    try {
      const body: unknown = JSON.parse(response.text)
      if (typeof body === "object" && body !== null && "data" in body && Array.isArray(body.data)) {
        models = body.data.flatMap((item) =>
          typeof item === "object" && item !== null && "id" in item && typeof item.id === "string"
            ? [item.id]
            : [],
        )
      }
    } catch {
      // 连接成功但没有可解析列表也不等同于模型推理成功。
    }
    if (models && !models.includes(profile.model)) {
      return {
        ok: true,
        message: `HTTP 连接成功，但列表中未发现模型 ${profile.model}（可能是服务商自定义别名）`,
        models,
      }
    }
    return {
      ok: true,
      message: "模型列表接口连接成功；尚未验证实际推理、流式输出或工具调用",
      ...(models ? { models } : {}),
    }
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.name === "TimeoutError"
          ? "连接超时（10 秒），检查网络、DNS、代理和服务端状态"
          : `连接失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Run one real, non-streaming inference request through the profile's configured
 * protocol. This is intentionally separate from /models discovery.
 */
export async function probeProfileInference(
  profile: ModelProfile,
  context: ModelCommandContext,
  send: typeof postMcpHttp = postMcpHttp,
): Promise<{ ok: boolean; message: string }> {
  const stored = await loadCredentials(context.homeDir)
  if (stored.error) {
    return { ok: false, message: "凭证文件读取失败：" + stored.error }
  }

  const credentialRef = profile.credentialRef ?? profile.id
  const profileKey = stored.values?.profiles?.[credentialRef]?.apiKey
  const key =
    profile.provider === "anthropic"
      ? (context.env.ANTHROPIC_API_KEY ?? profileKey ?? stored.values?.anthropic?.apiKey)
      : (context.env.OPENAI_API_KEY ?? profileKey ?? stored.values?.openai?.apiKey)

  if ((profile.provider === "anthropic" || profile.authRequired) && !key) {
    return {
      ok: false,
      message:
        "该 Profile 要求认证，但未找到 API Key（环境变量、Profile 凭证或 ~/.mod/credentials）",
    }
  }

  const base = new URL(profile.baseUrl)
  const path = base.pathname.replace(/\/+$/, "")
  if (profile.provider === "anthropic") {
    base.pathname = path.endsWith("/v1") ? path + "/messages" : path + "/v1/messages"
  } else {
    base.pathname = path + "/chat/completions"
  }
  base.search = ""
  base.hash = ""

  const headers: Record<string, string> = { "content-type": "application/json" }
  if (profile.provider === "anthropic") {
    headers["x-api-key"] = key as string
    headers["anthropic-version"] = "2023-06-01"
  } else if (key) {
    headers.authorization = "Bearer " + key
  }

  const body = {
    model: profile.model,
    max_tokens: 16,
    messages: [{ role: "user", content: "Reply with the single word OK." }],
  }

  try {
    const response: McpHttpResponse = await send(
      base.toString(),
      headers,
      JSON.stringify(body),
      AbortSignal.timeout(15_000),
      profile.allowPrivateNetwork,
    )
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          message: "HTTP " + response.status + "：推理接口鉴权失败",
        }
      }
      if (response.status === 404 || response.status === 405) {
        return {
          ok: false,
          message: "HTTP " + response.status + "：推理端点不存在或不支持 POST",
        }
      }
      return {
        ok: false,
        message: "HTTP " + response.status + "：推理请求失败",
      }
    }

    let payload: unknown
    try {
      payload = JSON.parse(response.text)
    } catch {
      return { ok: false, message: "推理接口返回的不是合法 JSON" }
    }

    let completion = ""
    if (typeof payload === "object" && payload !== null) {
      if (
        profile.provider === "anthropic" &&
        "content" in payload &&
        Array.isArray(payload.content)
      ) {
        completion = payload.content
          .filter(
            (block): block is { type: "text"; text: string } =>
              typeof block === "object" &&
              block !== null &&
              "type" in block &&
              block.type === "text" &&
              "text" in block &&
              typeof block.text === "string",
          )
          .map((block) => block.text)
          .join("")
      } else if ("choices" in payload && Array.isArray(payload.choices)) {
        const first = payload.choices[0]
        if (typeof first === "object" && first !== null && "message" in first) {
          const message = first.message
          if (
            typeof message === "object" &&
            message !== null &&
            "content" in message &&
            typeof message.content === "string"
          ) {
            completion = message.content
          }
        }
      }
    }

    if (!completion.trim()) {
      return {
        ok: false,
        message: "请求已返回 2xx，但响应中没有可识别的文本推理结果",
      }
    }
    return {
      ok: true,
      message: "实际推理成功（模型 " + profile.model + "，响应 " + completion.length + " 字符）",
    }
  } catch (error) {
    const message =
      error instanceof Error && error.name === "TimeoutError"
        ? "推理超时（15 秒）；检查网络、DNS、代理和服务端状态"
        : "推理连接失败：" + (error instanceof Error ? error.message : String(error))
    return { ok: false, message }
  }
}

export function registerModelCommands(program: Command, context: ModelCommandContext): void {
  const models = program
    .command("models")
    .description("管理可复用的模型连接档案（API Key 独立保存在 ~/.mod/credentials）")

  models
    .command("list")
    .description("列出已保存的模型档案")
    .action(async () => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        if (file.profiles.length === 0) {
          context.io.out("尚无模型档案。使用 mod models add 创建一个。\n")
          return
        }
        context.io.out("ID                  PROVIDER         MODEL  CREDENTIAL  BASE URL\n")
        for (const profile of file.profiles) context.io.out(profileSummary(profile) + "\n")
      } catch (error) {
        context.io.err(`${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command("add")
    .description("新增或更新模型档案（更新已有 ID 需要 --force）")
    .requiredOption("--id <id>", "档案唯一 ID")
    .option("--provider <provider>", "anthropic | openai-compat")
    .option("--model <model>", "上游模型 ID")
    .option("--base-url <url>", "API Base URL")
    .option("--name <name>", "显示名称")
    .option("--credential-ref <id>", "该 Profile 使用的凭证槽位（默认使用 Profile ID）")
    .option("--auth <mode>", "认证策略：required | optional（默认 optional）", "optional")
    .option(
      "--allow-private-network",
      "允许 models test/probe 访问本机/私网端点（仅对可信端点使用）",
    )
    .option("--context-window <tokens>", "上下文窗口 token 数")
    .option("--input-price <usd>", "每百万输入 token 价格")
    .option("--output-price <usd>", "每百万输出 token 价格")
    .option("--force", "覆盖同 ID 档案")
    .action(
      async (
        options: {
          id: string
          provider?: string
          model?: string
          baseUrl?: string
          name?: string
          credentialRef?: string
          contextWindow?: string
          inputPrice?: string
          outputPrice?: string
          auth?: string
          allowPrivateNetwork?: boolean
          force?: boolean
        },
        command: Command,
      ) => {
        try {
          const globalOptions = command.optsWithGlobals() as {
            provider?: string
            model?: string
            baseUrl?: string
          }
          const provider = options.provider ?? globalOptions.provider
          const model = options.model ?? globalOptions.model
          const baseUrl = options.baseUrl ?? globalOptions.baseUrl
          if (!provider || !model || !baseUrl)
            throw new Error("必须提供 --provider、--model 和 --base-url")
          if ((options.inputPrice === undefined) !== (options.outputPrice === undefined)) {
            throw new Error("--input-price 与 --output-price 必须同时提供；未知价格请不要伪填为 0")
          }
          const candidate = ModelProfileSchema.parse({
            id: options.id,
            credentialRef: options.credentialRef ?? options.id,
            provider,
            model,
            baseUrl,
            authRequired: provider === "anthropic" || options.auth === "required",
            allowPrivateNetwork: Boolean(options.allowPrivateNetwork),
            ...(options.auth !== "required" && options.auth !== "optional"
              ? (() => {
                  throw new Error("--auth 只能是 required 或 optional")
                })()
              : {}),
            ...(options.name ? { name: options.name } : {}),
            ...(options.contextWindow
              ? { contextWindowTokens: Number(options.contextWindow) }
              : {}),
            ...(options.inputPrice !== undefined || options.outputPrice !== undefined
              ? {
                  pricing: {
                    inputUsdPerMTok: Number(options.inputPrice ?? 0),
                    outputUsdPerMTok: Number(options.outputPrice ?? 0),
                  },
                }
              : {}),
          })
          const file = await loadModelProfiles(context.homeDir)
          const existing = file.profiles.findIndex((profile) => profile.id === candidate.id)
          if (existing >= 0 && !options.force) {
            context.io.err(`档案 ${candidate.id} 已存在；更新请加 --force\n`)
            context.setExitCode(EXIT_ERROR)
            return
          }
          const next = [...file.profiles]
          if (existing >= 0) next[existing] = candidate
          else next.push(candidate)
          await saveModelProfiles({ version: 1, profiles: next }, context.homeDir)
          context.io.out(
            `已保存模型档案 ${candidate.id}（凭证槽位 ${candidate.credentialRef ?? candidate.id}）。` +
              `使用 mod models set-key ${candidate.id} 安全写入独立 API Key。\n`,
          )
        } catch (error) {
          context.io.err(
            `模型档案无效或保存失败：${error instanceof Error ? error.message : String(error)}\n`,
          )
          context.setExitCode(EXIT_ERROR)
        }
      },
    )

  models
    .command("set-key <id>")
    .description("为指定模型档案安全写入独立 API Key（隐藏输入，不接受命令行明文）")
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        if (!context.io.isTty || !context.io.askSecret) {
          context.io.err("当前终端不支持隐藏输入；请在交互式终端运行 mod models set-key。\n")
          context.setExitCode(EXIT_ERROR)
          return
        }
        const credentialRef = profile.credentialRef ?? profile.id
        const secret = await context.io.askSecret(`? 输入 ${id} 的 API Key（隐藏输入） `)
        context.io.out("\n")
        if (secret === null) {
          context.io.out("已取消，未修改凭证。\n")
          return
        }
        const apiKey = secret.trim()
        if (!apiKey) {
          context.io.err("Key 不能为空，未修改凭证。\n")
          context.setExitCode(EXIT_ERROR)
          return
        }
        await saveProfileCredential({ credentialRef, apiKey }, context.homeDir)
        context.io.out(`✓ 已为模型档案 ${id} 保存独立凭证（槽位 ${credentialRef}）。\n`)
      } catch (error) {
        context.io.err(
          `写入模型凭证失败：${error instanceof Error ? error.message : String(error)}\n`,
        )
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command("edit <id>")
    .description("编辑已有模型档案；未提供的字段保持不变")
    .option("--name <name>", "显示名称")
    .option("--provider <provider>", "anthropic | openai-compat")
    .option("--model <model>", "上游模型 ID")
    .option("--base-url <url>", "API Base URL")
    .option("--credential-ref <id>", "该 Profile 使用的凭证槽位")
    .option("--auth <mode>", "required | optional")
    .option("--allow-private-network", "允许 models test/probe 访问本机/私网端点")
    .option("--public-only", "撤销私网端点访问许可")
    .option("--context-window <tokens>", "上下文窗口 token 数")
    .option("--input-price <usd>", "每百万输入 token 价格")
    .option("--output-price <usd>", "每百万输出 token 价格")
    .action(
      async (
        id: string,
        options: {
          name?: string
          provider?: string
          model?: string
          baseUrl?: string
          credentialRef?: string
          auth?: string
          allowPrivateNetwork?: boolean
          publicOnly?: boolean
          contextWindow?: string
          inputPrice?: string
          outputPrice?: string
        },
        command: Command,
      ) => {
        try {
          const globalOptions = command.optsWithGlobals() as {
            provider?: string
            model?: string
            baseUrl?: string
          }
          const provider = options.provider ?? globalOptions.provider
          const model = options.model ?? globalOptions.model
          const baseUrl = options.baseUrl ?? globalOptions.baseUrl
          const file = await loadModelProfiles(context.homeDir)
          const index = file.profiles.findIndex((profile) => profile.id === id)
          if (index < 0) {
            context.io.err("找不到模型档案：" + id + "\n")
            context.setExitCode(EXIT_ERROR)
            return
          }
          const current = file.profiles[index]
          if (!current) return
          if (
            options.auth !== undefined &&
            options.auth !== "required" &&
            options.auth !== "optional"
          ) {
            throw new Error("--auth 只能是 required 或 optional")
          }
          if (
            (options.inputPrice === undefined) !== (options.outputPrice === undefined) &&
            current.pricing === undefined
          ) {
            throw new Error("当前档案没有完整价格信息；请同时提供 --input-price 和 --output-price")
          }
          const updated = ModelProfileSchema.parse({
            ...current,
            ...(options.name !== undefined ? { name: options.name } : {}),
            ...(provider !== undefined ? { provider } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(baseUrl !== undefined ? { baseUrl } : {}),
            ...(options.credentialRef !== undefined
              ? { credentialRef: options.credentialRef }
              : {}),
            authRequired:
              (provider ?? current.provider) === "anthropic" ||
              (options.auth !== undefined ? options.auth === "required" : current.authRequired),
            ...(options.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
            ...(options.publicOnly ? { allowPrivateNetwork: false } : {}),
            ...(options.contextWindow !== undefined
              ? { contextWindowTokens: Number(options.contextWindow) }
              : {}),
            ...(options.inputPrice !== undefined || options.outputPrice !== undefined
              ? {
                  pricing: {
                    inputUsdPerMTok: Number(
                      options.inputPrice ?? current.pricing?.inputUsdPerMTok ?? 0,
                    ),
                    outputUsdPerMTok: Number(
                      options.outputPrice ?? current.pricing?.outputUsdPerMTok ?? 0,
                    ),
                  },
                }
              : {}),
          })
          const next = [...file.profiles]
          next[index] = updated
          await saveModelProfiles({ version: 1, profiles: next }, context.homeDir)
          context.io.out("已更新模型档案 " + id + "\n")
        } catch (error) {
          context.io.err(
            "编辑模型档案失败：" + (error instanceof Error ? error.message : String(error)) + "\n",
          )
          context.setExitCode(EXIT_ERROR)
        }
      },
    )

  models
    .command("remove <id>")
    .description("删除模型档案")
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const next = file.profiles.filter((profile) => profile.id !== id)
        if (next.length === file.profiles.length) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        await saveModelProfiles({ version: 1, profiles: next }, context.homeDir)
        context.io.out(`已删除模型档案 ${id}。不会删除 API Key。\n`)
      } catch (error) {
        context.io.err(`${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command("use <id>")
    .description("将模型档案设为用户级默认配置")
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const filePath = await useModelProfile(profile, context.homeDir)
        context.io.out(
          `已启用 ${id}：${profile.provider} / ${profile.model}\n用户配置已更新：${filePath}\n`,
        )
      } catch (error) {
        context.io.err(`启用模型失败：${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command("probe <id>")
    .description("发送一次真实的非流式推理请求；会产生少量 token 费用")
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const result = await probeProfileInference(profile, context)
        context.io.out(`档案：${id}\n结果：${result.message}\n`)
        if (!result.ok) context.setExitCode(EXIT_ERROR)
      } catch (error) {
        context.io.err(`推理测试失败：${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })

  models
    .command("test <id>")
    .alias("discover")
    .description("测试模型服务的标准 /models 连通性并发现可用模型（不产生推理费用）")
    .action(async (id: string) => {
      try {
        const file = await loadModelProfiles(context.homeDir)
        const profile = file.profiles.find((item) => item.id === id)
        if (!profile) {
          context.io.err(`找不到模型档案：${id}\n`)
          context.setExitCode(EXIT_ERROR)
          return
        }
        const result = await testProfile(profile, context)
        context.io.out(
          `档案：${id}\n端点：${modelListEndpoint(profile)}\n结果：${result.message}\n`,
        )
        if (result.models)
          context.io.out(`模型列表：\n${result.models.map((model) => `  - ${model}`).join("\n")}\n`)
        if (!result.ok) context.setExitCode(EXIT_ERROR)
      } catch (error) {
        context.io.err(`连接测试失败：${error instanceof Error ? error.message : String(error)}\n`)
        context.setExitCode(EXIT_ERROR)
      }
    })
}
