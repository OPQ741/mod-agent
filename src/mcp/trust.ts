/**
 * MCP startup trust.
 *
 * Workspace configuration is data, not permission to execute a process or make
 * a network request. Trust is stored outside the repository and bound to the
 * canonical workspace path, server name, and effective server configuration.
 */

import { randomUUID } from "node:crypto"
import { constants as fsConstants, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { sha256 } from "../shared/hash.js"
import {
  resolveHttpConfig,
  resolveStdioConfig,
  type McpServerConfig,
} from "./client.js"

const TRUST_FILE = "trust-store.json"
const TRUST_VERSION = 1
const MAX_TRUST_FILE_BYTES = 2 * 1024 * 1024
const MAX_TRUST_ENTRIES = 10_000

export interface McpServerStartupRequest {
  serverName: string
  transport: "stdio" | "http"
  /** Hash of the effective config. Secrets are included in the hash, never stored or displayed. */
  fingerprint: string
  command?: string
  args?: string[]
  url?: string
  environmentKeys?: string[]
  headerNames?: string[]
}

interface TrustEntry {
  workspaceRoot: string
  serverName: string
  fingerprint: string
}

interface TrustFile {
  version: 1
  workspaces: string[]
  entries: TrustEntry[]
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (typeof value !== "object" || value === null) return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableValue(record[key])]),
  )
}

export function fingerprintMcpServer(serverName: string, config: McpServerConfig): string {
  const effective = "command" in config ? resolveStdioConfig(config) : resolveHttpConfig(config)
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
      return "[REDACTED]"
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
        url.search = ""
        url.hash = ""
        return url.toString()
      } catch {
        return "[REDACTED URL]"
      }
    }
    return arg
      .replace(/(Bearer\s+)\S+/gi, "$1[REDACTED]")
      .replace(assignment, "$1[REDACTED]")
  })
}

function safeHttpUrl(raw: string): string {
  try {
    const url = new URL(raw)
    // Credentials, query strings, and token-like path segments are not shown.
    const safePath = url.pathname
      .split("/")
      .map((segment) =>
        /(?:token|secret|password|credential|authorization|api[-_]?key)/i.test(segment) ||
        segment.length > 24
          ? "[REDACTED]"
          : segment,
      )
      .join("/")
    return url.origin + safePath
  } catch {
    return "(invalid URL)"
  }
}

export function createMcpServerStartupRequest(
  serverName: string,
  config: McpServerConfig,
): McpServerStartupRequest {
  const fingerprint = fingerprintMcpServer(serverName, config)
  if ("command" in config) {
    const effective = resolveStdioConfig(config)
    return {
      serverName,
      transport: "stdio",
      fingerprint,
      command: redactArgs([effective.command])[0] ?? "[REDACTED]",
      args: redactArgs(effective.args ?? []),
      environmentKeys: Object.keys(effective.env ?? {}).sort(),
    }
  }

  const effective = resolveHttpConfig(config)
  return {
    serverName,
    transport: "http",
    fingerprint,
    url: safeHttpUrl(effective.url),
    headerNames: Object.keys(effective.headers ?? {}).sort(),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function emptyTrustFile(): TrustFile {
  return { version: TRUST_VERSION, workspaces: [], entries: [] }
}

function parseTrustFile(raw: string): TrustFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      "Trust store file is invalid JSON: " +
        (error instanceof Error ? error.message : String(error)),
      { cause: error },
    )
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== TRUST_VERSION ||
    !Array.isArray(parsed.entries) ||
    (parsed.workspaces !== undefined && !Array.isArray(parsed.workspaces))
  ) {
    throw new Error("Trust store has an unsupported or invalid format")
  }
  const workspaces = (parsed.workspaces ?? []) as unknown[]
  if (workspaces.some((workspace) => typeof workspace !== "string" || workspace.length === 0)) {
    throw new Error("Trust store contains an invalid workspace entry")
  }
  if (parsed.entries.length + workspaces.length > MAX_TRUST_ENTRIES) {
    throw new Error("Trust store exceeds " + MAX_TRUST_ENTRIES + " entries")
  }
  const entries: TrustEntry[] = []
  for (const item of parsed.entries) {
    if (
      !isRecord(item) ||
      typeof item.workspaceRoot !== "string" ||
      typeof item.serverName !== "string" ||
      typeof item.fingerprint !== "string" ||
      item.workspaceRoot.length === 0 ||
      item.serverName.length === 0 ||
      !/^[a-f0-9]{64}$/i.test(item.fingerprint)
    ) {
      throw new Error("Trust store contains an invalid MCP entry")
    }
    entries.push({
      workspaceRoot: item.workspaceRoot,
      serverName: item.serverName,
      fingerprint: item.fingerprint,
    })
  }
  return { version: TRUST_VERSION, workspaces: [...new Set(workspaces as string[])], entries }
}

