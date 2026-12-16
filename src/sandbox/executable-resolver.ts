/**
 * 可执行文件解析：处理 Windows 上 `npm` / `npx` / `yarn` 这类 `.cmd` shim 无法直接 spawn 的问题。
 *
 * `spawn("npm", [], { shell: false })` 在 Windows 上会 `ENOENT`：
 * `npm` 实际是 `npm.cmd`，而 `shell: false` 不做 PATHEXT 解析。
 *
 * 也不能拼出 `npm.cmd` 绝对路径后直接 spawn。Node ≥ 18.20 / 20.12 对 `.cmd`/`.bat`
 * 有安全修复（CVE-2024-27980），不经 shell 执行批处理会抛 `EINVAL`，所以要显式经
 * `cmd.exe` 包装。但不使用 `shell: true`：它把整段命令字符串交给 shell，
 * 参数边界消失，注入面从参数扩大到任意命令。
 *
 * 参数只拒绝，不转义。`cmd.exe` 的引号规则（`/s` 剥引号、`%VAR%` 预展开、
 * `!` 延迟展开、`^` 转义）没有可靠的转义方案，这类 CVE 多出自转义不完整。
 * 参数含 `& | < > ^ " ! % ( )` 或换行时一律 `COMMAND_DENIED`，
 * 并提示改用非 shim 入口或 Docker 后端。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { AppError } from '../shared/errors'

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/**
 * Windows 的环境变量名不区分大小写，但 `filterEnv` 之后拿到的是普通对象，
 * `env.PATH` 不会像 `process.env` 那样自动匹配 `Path`。
 * 这里按名字不区分大小写读取，避免白名单过滤后的 `Path` 取不到值。
 */
function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]
  if (direct !== undefined) return direct
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : env[key]
}

/**
 * `cmd.exe` 里有特殊含义且无法可靠转义的字符。
 * `(` `)` 也在内：`cmd /c` 把它当命令块起始，普通命令参数里出现说明不该走这条路。
 */
const CMD_HOSTILE = /[&|<>^"!%()\r\n]/

/** 需要经 `cmd.exe` 包装的扩展名。 */
const BATCH_EXTENSIONS = new Set(['.bat', '.cmd'])

export interface ExecutableResolution {
  /** 真正交给 `spawn` 的可执行文件。 */
  command: string
  /** 真正交给 `spawn` 的参数（`.cmd` 时是 `cmd.exe` 的开关 + 完整命令行）。 */
  args: readonly string[]
  /** 是否经 `cmd.exe` 包装；`spawn` 时需配 `windowsVerbatimArguments: true`。 */
  viaCmdHost: boolean
  /** 命中的 shim 绝对路径（诊断与日志用）。 */
  shimPath?: string
}

export interface ResolveOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** 解析相对可执行文件名的基准目录（默认当前进程 cwd）。 */
  cwd?: string
}

/**
 * 解析可执行文件。非 Windows 平台原样返回，保留 PATH 语义。
 * 找不到时不抛错，让 `spawn` 报 ENOENT，信息更贴近用户环境。
 */
export async function resolveExecutable(
  executable: string,
  args: readonly string[],
  options: ResolveOptions = {},
): Promise<ExecutableResolution> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { command: executable, args, viaCmdHost: false }
  }

  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const shim = await findWindowsExecutable(executable, { env, cwd })
  if (!shim) return { command: executable, args, viaCmdHost: false }

  const ext = path.extname(shim).toLowerCase()
  if (!BATCH_EXTENSIONS.has(ext)) {
    return { command: shim, args, viaCmdHost: false, shimPath: shim }
  }

  return buildCmdHostInvocation(shim, args, env)
}

