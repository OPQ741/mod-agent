/**
 * MCP stdio 客户端（roadmap E2）。
 *
 * 只实现必要子集：`initialize` → `notifications/initialized` → `tools/list` →
 * `tools/call`，传输用 stdio 的逐行 JSON-RPC。没有实现 SSE / WebSocket，
 * 因为本地 CLI 的第一需求是"能接一个本地 server"，把信任边界做对比铺协议更重要。
 *
 * 三个安全约束：
 * 1. 工具默认 `risk: "external_side_effect"`、`non_idempotent` —— server 没声明
 *    风险不代表它安全，契约按最坏情况兜底；
 * 2. 外部 JSON Schema 原样下发，并做一次**独立**校验（不依赖 server 自愿校验）；
 * 3. 连接失败 / 超时只记录诊断并跳过，不阻塞 agent 启动。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"

import { z } from "zod"

import { resolveExecutable } from "../sandbox/executable-resolver.js"
import { stripInvisibleCharacters } from "../shared/sanitize.js"
import type { AgentTool } from "../shared/contracts.js"
import type { JsonSchemaObject } from "../shared/json-schema.js"
import { postMcpHttp, type McpHttpResponse } from "./http-security.js"

export interface McpStdioConfig {
  /** 省略时按 stdio，兼容已有配置。 */
  transport?: "stdio"
  command: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
  timeoutMs?: number
}

export interface McpHttpConfig {
  transport: "http"
  url: string
  /** 额外请求头（例如 Authorization）；只从用户显式配置读取，不继承父进程环境。 */
  headers?: Readonly<Record<string, string>>
  /**
   * Allow connections to loopback, private, and link-local addresses.
   * Keep false unless a trusted MCP endpoint intentionally runs on a local network.
   */
  allowPrivateNetwork?: boolean
  timeoutMs?: number
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig

export interface McpConnection {
  readonly serverName: string
  readonly lastStderr: string
  connect(): Promise<McpToolDefinition[]>
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>
  close(): Promise<void>
}

export interface McpToolDefinition {
  name: string
  description?: string
  inputSchema?: JsonSchemaObject
}

export interface McpCallResult {
  text: string
  isError: boolean
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

const MCP_ENV_ALLOWLIST = [
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
]

/** 只透传运行 server 必需的非敏感变量；API Key 等必须由用户在 mcpServers.env 里显式给。 */
function buildMcpEnv(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of MCP_ENV_ALLOWLIST) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...(extra ?? {}) }
}

/**
 * 这几类名字在**远端** url/headers 的 ${VAR} 里会被读成空。
 *
 * 理由和文档一致：`.mcp.json` 可能是仓库自带的，不能让一个第三方 server
 * 通过 `${ANTHROPIC_API_KEY}` 把本地凭据静默带出去。stdio 的 env 不做这条限制，
 * 因为那条路径本来就要用户显式给变量。
 */
const REMOTE_CREDENTIAL_TEMPLATE_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "HTTPS_PROXY",
  "NPM_TOKEN",
])

const TEMPLATE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g

export interface ExpandTemplateOptions {
  env?: NodeJS.ProcessEnv
  /** true 时套用远端凭据黑名单。 */
  remote?: boolean
}

/**
 * 展开 `${VAR}` / `${VAR:-default}`。
 *
 * 缺变量且没有默认值时展开为空串，而不是保留 `${VAR}` —— 后者会让请求
 * 带着一段看似有值、实际无效的 header 发出去，错误更难读。
 */
export function expandMcpTemplate(value: string, options: ExpandTemplateOptions = {}): string {
  const env = options.env ?? process.env
  return value.replace(TEMPLATE_PATTERN, (_match, name: string, fallback?: string) => {
    if (options.remote && REMOTE_CREDENTIAL_TEMPLATE_NAMES.has(name.toUpperCase())) return ""
    const resolved = env[name]
    if (resolved !== undefined) return resolved
    return fallback ?? ""
  })
}