export class TrustStore {
  private readonly homeDir: string

  constructor(homeDir = os.homedir()) {
    this.homeDir = path.resolve(homeDir)
  }

  async isWorkspaceTrusted(workspaceRoot: string): Promise<boolean> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    const file = await this.read()
    return file.workspaces.includes(canonicalWorkspace)
  }

  async trustWorkspace(workspaceRoot: string): Promise<void> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    const file = await this.read()
    if (file.workspaces.includes(canonicalWorkspace)) return
    if (file.entries.length + file.workspaces.length >= MAX_TRUST_ENTRIES) {
      throw new Error("Trust store reached its " + MAX_TRUST_ENTRIES + "-entry limit")
    }
    await this.write({
      ...file,
      workspaces: [...file.workspaces, canonicalWorkspace],
    })
  }

  async revokeWorkspace(workspaceRoot: string): Promise<void> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    const file = await this.read()
    const workspaces = file.workspaces.filter((entry) => entry !== canonicalWorkspace)
    const entries = file.entries.filter((entry) => entry.workspaceRoot !== canonicalWorkspace)
    if (
      workspaces.length === file.workspaces.length &&
      entries.length === file.entries.length
    ) {
      return
    }
    // Revoking a workspace also revokes MCP trust granted from that workspace.
    await this.write({ ...file, workspaces, entries })
  }

  async isTrusted(
    workspaceRoot: string,
    serverName: string,
    fingerprint: string,
  ): Promise<boolean> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    const file = await this.read()
    return file.entries.some(
      (entry) =>
        entry.workspaceRoot === canonicalWorkspace &&
        entry.serverName === serverName &&
        entry.fingerprint === fingerprint,
    )
  }

  async trust(
    workspaceRoot: string,
    serverName: string,
    fingerprint: string,
  ): Promise<void> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) {
      throw new Error("Invalid MCP configuration fingerprint")
    }
    const file = await this.read()
    const entries = file.entries.filter(
      (entry) => !(entry.workspaceRoot === canonicalWorkspace && entry.serverName === serverName),
    )
    entries.push({ workspaceRoot: canonicalWorkspace, serverName, fingerprint })
    if (entries.length + file.workspaces.length > MAX_TRUST_ENTRIES) {
      throw new Error("Trust store reached its " + MAX_TRUST_ENTRIES + "-entry limit")
    }
    await this.write({ ...file, entries })
  }

  async revoke(workspaceRoot: string, serverName: string): Promise<void> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    const file = await this.read()
    const entries = file.entries.filter(
      (entry) =>
        !(entry.workspaceRoot === canonicalWorkspace && entry.serverName === serverName),
    )
    if (entries.length === file.entries.length) return
    await this.write({ ...file, entries })
  }

  private get directory(): string {
    return path.join(this.homeDir, ".mod")
  }

  private get filePath(): string {
    return path.join(this.directory, TRUST_FILE)
  }

  private async ensureDirectory(): Promise<void> {
    await fs.mkdir(this.homeDir, { recursive: true })
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(this.directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Trust store directory must be a real directory, not a symlink")
    }
    if (process.platform !== "win32") await fs.chmod(this.directory, 0o700)
  }

  private async read(): Promise<TrustFile> {
    try {
      const stat = await fs.lstat(this.directory)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("Trust store directory must be a real directory, not a symlink")
      }
    } catch (error) {
      if (isNotFound(error)) return emptyTrustFile()
      throw error
    }

    let stat
    try {
      stat = await fs.lstat(this.filePath)
    } catch (error) {
      if (isNotFound(error)) return emptyTrustFile()
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("MCP trust file must be a regular file, not a symlink")
    }
    if (stat.size > MAX_TRUST_FILE_BYTES) {
      throw new Error("MCP trust file exceeds " + MAX_TRUST_FILE_BYTES + " bytes")
    }

    const noFollow = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW
    const handle = await fs.open(this.filePath, fsConstants.O_RDONLY | noFollow)
    try {
      const raw = await handle.readFile({ encoding: "utf8" })
      return parseTrustFile(raw)
    } finally {
      await handle.close()
    }
  }

  private async write(file: TrustFile): Promise<void> {
    await this.ensureDirectory()
    const tempPath = path.join(this.directory, "." + TRUST_FILE + "." + randomUUID() + ".tmp")
    const handle = await fs.open(tempPath, "wx", 0o600)
    try {
      await handle.writeFile(JSON.stringify(file, null, 2) + "\n", "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await fs.rename(tempPath, this.filePath)
      if (process.platform !== "win32") await fs.chmod(this.filePath, 0o600)
    } catch (error) {
      await fs.rm(tempPath, { force: true })
      throw error
    }
  }
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT"
}