async function findWindowsExecutable(
  executable: string,
  context: { env: NodeJS.ProcessEnv; cwd: string },
): Promise<string | undefined> {
  const { env, cwd } = context
  const pathext = (readEnv(env, 'PATHEXT') ?? DEFAULT_PATHEXT)
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)

  const bases: string[] = []
  if (/[\\/]/.test(executable)) {
    bases.push(path.resolve(cwd, executable))
  } else {
    for (const dir of (readEnv(env, 'PATH') ?? '').split(';')) {
      if (dir.trim().length > 0) bases.push(path.join(dir.trim(), executable))
    }
    // Windows 的查找顺序里当前目录优先于 PATH，这里补上以与 shell 行为一致
    bases.push(path.join(cwd, executable))
  }

  for (const base of bases) {
    if (path.extname(base).length > 0) {
      // 显式带扩展名：直接验证文件存在，避免 `npm.cmd` 变成 `npm.cmd.exe`
      const explicit = await findFile(base)
      if (explicit) return explicit
      continue
    }

    // 无扩展名：只有 PATHEXT 里的后缀才能在 Windows 上 spawn。
    // 不能先 `isFile(base)` 就返回：PATH 里可能有无后缀的 POSIX shim
    // （Git Bash / nvm 的 `npm`），`shell: false` 起它会失败，
    // 同目录的 `npm.cmd` 才是可用入口。
    for (const ext of pathext) {
      const candidate = `${base}${ext}`
      const found = await findFile(candidate)
      if (found) return found
    }
  }
  return undefined
}

/**
 * 按 Windows 语义查找文件：先精确匹配，再忽略大小写匹配。
 *
 * Windows 文件系统不区分大小写，`npm.CMD` 与 `npm.cmd` 是同一个文件。
 * 但解析器也会在 Linux 上运行（CI 的 Ubuntu 作业、跨平台测试 fixture），
 * 那里 `PATHEXT=".CMD"` 配 `npm.cmd` 会找不到，真实 Windows 上不会出现这种组合。
 * 补一次不区分大小写的查找，让结果与平台语义一致。
 *
 * 只在精确匹配失败后才 readdir，Windows 上多数查找一次 stat 就命中。
 */
async function findFile(candidate: string): Promise<string | undefined> {
  if (await isFile(candidate)) return candidate
  return findCaseInsensitive(candidate)
}

async function findCaseInsensitive(candidate: string): Promise<string | undefined> {
  const dir = path.dirname(candidate)
  const base = path.basename(candidate)
  if (base.length === 0 || base === '.' || base === '..') return undefined
  try {
    const entries = await fs.readdir(dir)
    const hit = entries.find((entry) => entry.toLowerCase() === base.toLowerCase())
    if (!hit) return undefined
    const full = path.join(dir, hit)
    return (await isFile(full)) ? full : undefined
  } catch {
    // 目录不存在或不可读：按没找到处理，交给 spawn 报 ENOENT
    return undefined
  }
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate)
    return stat.isFile()
  } catch {
    return false
  }
}

/**
 * 构造 `cmd.exe /d /s /c ""shim" "arg1" "arg2""`。
 *
 * `/d` 跳过 AutoRun，`/s` 要求剥离最外层引号后按原样解释；
 * 最外层双引号让含空格的 shim 路径整体作为一个 token。
 */
function buildCmdHostInvocation(
  shim: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ExecutableResolution {
  for (const arg of args) {
    if (CMD_HOSTILE.test(arg)) {
      throw new AppError(
        'COMMAND_DENIED',
        `Refusing to pass argument containing cmd.exe metacharacters to the batch shim "${path.basename(shim)}": ${arg}. ` +
          'Batch files cannot receive such arguments without a shell, and escaping them reliably is not possible. ' +
          'Use a non-batch entry point, or run this command in the Docker sandbox backend.',
        { details: { shim, argument: arg } },
      )
    }
  }

  const inner = [`"${shim}"`, ...args.map((arg) => `"${arg}"`)].join(' ')
  const commandLine = `"${inner}"`
  return {
    command: readEnv(env, 'ComSpec') ?? 'cmd.exe',
    args: ['/d', '/s', '/c', commandLine],
    viaCmdHost: true,
    shimPath: shim,
  }
}
