/**
 * 内置 MCP 预设。
 *
 * 预设只解决"接什么、怎么启动"，不改变 MCP 的信任边界：
 * 外部工具仍然注册成 `mcp__<server>__<tool>`，默认 `external_side_effect`，
 * 调用前仍要显式放行。显式写在 `mcpServers` 的同名 server 永远优先，
 * 这样用户想换 endpoint、加 header 或本地起服务时不必关掉预设。
 */

import type { McpHttpConfig, McpServerConfig, McpStdioConfig } from "./client.js"

export type McpPresetName = "browser" | "github"

export interface ResolvedMcpServers {
  servers: Record<string, McpServerConfig>
  /** 预设被跳过或降级的原因；进日志/doctor，不静默吞掉。 */
  warnings: string[]
}

const PRESET_NAMES: ReadonlySet<string> = new Set(["browser", "github"])

/**
 * 浏览器预设走 Playwright MCP 的 stdio 入口。
 * `-y` 让 npx 不再交互确认；Windows 上由 executable-resolver 解析到 `npx.cmd`。
 */
const BROWSER_PRESET: McpStdioConfig = {
  transport: "stdio",
  command: "npx",
  args: ["-y", "@playwright/mcp@latest", "--headless"],
  timeoutMs: 20_000,
}

/**
 * GitHub 预设走官方远程 MCP。token 不写进配置文件，只写模板变量，
 * 连接时由 MCP 客户端从环境变量展开；缺 token 时跳过并给出 warning。
 */
const GITHUB_PRESET: McpHttpConfig = {
  transport: "http",
  url: "https://api.githubcopilot.com/mcp/",
  headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
  timeoutMs: 20_000,
}

export function resolveMcpServers(
  explicit: Readonly<Record<string, McpServerConfig>>,
  presets: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMcpServers {
  const selected = new Set(presets.filter((name) => PRESET_NAMES.has(name)))
  const servers: Record<string, McpServerConfig> = {}
  const warnings: string[] = []

  if (selected.has("browser")) {
    servers.browser = { ...BROWSER_PRESET, args: [...(BROWSER_PRESET.args ?? [])] }
  }
  if (selected.has("github")) {
    if (env.GITHUB_TOKEN === undefined || env.GITHUB_TOKEN.length === 0) {
      warnings.push("mcp preset github skipped: GITHUB_TOKEN is not set")
    } else {
      servers.github = {
        ...GITHUB_PRESET,
        headers: { ...(GITHUB_PRESET.headers ?? {}) },
      }
    }
  }

  return { servers: { ...servers, ...explicit }, warnings }
}
