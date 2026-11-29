/**
 * Persistent workspace trust decisions.
 *
 * Trust lives under the user's home directory, never inside the repository.
 * A repository cannot grant trust to itself by committing a marker file.
 */

import { randomUUID } from "node:crypto"
import { constants as fsConstants, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

interface TrustDocument {
  version: 1
  trustedWorkspaces: string[]
}

const TRUST_FILE = "trusted-workspaces.json"

export class WorkspaceTrustStore {
  private readonly directory: string
  private readonly file: string

  constructor(homeDir = os.homedir()) {
    this.directory = path.join(homeDir, ".mod")
    this.file = path.join(this.directory, TRUST_FILE)
  }

  async list(): Promise<string[]> {
    return this.readDocument()
  }

  async isTrusted(workspaceRoot: string): Promise<boolean> {
    const canonical = await canonicalWorkspace(workspaceRoot)
    const entries = await this.readDocument()
    return entries.includes(canonical)
  }

  /** Add a canonical workspace path. Returns false when it was already trusted. */
  async trust(workspaceRoot: string): Promise<boolean> {
    const canonical = await canonicalWorkspace(workspaceRoot)
    const entries = await this.readDocument()
    if (entries.includes(canonical)) return false
    entries.push(canonical)
    entries.sort((a, b) => a.localeCompare(b))
    await this.writeDocument(entries)
    return true
  }

  /** Remove a canonical workspace path. Returns false when no record existed. */
  async untrust(workspaceRoot: string): Promise<boolean> {
    const canonical = await canonicalWorkspace(workspaceRoot)
    const entries = await this.readDocument()
    const next = entries.filter((entry) => entry !== canonical)
    if (next.length === entries.length) return false
    await this.writeDocument(next)
    return true
  }

  private async readDocument(): Promise<string[]> {
    try {
      const directoryStat = await fs.lstat(this.directory)
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
        throw new Error("Workspace trust directory must be a real directory")
      }
    } catch (error) {
      if (isNotFound(error)) return []
      throw error
    }

    let handle: Awaited<ReturnType<typeof fs.open>> | undefined
    try {
      const flags =
        fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW)
      handle = await fs.open(this.file, flags)
      const openedStat = await handle.stat()
      if (!openedStat.isFile()) {
        throw new Error("Workspace trust file must be a regular file")
      }

      const canonicalDirectory = await fs.realpath(this.directory)
      const expectedDirectory = path.join(
        await fs.realpath(path.dirname(this.directory)),
        path.basename(this.directory),
      )
      if (canonicalDirectory !== expectedDirectory) {
        throw new Error("Workspace trust directory must be a real directory")
      }

      const canonicalFile = await fs.realpath(this.file)
      if (path.dirname(canonicalFile) !== canonicalDirectory) {
        throw new Error("Workspace trust file must remain inside the trust directory")
      }
      const currentStat = await fs.stat(canonicalFile)
      if (openedStat.dev !== currentStat.dev || openedStat.ino !== currentStat.ino) {
        throw new Error("Workspace trust file changed while it was being opened")
      }

      const raw = await handle.readFile("utf8")
      const parsed: unknown = JSON.parse(raw)
      if (!isTrustDocument(parsed)) {
        throw new Error("Workspace trust file has an unsupported or invalid format")
      }
      return [...new Set(parsed.trustedWorkspaces)]
    } catch (error) {
      if (isNotFound(error)) return []
      if (isSymlinkLoop(error)) {
        throw new Error(
          "Workspace trust file must be a regular file; symbolic links are not allowed",
          {
            cause: error,
          },
        )
      }
      throw error
    } finally {
      await handle?.close()
    }
  }

  private async writeDocument(trustedWorkspaces: string[]): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })
    const directoryStat = await fs.lstat(this.directory)
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new Error("Workspace trust directory must be a real directory")
    }

    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    const document: TrustDocument = { version: 1, trustedWorkspaces }
    const handle = await fs.open(temporary, "wx", 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }

    try {
      await fs.rename(temporary, this.file)
      await fs.chmod(this.file, 0o600)
    } finally {
      await fs.rm(temporary, { force: true })
    }
  }
}

async function canonicalWorkspace(workspaceRoot: string): Promise<string> {
  const canonical = await fs.realpath(path.resolve(workspaceRoot))
  const stat = await fs.stat(canonical)
  if (!stat.isDirectory()) throw new Error(`Workspace root is not a directory: ${canonical}`)
  return canonical
}

function isTrustDocument(value: unknown): value is TrustDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record.version === 1 &&
    Array.isArray(record.trustedWorkspaces) &&
    record.trustedWorkspaces.every((entry) => typeof entry === "string" && path.isAbsolute(entry))
  )
}

function isSymlinkLoop(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ELOOP"
  )
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  )
}
