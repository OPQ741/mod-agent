/**
 * MCP startup trust.
 *
 * Workspace configuration is data, not permission to execute a process or make
 * a network request. Trust is stored outside the repository and bound to the
 * canonical workspace path, server name, and effective server configuration.
 */

import { randomUUID } from 'node:crypto'
import { constants as fsConstants, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { sha256 } from '../shared/hash'
import { errnoCode, isRecord } from '../shared/guards'
import { resolveHttpConfig, resolveStdioConfig, type McpServerConfig } from './client'

const TRUST_FILE = 'trust-store.json'
const TRUST_VERSION = 1
const MAX_TRUST_FILE_BYTES = 2 * 1024 * 1024
const MAX_TRUST_ENTRIES = 10_000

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

function emptyTrustFile(): TrustFile {
  return { version: TRUST_VERSION, workspaces: [], entries: [] }
}

/**
 * `workspaces` 列：缺省视为空，每项必须是非空字符串。返回去重后的列表。
 *
 * 解析和收窄放在一处：调用方不需要先 `as unknown[]` 再 `as string[]`，
 * 也不需要再补一遍 `typeof !== 'string'` 的检查。
 */
function parseWorkspaceList(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('Trust store contains an invalid workspaces list')
  const workspaces: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error('Trust store contains an invalid workspace entry')
    }
    workspaces.push(item)
  }
  return [...new Set(workspaces)]
}