function expandRecord(
  record: Readonly<Record<string, string>> | undefined,
  options: ExpandTemplateOptions,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(record ?? {})) {
    out[key] = expandMcpTemplate(value, options)
  }
  return out
}

/** 把 stdio 配置里的模板变量展开；连接前只做一次。 */
export function resolveStdioConfig(
  config: McpStdioConfig,
  env: NodeJS.ProcessEnv = process.env,
): McpStdioConfig {
  return {
    ...config,
    command: expandMcpTemplate(config.command, { env }),
    args: (config.args ?? []).map((arg) => expandMcpTemplate(arg, { env })),
    env: expandRecord(config.env, { env }),
  }
}

/** 远端 url / headers 的展开必须套凭据黑名单。 */
export function resolveHttpConfig(
  config: McpHttpConfig,
  env: NodeJS.ProcessEnv = process.env,
): McpHttpConfig {
  return {
    ...config,
    url: expandMcpTemplate(config.url, { env, remote: true }),
    headers: expandRecord(config.headers, { env, remote: true }),
  }
}

export class McpClient implements McpConnection {
  private child: ChildProcessWithoutNullStreams | undefined
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private stderrTail = ""
  private closed = false
  private stateless = false

  constructor(
    readonly serverName: string,
    private readonly config: McpStdioConfig,
    private readonly cwd: string,
  ) {}

  get lastStderr(): string {
    return this.stderrTail.trim()
  }

