/**
 * MCP startup trust request helpers.
 *
 * Workspace configuration is data, not permission to execute a process or make
 * a network request. Trust is stored in `~/.mod/settings.json` (see config/trust-store.ts).
 */

import { sha256 } from '../shared/hash'
import { isRecord } from '../shared/guards'
import { resolveHttpConfig, resolveStdioConfig, type McpServerConfig } from './client'

export interface McpServerStartupRequest {
  serverName: string
  transport: 'stdio' | 'http'
  /** Hash of the effective config. Secrets are included in the hash, never stored or displayed. */
  fingerprint: string
  command?: string
  args?: string[]
  url?: string
  environmentKeys?: string[]
  headerNames?: string[]
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (typeof value !== 'object' || value === null) return value
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])]),
  )
}

export function fingerprintMcpServer(serverName: string, config: McpServerConfig): string {
  const effective = 'command' in config ? resolveStdioConfig(config) : resolveHttpConfig(config)
  return sha256(JSON.stringify(stableValue({ serverName, config: effective })))
}

function redactArgs(args: readonly string[]): string[] {
  const sensitiveFlag =
    /^(?:-u|(?:--?)?(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|authorization|credential|auth|user))$/i
  const scriptFlag = /^(?:-e|-c|--eval|--command|--execute|\/c)$/i
  const assignment =
    /((?:token|secret|password|passwd|api[-_]?key|access[-_]?key|authorization|credential|auth)[\w.-]*\s*[=:]\s*)\S+/gi
  let redactNext = false
  let redactScriptNext = false
  return args.map((arg) => {
    if (redactNext || redactScriptNext || arg.length > 512) {
      redactNext = false
      redactScriptNext = false
      return '[REDACTED]'
    }
    if (sensitiveFlag.test(arg)) {
      redactNext = true
      return arg
    }
    if (scriptFlag.test(arg)) {
      redactScriptNext = true
      return arg
    }
    if (/^https?:\/\//i.test(arg) && /[?&](?:token|secret|key|password)=/i.test(arg)) {
      try {
        const url = new URL(arg)
        url.search = ''
        url.hash = ''
        return url.toString()
      } catch {
        return '[REDACTED URL]'
      }
    }
    return arg.replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]').replace(assignment, '$1[REDACTED]')
  })
}

function safeHttpUrl(raw: string): string {
  try {
    const url = new URL(raw)
    // Credentials, query strings, and token-like path segments are not shown.
    const safePath = url.pathname
      .split('/')
      .map((segment) =>
        /(?:token|secret|password|credential|authorization|api[-_]?key)/i.test(segment) ||
        segment.length > 24
          ? '[REDACTED]'
          : segment,
      )
      .join('/')
    return url.origin + safePath
  } catch {
    return '(invalid URL)'
  }
}

export function createMcpServerStartupRequest(
  serverName: string,
  config: McpServerConfig,
): McpServerStartupRequest {
  const fingerprint = fingerprintMcpServer(serverName, config)
  if ('command' in config) {
    const effective = resolveStdioConfig(config)
    return {
      serverName,
      transport: 'stdio',
      fingerprint,
      command: redactArgs([effective.command])[0] ?? '[REDACTED]',
      args: redactArgs(effective.args ?? []),
      environmentKeys: Object.keys(effective.env ?? {}).sort(),
    }
  }

  const effective = resolveHttpConfig(config)
  return {
    serverName,
    transport: 'http',
    fingerprint,
    url: safeHttpUrl(effective.url),
    headerNames: Object.keys(effective.headers ?? {}).sort(),
  }
}