function parseTrustFile(raw: string): TrustFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      'Trust store file is invalid JSON: ' +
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
    throw new Error('Trust store has an unsupported or invalid format')
  }
  // 上面已校验 `workspaces` 是数组且每项都是非空字符串；这里再过一遍
  // 是为了把类型收窄下来，而不是用 `as string[]` 直接宣布。
  const workspaces = parseWorkspaceList(parsed.workspaces)
  if (parsed.entries.length + workspaces.length > MAX_TRUST_ENTRIES) {
    throw new Error('Trust store exceeds ' + MAX_TRUST_ENTRIES + ' entries')
  }
  const entries: TrustEntry[] = []
  for (const item of parsed.entries) {
    if (
      !isRecord(item) ||
      typeof item.workspaceRoot !== 'string' ||
      typeof item.serverName !== 'string' ||
      typeof item.fingerprint !== 'string' ||
      item.workspaceRoot.length === 0 ||
      item.serverName.length === 0 ||
      !/^[a-f0-9]{64}$/i.test(item.fingerprint)
    ) {
      throw new Error('Trust store contains an invalid MCP entry')
    }
    entries.push({
      workspaceRoot: item.workspaceRoot,
      serverName: item.serverName,
      fingerprint: item.fingerprint,
    })
  }
  return { version: TRUST_VERSION, workspaces, entries }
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
      throw new Error('Trust store reached its ' + MAX_TRUST_ENTRIES + '-entry limit')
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
    if (workspaces.length === file.workspaces.length && entries.length === file.entries.length) {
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

  async trust(workspaceRoot: string, serverName: string, fingerprint: string): Promise<void> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) {
      throw new Error('Invalid MCP configuration fingerprint')
    }
    const file = await this.read()
    const entries = file.entries.filter(
      (entry) => !(entry.workspaceRoot === canonicalWorkspace && entry.serverName === serverName),
    )
    entries.push({ workspaceRoot: canonicalWorkspace, serverName, fingerprint })
    if (entries.length + file.workspaces.length > MAX_TRUST_ENTRIES) {
      throw new Error('Trust store reached its ' + MAX_TRUST_ENTRIES + '-entry limit')
    }
    await this.write({ ...file, entries })
  }

  async revoke(workspaceRoot: string, serverName: string): Promise<void> {
    const canonicalWorkspace = await fs.realpath(workspaceRoot)
    const file = await this.read()
    const entries = file.entries.filter(
      (entry) => !(entry.workspaceRoot === canonicalWorkspace && entry.serverName === serverName),
    )
    if (entries.length === file.entries.length) return
    await this.write({ ...file, entries })
  }

  private get directory(): string {
    return path.join(this.homeDir, '.mod')
  }

  private get filePath(): string {
    return path.join(this.directory, TRUST_FILE)
  }

  private async canonicalDirectory(): Promise<string> {
    const canonicalParent = await fs.realpath(path.dirname(this.directory))
    const expectedDirectory = path.join(canonicalParent, path.basename(this.directory))
    const canonicalDirectory = await fs.realpath(this.directory)
    if (canonicalDirectory !== expectedDirectory) {
      throw new Error('Trust store directory must be a real directory, not a symlink')
    }
    const stat = await fs.stat(canonicalDirectory)
    if (!stat.isDirectory()) {
      throw new Error('Trust store directory must be a real directory')
    }
    return canonicalDirectory
  }

  /**
   * Verify that a path still resolves to the same file that was opened.
   * Reading/writing continues through the file handle; path checks only prove
   * that the handle belongs to the canonical trust directory.
   */
  private async verifyOpenedFile(
    filePath: string,
    openedStat: Awaited<ReturnType<Awaited<ReturnType<typeof fs.open>>['stat']>>,
    expectedDirectory: string,
  ): Promise<void> {
    const currentDirectory = await this.canonicalDirectory()
    if (currentDirectory !== expectedDirectory) {
      throw new Error('Trust store directory changed while it was being accessed')
    }
    const canonicalFile = await fs.realpath(filePath)
    if (path.dirname(canonicalFile) !== expectedDirectory) {
      throw new Error('Trust store file must remain inside the trust directory')
    }
    const currentStat = await fs.stat(canonicalFile)
    if (openedStat.dev !== currentStat.dev || openedStat.ino !== currentStat.ino) {
      throw new Error('Trust store file changed while it was being opened')
    }
  }

  private async ensureDirectory(): Promise<string> {
    await fs.mkdir(this.homeDir, { recursive: true })
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })
    const canonicalDirectory = await this.canonicalDirectory()

    if (process.platform !== 'win32') {
      const noFollow = fsConstants.O_NOFOLLOW
      const directoryFlag = fsConstants.O_DIRECTORY ?? 0
      const handle = await fs.open(
        canonicalDirectory,
        fsConstants.O_RDONLY | directoryFlag | noFollow,
      )
      try {
        const openedStat = await handle.stat()
        const currentStat = await fs.stat(canonicalDirectory)
        if (
          !openedStat.isDirectory() ||
          openedStat.dev !== currentStat.dev ||
          openedStat.ino !== currentStat.ino
        ) {
          throw new Error('Trust store directory changed while it was being opened')
        }
        await handle.chmod(0o700)
      } finally {
        await handle.close()
      }
    }
    return canonicalDirectory
  }

  private async read(): Promise<TrustFile> {
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined
    try {
      const canonicalDirectory = await this.canonicalDirectory()
      const noFollow = process.platform === 'win32' ? 0 : fsConstants.O_NOFOLLOW
      handle = await fs.open(this.filePath, fsConstants.O_RDONLY | noFollow)
      const openedStat = await handle.stat()
      if (!openedStat.isFile()) {
        throw new Error('MCP trust file must be a regular file, not a symlink')
      }
      if (openedStat.size > MAX_TRUST_FILE_BYTES) {
        throw new Error('MCP trust file exceeds ' + MAX_TRUST_FILE_BYTES + ' bytes')
      }

      await this.verifyOpenedFile(this.filePath, openedStat, canonicalDirectory)
      const raw = await handle.readFile({ encoding: 'utf8' })
      if (Buffer.byteLength(raw, 'utf8') > MAX_TRUST_FILE_BYTES) {
        throw new Error('MCP trust file exceeds ' + MAX_TRUST_FILE_BYTES + ' bytes')
      }
      return parseTrustFile(raw)
    } catch (error) {
      if (isNotFound(error)) return emptyTrustFile()
      if (isSymlinkLoop(error)) {
        throw new Error('MCP trust file must be a regular file, not a symlink', {
          cause: error,
        })
      }
      throw error
    } finally {
      await handle?.close()
    }
  }

  private async write(file: TrustFile): Promise<void> {
    const canonicalDirectory = await this.ensureDirectory()
    const tempPath = path.join(canonicalDirectory, '.' + TRUST_FILE + '.' + randomUUID() + '.tmp')
    const targetPath = path.join(canonicalDirectory, TRUST_FILE)
    const handle = await fs.open(tempPath, 'wx', 0o600)
    let openedStat: Awaited<ReturnType<typeof handle.stat>> | undefined
    let committed = false
    try {
      openedStat = await handle.stat()
      if (!openedStat.isFile()) {
        throw new Error('Trust store temporary file is not a regular file')
      }
      await this.verifyOpenedFile(tempPath, openedStat, canonicalDirectory)
      await handle.writeFile(JSON.stringify(file, null, 2) + '\n', 'utf8')
      await handle.sync()
      await this.verifyOpenedFile(tempPath, openedStat, canonicalDirectory)

      await fs.rename(tempPath, targetPath)
      await this.verifyOpenedFile(targetPath, openedStat, canonicalDirectory)
      committed = true
    } finally {
      await handle.close()
      if (!committed && openedStat) {
        try {
          await this.verifyOpenedFile(tempPath, openedStat, canonicalDirectory)
          await fs.rm(tempPath, { force: true })
        } catch {
          // Do not follow a path that changed after the file handle was opened.
        }
      }
    }
  }
}

function isNotFound(error: unknown): boolean {
  return errnoCode(error) === 'ENOENT'
}

function isSymlinkLoop(error: unknown): boolean {
  return errnoCode(error) === 'ELOOP'
}