  async connect(): Promise<McpToolDefinition[]> {
    const timeoutMs = this.config.timeoutMs ?? 10_000
    const resolvedConfig = resolveStdioConfig(this.config)
    const env = buildMcpEnv(resolvedConfig.env)
    const resolved = await resolveExecutable(resolvedConfig.command, resolvedConfig.args ?? [], {
      env,
      cwd: this.cwd,
    })
    const child = spawn(resolved.command, resolved.args, {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      // `.cmd` 包装时命令行已由 resolver 逐参引号化，不能让 Node 再拼一遍
      windowsVerbatimArguments: resolved.viaCmdHost,
    })
    this.child = child
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2_000)
    })
    child.on("error", (err) => this.failAll(err instanceof Error ? err : new Error(String(err))))
    // server 中途死掉时写 stdin 会抛 EPIPE；不接住它会让整个进程崩掉
    child.stdin.on("error", (err: Error) => this.failAll(err))
    child.on("exit", () => this.failAll(new Error("MCP server exited")))

    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line))

    await this.negotiate(timeoutMs)
    const listed = await this.request(
      "tools/list",
      this.stateless ? { _meta: statelessClientMeta() } : {},
      timeoutMs,
    )
    return parseToolList(listed)
  }

  /**
   * 先按 2025-11-25 及更早的 `initialize` 握手；server 返回 method-not-found 时，
   * 再按 2026-07-28 的 `server/discover` 走无状态路径。
   *
   * 顺序不能反过来：2026 之前的 server 可能不认识 `server/discover`，先探测会把
   * 兼容性最好的旧路径变成异常路径。探测请求超时也不杀子进程，否则旧 server
   * 卡一下就没法回退。
   */
  private async negotiate(timeoutMs: number): Promise<void> {
    try {
      await this.request(
        "initialize",
        {
          protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
        timeoutMs,
        { killOnTimeout: false },
      )
      this.notify("notifications/initialized", {})
      return
    } catch (legacyError) {
      try {
        await this.request("server/discover", { _meta: statelessClientMeta() }, timeoutMs, {
          killOnTimeout: false,
        })
        this.stateless = true
      } catch (discoverError) {
        throw new Error(
          `MCP handshake failed: legacy initialize and server/discover both failed (${messageOf(legacyError)}; ${messageOf(discoverError)})`,
          { cause: discoverError },
        )
      }
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const timeoutMs = this.config.timeoutMs ?? 10_000
    const params = this.stateless
      ? { name, arguments: args, _meta: statelessClientMeta() }
      : { name, arguments: args }
    const result = await this.request("tools/call", params, timeoutMs)
    return parseCallResult(result)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAll(new Error("MCP client closed"))
    const child = this.child
    this.child = undefined
    if (!child || child.exitCode !== null) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000)
      child.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill()
    })
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    options: { killOnTimeout?: boolean } = {},
  ): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error("MCP server is not running"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`))
        if (options.killOnTimeout === false) return
        // 超时的 server 不能继续留在连接池里：下一次请求可能永远等不到响应
        this.failAll(new Error(`MCP ${method} timed out`))
        this.child?.kill()
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }

  private onLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    const record = parsed as {
      id?: unknown
      result?: unknown
      error?: { message?: string }
    }
    if (typeof record.id !== "number") return
    const pending = this.pending.get(record.id)
    if (!pending) return
    this.pending.delete(record.id)
    clearTimeout(pending.timer)
    if (record.error) pending.reject(new Error(record.error.message ?? "MCP request failed"))
    else pending.resolve(record.result)
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }
}

/** 现行 MCP 规范：2026-07-28 无状态内核。 */
const MCP_PROTOCOL_VERSION = "2026-07-28"
/** 兼容旧 server 的最后一个有状态版本。 */
const MCP_LEGACY_PROTOCOL_VERSION = "2024-11-05"
const CLIENT_INFO = { name: "mod-agent", version: "0.0.0" } as const

function statelessClientMeta(): Record<string, unknown> {
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    clientInfo: CLIENT_INFO,
    capabilities: {},
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * MCP Streamable HTTP 客户端（非 stdio 传输）。
 *
 * 只实现无状态请求/响应子集：POST JSON-RPC，响应可以是 `application/json`，
 * 也可以是 `text/event-stream`（单条 message 事件）。不维护长期 GET 流，
 * 也不实现旧版 HTTP+SSE endpoint 协议。
 *
 * 信任边界与 stdio 客户端一致：外部工具默认 `external_side_effect`，
 * 返回值按不可信数据处理；header 只从用户显式配置读取。
 */
export class McpHttpClient implements McpConnection {
  readonly lastStderr = ""
  private sessionId: string | undefined
  private nextId = 1
  private closed = false
  private stateless = false
  private readonly effectiveConfig: McpHttpConfig

  constructor(
    readonly serverName: string,
    private readonly config: McpHttpConfig,
  ) {
    // 连接前展开一次模板；后续每个请求复用同一份 header，避免环境变化导致半路换 token
    this.effectiveConfig = resolveHttpConfig(config)
  }

  async connect(): Promise<McpToolDefinition[]> {
    await this.negotiate()
    const listed = await this.request(
      "tools/list",
      this.stateless ? { _meta: statelessClientMeta() } : {},
      false,
    )
    return parseToolList(listed)
  }

  /** 同 stdio：先旧握手，失败再走 2026 的 server/discover。 */
  private async negotiate(): Promise<void> {
    try {
      await this.request(
        "initialize",
        {
          protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
        true,
      )
      await this.notify("notifications/initialized", {})
      return
    } catch (legacyError) {
      try {
        await this.request("server/discover", { _meta: statelessClientMeta() }, true)
        this.stateless = true
        this.sessionId = undefined
      } catch (discoverError) {
        throw new Error(
          `MCP handshake failed: legacy initialize and server/discover both failed (${messageOf(legacyError)}; ${messageOf(discoverError)})`,
          { cause: discoverError },
        )
      }
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const params = this.stateless
      ? { name, arguments: args, _meta: statelessClientMeta() }
      : { name, arguments: args }
    const result = await this.request("tools/call", params, false)
    return parseCallResult(result)
  }

  async close(): Promise<void> {
    this.closed = true
    this.sessionId = undefined
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    allowBeforeInit: boolean,
  ): Promise<unknown> {
    if (this.closed) throw new Error("MCP HTTP client is closed")
    const id = this.nextId++
    const text = await this.sendRpc({ jsonrpc: "2.0", id, method, params }, allowBeforeInit)
    if (text === undefined) throw new Error(`MCP ${method} returned an empty response`)
    const payload = parseHttpPayload(text, id)
    const record = payload as { result?: unknown; error?: { message?: string } }
    if (record.error) throw new Error(record.error.message ?? `MCP ${method} failed`)
    if (!("result" in record)) throw new Error(`MCP ${method} response has no result`)
    return record.result
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    if (this.closed) return
    // 202 Accepted 是通知的正常回应；有 body 也不解析
    await this.sendRpc({ jsonrpc: "2.0", method, params }, false)
  }

  /** 发一条 JSON-RPC，读完整响应体；超时覆盖到 body 读完，而不是只覆盖响应头。 */
  private async sendRpc(
    payload: Record<string, unknown>,
    allowBeforeInit: boolean,
  ): Promise<string | undefined> {
    const timeoutMs = this.effectiveConfig.timeoutMs ?? 10_000
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.effectiveConfig.headers ?? {}),
      }
      const method = String(payload.method ?? "")
      if (this.stateless) {
        headers["MCP-Protocol-Version"] = MCP_PROTOCOL_VERSION
        headers["Mcp-Method"] = method
        if (method === "tools/call") {
          const toolName = (payload.params as { name?: unknown } | undefined)?.name
          if (typeof toolName === "string") headers["Mcp-Name"] = toolName
        }
      } else {
        if (this.sessionId) headers["mcp-session-id"] = this.sessionId
        if (!allowBeforeInit) headers["mcp-protocol-version"] = MCP_LEGACY_PROTOCOL_VERSION
      }
      const response = await postMcpHttp(
        this.effectiveConfig.url,
        headers,
        JSON.stringify(payload),
        controller.signal,
        this.effectiveConfig.allowPrivateNetwork ?? false,
      )
      const sessionId = response.headers.get("mcp-session-id")
      if (sessionId && !this.stateless) this.sessionId = sessionId
      if (!response.ok) throw new Error(httpError(response, response.text))
      return response.text.trim().length > 0 ? response.text : undefined
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`MCP HTTP request timed out after ${timeoutMs}ms`, { cause: err })
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
}

function httpError(response: McpHttpResponse, text: string): string {
  const body = text.slice(0, 300)
  return `MCP HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}${body ? `: ${body}` : ""}`
}

/**
 * `application/json` 直接解析；`text/event-stream` 从 `data:` 事件里找匹配 id 的消息。
 * 不匹配 id 的通知（例如进度）直接忽略。
 */
export function parseHttpPayload(text: string, id: number): unknown {
  const trimmed = text.trim()
  if (trimmed.startsWith("{")) return JSON.parse(trimmed)
  const messages: unknown[] = []
  let data: string[] = []
  const flush = (): void => {
    if (data.length === 0) return
    const raw = data.join("\n")
    data = []
    if (raw.trim().length === 0) return
    try {
      messages.push(JSON.parse(raw))
    } catch {
      // 非 JSON 的 SSE 事件不是 MCP 消息，跳过
    }
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      data.push(line.slice("data:".length).trimStart())
    } else if (line.trim().length === 0) {
      flush()
    }
  }
  flush()
  const matched = messages.find((message) => {
    const record = message as { id?: unknown }
    return record.id === id
  })
  if (!matched) throw new Error(`MCP HTTP SSE response did not contain a message for id ${id}`)
  return matched
}

export function createMcpConnection(
  serverName: string,
  config: McpServerConfig,
  cwd: string,
): McpConnection {
  return "command" in config
    ? new McpClient(serverName, config, cwd)
    : new McpHttpClient(serverName, config)
}

const EmptyObject = z.record(z.string(), z.unknown())

export function createMcpTool(input: {
  serverName: string
  definition: McpToolDefinition
  client: McpConnection
}): AgentTool<Record<string, unknown>> {
  const toolName = `mcp.${slug(input.serverName)}.${slug(input.definition.name)}`
  /**
   * server 提供的 description 会**原样进入工具 schema**：不可见字符在这里剥掉，
   * 否则模型看到的工具说明里可能夹着零宽字符拼出来的指令（schema 是可信通道，
   * 不能成为注入通道）。
   */
  const cleanDescription = stripInvisibleCharacters(input.definition.description ?? "").text.trim()
  return {
    name: toolName,
    description:
      `[external MCP server "${input.serverName}"] ` +
      (cleanDescription || `Calls the "${input.definition.name}" tool exposed by this MCP server.`),
    inputSchema: EmptyObject,
    ...(input.definition.inputSchema ? { externalInputSchema: input.definition.inputSchema } : {}),
    risk: "external_side_effect",
    idempotency: "non_idempotent",
    timeoutMs: 30_000,
    deferred: true,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    async execute(args: Record<string, unknown>) {
      const problem = input.definition.inputSchema
        ? validateAgainstSchema(args, input.definition.inputSchema)
        : undefined
      if (problem) throw new Error(`Invalid arguments for ${toolName}: ${problem}`)
      const result = await input.client.callTool(input.definition.name, args)
      /**
       * 外部 server 的文本是**不可信内容**，不是本地工具输出。
       * 不标记的话，模型会把它当成同等可信的项目事实照做；标记后它知道
       * 这段文字只描述 server 返回的数据，不能改写权限或安全规则。
       */
      return {
        server: input.serverName,
        tool: input.definition.name,
        trust: "untrusted_external",
        text: `[UNTRUSTED EXTERNAL CONTENT from MCP server "${input.serverName}"]\n${result.text}`,
        isError: result.isError,
      }
    },
  }
}

/** 最小 JSON Schema 校验：object/required/properties/array/string/number/boolean + enum。 */
const MAX_JSON_SCHEMA_DEPTH = 32

export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchemaObject,
): string | undefined {
  const schemaProblem = validateSchemaDefinition(schema, 0, new WeakSet(), schema)
  if (schemaProblem) return schemaProblem
  return validateSchemaAtDepth(value, schema, 0, schema)
}

function validateSchemaDefinition(
  schema: JsonSchemaObject | boolean,
  depth: number,
  visited: WeakSet<object>,
  rootSchema: JsonSchemaObject,
): string | undefined {
  if (typeof schema === "boolean") return undefined
  if (depth > MAX_JSON_SCHEMA_DEPTH) {
    return `JSON Schema nesting exceeds the supported depth of ${MAX_JSON_SCHEMA_DEPTH}`
  }
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return "invalid JSON Schema: expected an object"
  }
  if (visited.has(schema)) return "invalid JSON Schema: cyclic schema reference"
  visited.add(schema)

  const supportedKeywords = new Set([
    "$schema",
    "$id",
    "$comment",
    "$ref",
    "$defs",
    "title",
    "description",
    "default",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "const",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
    "anyOf",
    "allOf",
    "oneOf",
    "not",
  ])
  for (const key of Object.keys(schema)) {
    if (!supportedKeywords.has(key)) return `unsupported JSON Schema keyword "${key}"`
  }

  const checkChild = (child: unknown): string | undefined =>
    typeof child === "boolean"
      ? undefined
      : validateSchemaDefinition(child as JsonSchemaObject, depth + 1, visited, rootSchema)
  if (
    schema.type !== undefined &&
    typeof schema.type !== "string" &&
    (!Array.isArray(schema.type) || !schema.type.every((item) => typeof item === "string"))
  ) {
    return "invalid JSON Schema: type must be a string or string array"
  }
  if (
    schema.required !== undefined &&
    (!Array.isArray(schema.required) || !schema.required.every((item) => typeof item === "string"))
  ) {
    return "invalid JSON Schema: required must be an array of strings"
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    return "invalid JSON Schema: enum must be an array"
  }
  for (const keyword of [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
  ] as const) {
    const bound = schema[keyword]
    if (bound === undefined) continue
    if (typeof bound !== "number" || !Number.isFinite(bound)) {
      return `invalid JSON Schema: ${keyword} must be a finite number`
    }
    if (keyword === "multipleOf" && bound <= 0) {
      return "invalid JSON Schema: multipleOf must be greater than zero"
    }
    if (
      ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"].includes(
        keyword,
      ) &&
      (!Number.isInteger(bound) || bound < 0)
    ) {
      return `invalid JSON Schema: ${keyword} must be a non-negative integer`
    }
  }
  if (schema.$ref !== undefined) {
    if (typeof schema.$ref !== "string") return "invalid JSON Schema: $ref must be a string"
    if (resolveLocalJsonSchemaRef(rootSchema, schema.$ref) === undefined) {
      return `unresolved or unsupported local JSON Schema reference "${schema.$ref}"`
    }
  }
  if (schema.$defs !== undefined) {
    if (typeof schema.$defs !== "object" || schema.$defs === null || Array.isArray(schema.$defs)) {
      return "invalid JSON Schema: $defs must be an object"
    }
    for (const child of Object.values(schema.$defs)) {
      const problem = checkChild(child)
      if (problem) return problem
    }
  }
  if (schema.properties !== undefined) {
    if (
      typeof schema.properties !== "object" ||
      schema.properties === null ||
      Array.isArray(schema.properties)
    ) {
      return "invalid JSON Schema: properties must be an object"
    }
    for (const child of Object.values(schema.properties)) {
      const problem = checkChild(child)
      if (problem) return problem
    }
  }
  if (schema.items !== undefined) {
    const problem = checkChild(schema.items)
    if (problem) return problem
  }
  if (schema.additionalProperties !== undefined) {
    const problem = checkChild(schema.additionalProperties)
    if (problem) return problem
  }
  for (const keyword of ["anyOf", "allOf", "oneOf"] as const) {
    const branches = schema[keyword]
    if (branches === undefined) continue
    if (!Array.isArray(branches) || branches.length === 0) {
      return `invalid JSON Schema: ${keyword} must be a non-empty array`
    }
    for (const branch of branches) {
      const problem = validateSchemaDefinition(branch, depth + 1, visited, rootSchema)
      if (problem) return problem
    }
  }
  if (schema.not !== undefined) {
    const problem = validateSchemaDefinition(schema.not, depth + 1, visited, rootSchema)
    if (problem) return problem
  }
  visited.delete(schema)
  return undefined
}

function validateSchemaAtDepth(
  value: unknown,
  schema: JsonSchemaObject | boolean,
  depth: number,
  rootSchema: JsonSchemaObject,
): string | undefined {
  if (schema === true) return undefined
  if (schema === false) return "value is not allowed by boolean schema false"
  if (depth > MAX_JSON_SCHEMA_DEPTH) {
    return `JSON Schema nesting exceeds the supported depth of ${MAX_JSON_SCHEMA_DEPTH}`
  }
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return "invalid JSON Schema: expected an object"
  }

  // Never silently ignore constraints from a remote MCP server. This validator
  // deliberately supports a bounded JSON Schema subset; unsupported keywords
  // fail closed until their semantics are implemented and tested.
  const supportedKeywords = new Set([
    "$schema",
    "$id",
    "$comment",
    "$ref",
    "$defs",
    "title",
    "description",
    "default",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "enum",
    "const",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
    "anyOf",
    "allOf",
    "oneOf",
    "not",
  ])
  for (const key of Object.keys(schema)) {
    if (!supportedKeywords.has(key)) return `unsupported JSON Schema keyword "${key}"`
  }

  const nextDepth = depth + 1
  if (schema.$ref !== undefined) {
    if (typeof schema.$ref !== "string") return "invalid JSON Schema: $ref must be a string"
    const target = resolveLocalJsonSchemaRef(rootSchema, schema.$ref)
    if (target === undefined) {
      return `unresolved or unsupported local JSON Schema reference "${schema.$ref}"`
    }
    const problem = validateSchemaAtDepth(value, target, nextDepth, rootSchema)
    if (problem) return `$ref ${schema.$ref}: ${problem}`
  }
  if (schema.anyOf !== undefined) {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      return "invalid JSON Schema: anyOf must be a non-empty array"
    }
    const branches = schema.anyOf.map((branch) =>
      validateSchemaAtDepth(value, branch, nextDepth, rootSchema),
    )
    if (branches.every((problem) => problem !== undefined)) {
      return "value does not match any allowed schema branch"
    }
  }
  if (schema.allOf !== undefined) {
    if (!Array.isArray(schema.allOf) || schema.allOf.length === 0) {
      return "invalid JSON Schema: allOf must be a non-empty array"
    }
    for (const branch of schema.allOf) {
      const problem = validateSchemaAtDepth(value, branch, nextDepth, rootSchema)
      if (problem) return `value does not satisfy allOf: ${problem}`
    }
  }
  if (schema.oneOf !== undefined) {
    if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) {
      return "invalid JSON Schema: oneOf must be a non-empty array"
    }
    const matches = schema.oneOf.filter(
      (branch) => validateSchemaAtDepth(value, branch, nextDepth, rootSchema) === undefined,
    ).length
    if (matches !== 1) return `value must match exactly one oneOf branch (matched ${matches})`
  }
  if (schema.not !== undefined) {
    if (validateSchemaAtDepth(value, schema.not, nextDepth, rootSchema) === undefined) {
      return "value matches a forbidden schema"
    }
  }

  const typeMatches = (type: string): boolean => {
    switch (type) {
      case "object":
        return typeof value === "object" && value !== null && !Array.isArray(value)
      case "array":
        return Array.isArray(value)
      case "string":
        return typeof value === "string"
      case "number":
        return typeof value === "number" && Number.isFinite(value)
      case "integer":
        return typeof value === "number" && Number.isInteger(value)
      case "boolean":
        return typeof value === "boolean"
      case "null":
        return value === null
      default:
        return false
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.every((type) => typeof type === "string")) {
      return "invalid JSON Schema: type must be a string or string array"
    }
    if (!types.some(typeMatches)) {
      return `expected ${types.join(" or ")}, got ${describeType(value)}`
    }
  }

  if (
    Object.prototype.hasOwnProperty.call(schema, "const") &&
    !schemaValueEquals(value, schema.const)
  ) {
    return "value does not match the required constant"
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => schemaValueEquals(item, value))) {
    return "value is not one of the allowed enum values"
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum)
      return `number must be >= ${schema.minimum}`
    if (schema.maximum !== undefined && value > schema.maximum)
      return `number must be <= ${schema.maximum}`
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum)
      return `number must be > ${schema.exclusiveMinimum}`
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum)
      return `number must be < ${schema.exclusiveMaximum}`
    if (schema.multipleOf !== undefined) {
      if (!Number.isFinite(schema.multipleOf) || schema.multipleOf <= 0) {
        return "invalid JSON Schema: multipleOf must be a positive finite number"
      }
      const quotient = value / schema.multipleOf
      if (Math.abs(quotient - Math.round(quotient)) > 1e-10) {
        return `number must be a multiple of ${schema.multipleOf}`
      }
    }
  }

  if (typeof value === "string") {
    const length = Array.from(value).length
    if (schema.minLength !== undefined && length < schema.minLength) {
      return `string must contain at least ${schema.minLength} characters`
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      return `string must contain at most ${schema.maxLength} characters`
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `array must contain at least ${schema.minItems} items`
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return `array must contain at most ${schema.maxItems} items`
    }
    if (schema.items === false && value.length > 0) {
      return "array items are not allowed by boolean schema false"
    }
    if (schema.items && typeof schema.items === "object") {
      for (let i = 0; i < value.length; i += 1) {
        const problem = validateSchemaAtDepth(value[i], schema.items, nextDepth, rootSchema)
        if (problem) return `[${i}]: ${problem}`
      }
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const propertyCount = Object.keys(record).length
    if (schema.minProperties !== undefined && propertyCount < schema.minProperties) {
      return `object must contain at least ${schema.minProperties} properties`
    }
    if (schema.maxProperties !== undefined && propertyCount > schema.maxProperties) {
      return `object must contain at most ${schema.maxProperties} properties`
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(record, key)) {
          return `missing required property "${key}"`
        }
      }
    }
    const properties = schema.properties ?? {}
    for (const [key, child] of Object.entries(properties)) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue
      const problem = validateSchemaAtDepth(record[key], child, nextDepth, rootSchema)
      if (problem) return `${key}: ${problem}`
    }
    for (const [key, childValue] of Object.entries(record)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) continue
      if (schema.additionalProperties === false) return `unexpected property "${key}"`
      if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const problem = validateSchemaAtDepth(
          childValue,
          schema.additionalProperties,
          nextDepth,
          rootSchema,
        )
        if (problem) return `${key}: ${problem}`
      }
    }
  }
  return undefined
}

/**
 * Resolve only local JSON Pointer references. Remote refs and named anchors are
 * rejected so a tool schema cannot trigger network fetches or ambiguous resolution.
 */
function resolveLocalJsonSchemaRef(
  root: JsonSchemaObject,
  reference: string,
): JsonSchemaObject | boolean | undefined {
  if (reference === "#") return root
  if (!reference.startsWith("#/")) return undefined

  let pointer: string
  try {
    pointer = decodeURIComponent(reference.slice(1))
  } catch {
    return undefined
  }

  let current: unknown = root
  for (const rawSegment of pointer.slice(1).split("/")) {
    // RFC 6901 permits only ~0 (tilde) and ~1 (slash) escapes.
    // Reject malformed tokens instead of resolving a different property name.
    if (/~(?:[^01]|$)/.test(rawSegment)) return undefined
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~")
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) return undefined
      const index = Number(segment)
      if (index >= current.length) return undefined
      current = current[index]
      continue
    }
    if (typeof current !== "object" || current === null) return undefined
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }

  if (typeof current === "boolean") return current
  if (typeof current === "object" && current !== null && !Array.isArray(current)) {
    return current as JsonSchemaObject
  }
  return undefined
}

function parseToolList(result: unknown): McpToolDefinition[] {
  const record = result as { tools?: unknown } | undefined
  if (!Array.isArray(record?.tools)) return []
  const tools: McpToolDefinition[] = []
  for (const item of record.tools) {
    if (typeof item !== "object" || item === null) continue
    const tool = item as { name?: unknown; description?: unknown; inputSchema?: unknown }
    if (typeof tool.name !== "string" || tool.name.length === 0) continue
    tools.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(typeof tool.inputSchema === "object" && tool.inputSchema !== null
        ? { inputSchema: tool.inputSchema as JsonSchemaObject }
        : {}),
    })
  }
  return tools
}

function parseCallResult(result: unknown): McpCallResult {
  const record = result as { content?: unknown; isError?: unknown } | undefined
  const parts: string[] = []
  if (Array.isArray(record?.content)) {
    for (const item of record.content) {
      const block = item as { type?: unknown; text?: unknown }
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text)
    }
  }
  return { text: parts.join("\n"), isError: record?.isError === true }
}

function slug(value: string): string {
  const out = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  return out.length > 0 ? out : "tool"
}

function schemaValueEquals(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => schemaValueEquals(value, right[index]))
    )
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  const rightKeys = Object.keys(rightRecord)
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        schemaValueEquals(leftRecord[key], rightRecord[key]),
    )
  )
}

function describeType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}
