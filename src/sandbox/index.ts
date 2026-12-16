/**
 * 沙箱选择与 fail-closed（security.md §3.1）。
 *
 * 沙箱起不来就拒绝执行，不降级裸跑。
 * Devin 官方原文："If `--sandbox` is passed but sandbox resolution fails…
 * the CLI will refuse to start rather than running unsandboxed."
 * 静默回退会让用户以为自己一直在隔离环境里。
 */

import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import {
  normalizeCommandRequest,
  type CommandOutputChunk,
  type CommandRequestInput,
  type CommandResult,
  type NetworkProfile,
} from '../shared/contracts'
import { AppError } from '../shared/errors'
import { isSensitiveEnvName } from '../shared/sanitize'
import type { Settings } from '../config/settings'
import { runProcess, OutputBudget, type RunProcessResult } from './process-runner'
import { TieredSandboxBackend } from './tiered'
import { selectSandboxImage } from './image'
import type {
  SandboxBackend,
  SandboxContainerUser,
  SandboxIsolationFacts,
  SandboxProbeResult,
  SandboxResourceLimits,
} from './types'

export type { SandboxBackend, SandboxIsolationFacts, SandboxProbeResult }

/** 容器资源上限的保守基线：`buildDockerRunArgs` 与 doctor 的事实描述共用一个来源。 */
const DEFAULT_DOCKER_LIMITS: SandboxResourceLimits = { cpus: 1, memory: '2g', pids: 256 }

/** 工作区挂载的唯一拼法：argv 与 doctor 展示必须读到同一个字符串。 */
function workspaceMount(mountSource: string): string {
  return `${mountSource}:/workspace:rw`
}

/**
 * 挂载源要按守护进程能看到的路径给，Windows 客户端路径不一定可用：
 * - Docker Desktop：守护进程自带路径映射，`C:\x` 原样可用；
 * - Docker CE 跑在 WSL2：守护进程是 Linux，只能看见 `/mnt/c/x`，
 *   传 `C:\x:/workspace:rw` 会报 invalid volume specification。
 */
export function resolveDaemonMountSource(
  workspaceRoot: string,
  daemonOs: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return workspaceRoot
  if (/docker desktop/iu.test(daemonOs)) return workspaceRoot
  const match = /^([A-Za-z]):\\(.+)$/u.exec(workspaceRoot)
  if (!match) {
    throw new AppError(
      'SANDBOX_UNAVAILABLE',
      `Cannot map Windows workspace path into the Docker daemon: ${workspaceRoot}. ` +
        'A daemon running in WSL only sees /mnt/<drive>/… paths.',
    )
  }
  const [, drive = '', rest = ''] = match
  return `/mnt/${drive.toLowerCase()}/${rest.split('\\').join('/')}`
}

/**
 * Apply the user-level trust policy before constructing a runtime. An explicit
 * workspace trust decision is the only bypass; otherwise required isolation
 * becomes mandatory and Docker unavailability must fail closed.
 */
export function applyWorkspaceSandboxPolicy(
  settings: Settings,
  workspaceTrusted: boolean,
): Settings {
  if (workspaceTrusted || !settings.sandbox.requireIsolationForUntrustedWorkspace) {
    return settings
  }
  return {
    ...settings,
    sandbox: {
      ...settings.sandbox,
      enabled: true,
      requireIsolation: true,
      failIfUnavailable: true,
    },
  }
}

/**
 * 受限子进程后端（默认档）。
 *
 * 只提供生命周期与资源约束，没有内核级隔离：
 * - 命令以 `executable + args[]` 启动，不经 shell；
 * - 超时 / 取消杀整棵进程树；
 * - 输出有字节上限与会话内总量上限。
 *
 * 文件系统可见性和网络出口它管不到，文档与 CLI 要如实声明。
 */
export class RestrictedSubprocessBackend implements SandboxBackend {
  readonly id = 'restricted-subprocess'

  /** 没有网络隔离，也没有文件系统隔离；只有超时/取消、输出上限和 cwd 限制。 */
  readonly capabilities = { networkIsolation: false, filesystemIsolation: false } as const

  /** 默认 `inherit`。此后端无法真正断网，默认 `none` 会让人误以为已经断网。 */
  readonly defaultNetworkProfile = 'inherit' as const

  constructor(
    private readonly options: {
      workspaceRoot: string
      maxOutputChars: number
      maxTotalOutputBytes: number
      assertCwd: (cwd: string) => string
      envAllowlist?: readonly string[]
    },
  ) {}

  private readonly budget = new LazyBudget(() => this.options.maxTotalOutputBytes)

  async isAvailable(): Promise<boolean> {
    return true
  }

  /** 宿主后端的事实：没有网络/文件系统隔离，也没有容器限额。 */
  async describeIsolation(): Promise<SandboxIsolationFacts> {
    return {
      backend: this.id,
      mount: this.options.workspaceRoot,
      network: this.defaultNetworkProfile,
      containerUser: { kind: 'host' },
    }
  }

  async exec(
    request: CommandRequestInput,
    signal?: AbortSignal,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ): Promise<CommandResult> {
    // 默认网络档位在后端内部补。分层沙箱要看命令有没有指定网络要求来选后端，
    // runtime 若统一填 `none`，只读 git 检查也会被送进容器。
    const req = normalizeCommandRequest(request, { networkProfile: this.defaultNetworkProfile })
    // 规则 ②：命令 cwd 必须落在授权工作区内
    const cwd = this.options.assertCwd(req.cwd)

    // `networkProfile === "none"` 而本后端不能隔离网络时，只能用正则拦明显的联网命令。
    // `node build.js`、`make` 这类间接联网拦不住，所以错误码是 NETWORK_INTENT_BLOCKED。
    // 要真断网用 Docker 后端（`--network none`）。
    if (req.networkProfile === 'none' && this.capabilities.networkIsolation === false) {
      if (networkIntentGuard(req)) {
        throw new AppError(
          'NETWORK_INTENT_BLOCKED',
          'Command looks like it needs network access, and the active sandbox backend cannot enforce network isolation ' +
            '(heuristic intent guard, not a hard block). Use the Docker sandbox backend for real network isolation.',
          { details: { executable: req.executable, networkProfile: req.networkProfile } },
        )
      }
    }

    const result: RunProcessResult = await runProcess(
      { ...req, cwd },
      {
        maxOutputChars: this.options.maxOutputChars,
        maxTotalOutputBytes: this.options.maxTotalOutputBytes,
        ...(signal ? { signal } : {}),
        ...(options?.onOutput ? { onOutput: options.onOutput } : {}),
        ...(this.options.envAllowlist ? { envAllowlist: this.options.envAllowlist } : {}),
      },
      this.budget.get(),
    )

    if (result.spawnError) {
      throw new AppError('COMMAND_EXIT_NONZERO', result.spawnError, {
        details: { executable: req.executable, args: req.args },
      })
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      truncated: result.truncated,
      outputLimitExceeded: result.outputLimitExceeded,
    }
  }
}

/** 懒初始化，构造时不要求 limit 已知。 */
class LazyBudget {
  private instance: OutputBudget | undefined
  constructor(private readonly limitOf: () => number) {}

  get(): OutputBudget {
    this.instance ??= new OutputBudget(this.limitOf())
    return this.instance
  }
}

/**
 * 网络意图拦截（启发式）。
 *
 * 只看命令文本里的常见联网工具名，不构成隔离：`node build.js`、`make` 等照样能联网。
 * 作用是在 `none` 档下挡住最明显的联网命令，并给出提示。
 */
const NETWORK_INTENT_PATTERN =
  /\b(curl|wget|nc|netcat|ssh|scp|rsync|git\s+(clone|fetch|pull|push)|npm\s+(install|publish)|pip\s+install|apt-get|apk\s+add)\b/i

function networkIntentGuard(request: { executable: string; args?: string[] }): boolean {
  const line = `${request.executable} ${(request.args ?? []).join(' ')}`
  return NETWORK_INTENT_PATTERN.test(line)
}

/**
 * Docker 后端（可选档）。
 *
 * 只有在 Docker 真的可用时才启用；不可用时按 `failIfUnavailable` 决定
 * 是拒绝执行还是回落到受限子进程，默认拒绝。
 */
/**
 * 容器名前缀，用于事后找回容器：`docker run --rm -i` 被超时杀掉时，
 * CLI 进程退出而容器可能还在。集成测试也按这个前缀断言没有残留。
 */
export const SANDBOX_CONTAINER_PREFIX = 'mod-sbx-'

/**
 * 容器内从宿主继承的变量。名字必须在默认白名单里，
 * 不在的话 docker CLI 拿不到值，`-e NAME` 转发的是空字符串。
 */
const CONTAINER_ENV_INHERIT: ReadonlySet<string> = new Set([
  'NODE_ENV',
  'CI',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
])

/**
 * 不转发进容器的变量，分两类：宿主专属的路径/命令解析（容器是 Linux，
 * Windows 的 `PATH` 会让命令解析失败）和 docker 自身的连接信息（容器内没有 docker CLI）。
 */
const CONTAINER_ENV_DENY: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SHELL',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'DOCKER_API_VERSION',
  'COMPOSE_FILE',
  'COMPOSE_PROJECT_NAME',
  'COMPOSE_PROFILES',
])

const ENV_NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * 决定哪些环境变量以 `-e NAME`（只给名字）的方式进容器。
 *
 * 值由 docker CLI 自己继承，不出现在 argv 里，`docker ps --no-trunc` 和进程列表都看不到。
 * `settings.envAllowlist` 里的 registry token、代理配置等因此能传入容器，又不会写进命令行。
 */
export function resolveContainerEnvNames(extra?: readonly string[]): string[] {
  const extras = new Set<string>()
  for (const name of extra ?? []) {
    if (!ENV_NAME_SHAPE.test(name)) continue
    const upper = name.toUpperCase()
    if (CONTAINER_ENV_DENY.has(upper)) continue
    if (upper.startsWith('DOCKER_') || upper.startsWith('COMPOSE_')) continue
    if (isSensitiveEnvName(name)) continue
    extras.add(upper)
  }

  const names = new Set<string>()
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (CONTAINER_ENV_INHERIT.has(upper) || extras.has(upper)) names.add(upper)
  }
  return [...names].sort()
}

export class DockerBackend implements SandboxBackend {
  readonly id = 'docker'

  /** 容器是真的隔离：`--network none` 断出口，只挂载授权工作区。 */
  readonly capabilities = { networkIsolation: true, filesystemIsolation: true } as const

  /** 有真隔离，默认 `none` 描述的就是事实。 */
  readonly defaultNetworkProfile = 'none' as const

  /** 实际使用的镜像（探测结果或显式配置），供 doctor 与测试断言。 */
  readonly image: string
  /** 进程执行器，默认 `runProcess`。可注入，便于离线单测超时/取消时的容器清理。 */
  private readonly runner: typeof runProcess
  /** 以 `-e NAME`（只给名字）形式进容器的变量；构造期算一次。 */
  private readonly containerEnvNames: readonly string[]
  /**
   * 传给守护进程的挂载源。由 `selectSandbox` 在构造前解析（Windows 要问守护进程类型），
   * 直接构造的后端按 `workspaceRoot` 原样传。放在构造期，避免每条命令前都跑一次 `docker info`。
   */
  private readonly mountSource: string

  constructor(
    private readonly options: {
      workspaceRoot: string
      maxOutputChars: number
      maxTotalOutputBytes: number
      image?: string
      envAllowlist?: readonly string[]
      runProcess?: typeof runProcess
      /** 守护进程可见的挂载源；省略时用 `workspaceRoot`。 */
      mountSource?: string
      /** 容器资源上限；省略时用 1 CPU / 2g / 256 进程。 */
      cpus?: number
      memory?: string
      pidsLimit?: number
    },
  ) {
    this.image = options.image ?? 'node:22-alpine'
    this.runner = options.runProcess ?? runProcess
    this.containerEnvNames = resolveContainerEnvNames(options.envAllowlist)
    this.mountSource = options.mountSource ?? options.workspaceRoot
  }

  async isAvailable(): Promise<boolean> {
    const probe = await this.runner(
      normalizeCommandRequest({
        executable: 'docker',
        args: ['info'],
        cwd: this.options.workspaceRoot,
        timeoutMs: 10_000,
        networkProfile: 'none',
        reason: 'probe docker availability',
      }),
      { maxOutputChars: 4096, maxTotalOutputBytes: 4096 },
    )
    return !probe.spawnError && probe.exitCode === 0
  }

  async isRootless(): Promise<boolean> {
    const probe = await this.runner(
      normalizeCommandRequest({
        executable: 'docker',
        args: ['info', '--format', '{{json .SecurityOptions}}'],
        cwd: this.options.workspaceRoot,
        timeoutMs: 10_000,
        networkProfile: 'none',
        reason: 'probe rootless docker mode',
      }),
      { maxOutputChars: 4096, maxTotalOutputBytes: 4096 },
    )
    return !probe.spawnError && probe.exitCode === 0 && isRootlessDockerInfo(probe.stdout)
  }

  /**
   * 解析守护进程能看到的挂载源；只在 Windows 上需要问守护进程类型。
   *
   * 在 `selectSandbox` 构造后端之前调用，解析失败属于 fail-closed，启动期就报出来。
   */
  async resolveMountSource(): Promise<string | undefined> {
    if (process.platform !== 'win32') return undefined
    const probe = await this.runner(
      normalizeCommandRequest({
        executable: 'docker',
        args: ['info', '--format', '{{.OperatingSystem}}'],
        cwd: this.options.workspaceRoot,
        timeoutMs: 10_000,
        networkProfile: 'none',
        reason: 'probe docker daemon os for mount mapping',
      }),
      { maxOutputChars: 4096, maxTotalOutputBytes: 4096 },
    )
    const daemonOs = probe.spawnError || probe.exitCode !== 0 ? '' : probe.stdout.trim()
    if (daemonOs === '') {
      // 认不出守护进程就不能猜路径，猜错只会表现为容器起不来
      throw new AppError(
        'SANDBOX_UNAVAILABLE',
        'Cannot determine the Docker daemon OS, so the workspace path cannot be mapped safely. ' +
          'Run `docker info` manually and retry.',
      )
    }
    return resolveDaemonMountSource(this.options.workspaceRoot, daemonOs)
  }

  /**
   * 容器档的事实：镜像、挂载、网络档、容器用户、限额。
   * 不用跑容器，和 `exec` 拼 argv 用的是同一批值。
   */
  async describeIsolation(): Promise<SandboxIsolationFacts> {
    const owner = await resolveWorkspaceOwner(this.options.workspaceRoot)
    return {
      backend: this.id,
      image: this.image,
      mount: workspaceMount(this.mountSource),
      network: this.defaultNetworkProfile,
      containerUser: containerUserFor(owner),
      limits: {
        cpus: this.options.cpus ?? DEFAULT_DOCKER_LIMITS.cpus,
        memory: this.options.memory ?? DEFAULT_DOCKER_LIMITS.memory,
        pids: this.options.pidsLimit ?? DEFAULT_DOCKER_LIMITS.pids,
      },
    }
  }

  async exec(
    request: CommandRequestInput,
    signal?: AbortSignal,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ): Promise<CommandResult> {
    const image = this.image
    // 默认网络档位在这里补（Docker 的默认是 `none`）。
    const req = normalizeCommandRequest(request, { networkProfile: this.defaultNetworkProfile })
    const workspaceOwner = await resolveWorkspaceOwner(this.options.workspaceRoot)
    // 每条命令一个唯一容器名。`docker run -i` 被父进程打断时容器收不到信号，
    // `--rm` 只在容器退出时生效，所以要靠名字 `docker rm -f` 找回来。
    const containerName = `${SANDBOX_CONTAINER_PREFIX}${randomUUID()}`
    const args = buildDockerRunArgs({
      workspaceRoot: this.options.workspaceRoot,
      mountSource: this.mountSource,
      cwd: req.cwd,
      image,
      networkProfile: req.networkProfile,
      executable: req.executable,
      args: req.args,
      name: containerName,
      envNames: this.containerEnvNames,
      ...(this.options.cpus !== undefined ? { cpus: this.options.cpus } : {}),
      ...(this.options.memory !== undefined ? { memory: this.options.memory } : {}),
      ...(this.options.pidsLimit !== undefined ? { pidsLimit: this.options.pidsLimit } : {}),
      ...(workspaceOwner ? { user: workspaceOwner } : {}),
    })
    let result: RunProcessResult
    try {
      result = await this.runner(
        normalizeCommandRequest({
          executable: 'docker',
          args,
          cwd: this.options.workspaceRoot,
          timeoutMs: req.timeoutMs,
          networkProfile: req.networkProfile,
          reason: req.reason,
        }),
        {
          maxOutputChars: this.options.maxOutputChars,
          maxTotalOutputBytes: this.options.maxTotalOutputBytes,
          ...(signal ? { signal } : {}),
          ...(options?.onOutput ? { onOutput: options.onOutput } : {}),
          ...(this.options.envAllowlist ? { envAllowlist: this.options.envAllowlist } : {}),
        },
      )
    } catch (err) {
      // 起不来或执行器自己抛错时同样可能留下容器
      await this.forceRemoveContainer(containerName)
      throw err
    }
    if (result.spawnError) {
      await this.forceRemoveContainer(containerName)
      throw new AppError('SANDBOX_FAILURE', `Docker sandbox failed to start: ${result.spawnError}`)
    }
    // 只有被我们打断时才需要善后，正常退出时 `--rm` 已删掉容器。
    if (result.killed) {
      await this.forceRemoveContainer(containerName)
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      truncated: result.truncated,
      outputLimitExceeded: result.outputLimitExceeded,
    }
  }

  /**
   * 强制删除容器，不抛错：这是错误路径上的清理，不能盖掉超时/取消的真正原因。
   * 容器不存在时 `rm -f` 返回非零，忽略即可。
   */
  private async forceRemoveContainer(name: string): Promise<void> {
    try {
      await this.runner(
        normalizeCommandRequest({
          executable: 'docker',
          args: ['rm', '-f', name],
          cwd: this.options.workspaceRoot,
          timeoutMs: 15_000,
          networkProfile: 'none',
          reason: `clean up sandbox container ${name}`,
        }),
        { maxOutputChars: 4096, maxTotalOutputBytes: 4096 },
      )
    } catch {
      /* 清理失败不覆盖原始错误；容器名可在 docker ps 里按前缀找到 */
    }
  }
}

/** Docker reports rootless mode as a SecurityOptions entry named "rootless". */
export function isRootlessDockerInfo(output: string): boolean {
  try {
    const options: unknown = JSON.parse(output)
    return (
      Array.isArray(options) &&
      options.some(
        (option) =>
          typeof option === 'string' &&
          (option === 'name=rootless' || option.startsWith('name=rootless,')),
      )
    )
  } catch {
    return false
  }
}

/**
 * 构造 `docker run` 参数（纯函数，便于逐项审计与单测）。
 *
 * 加固基线不依赖镜像的隐式默认值：
 * - `--cap-drop=ALL`：不放任镜像自带 capabilities（`chown`/`setuid`/`mknod` 等）；
 * - `--security-opt=no-new-privileges`：禁止 setuid 程序提权；
 * - `--read-only`：容器镜像根文件系统不可写；
 * - `/tmp`、`/var/tmp`、`/run` 使用有容量上限的 tmpfs，满足 npm / Node 临时文件需求；
 * - 网络按档位映射：`none` 断出口，其他档位给 `bridge`。
 *
 * 尚未默认强制的边界：
 * - rootless daemon 通过 `sandbox.requireRootless` 显式要求；默认不强制以兼容现有 Docker 安装；
 * - 授权工作区仍以读写方式挂载，这是 Agent 修改项目文件所必需的唯一持久化写挂载。
 */
export function buildDockerRunArgs(spec: {
  workspaceRoot: string
  /**
   * 传给守护进程的挂载源；省略时按 `workspaceRoot` 原样传。
   * Windows + WSL 守护进程要走 `resolveDaemonMountSource`，否则挂载无效。
   */
  mountSource?: string
  cwd: string
  image: string
  networkProfile: NetworkProfile
  executable: string
  args: readonly string[]
  user?: { uid: number; gid: number }
  /** 容器名。给了才能在被超时打断后 `docker rm -f` 找回来（见 DockerBackend.exec）。 */
  name?: string
  /** 以 `-e NAME` 形式转发进容器的变量名（值不经过 argv，见 resolveContainerEnvNames）。 */
  envNames?: readonly string[]
  /** 容器资源上限；省略时使用 1 CPU / 2g / 256 进程的保守基线。 */
  cpus?: number
  memory?: string
  pidsLimit?: number
}): string[] {
  return [
    'run',
    '--rm',
    ...(spec.name ? ['--name', spec.name] : []),
    '-i',
    // PID 1 不是 init 时，被杀进程的子进程无人收割，僵尸会占满 `--pids-limit`。
    '--init',
    '--network',
    spec.networkProfile === 'none' ? 'none' : 'bridge',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=512m',
    '--tmpfs',
    '/var/tmp:rw,nosuid,nodev,size=128m',
    '--tmpfs',
    '/run:rw,nosuid,nodev,size=64m',
    '--pids-limit',
    String(spec.pidsLimit ?? DEFAULT_DOCKER_LIMITS.pids),
    '--memory',
    spec.memory ?? DEFAULT_DOCKER_LIMITS.memory,
    '--cpus',
    String(spec.cpus ?? DEFAULT_DOCKER_LIMITS.cpus),
    ...(spec.user ? ['--user', `${spec.user.uid}:${spec.user.gid}`] : []),
    // HOME 无条件设置：`--read-only` 下 `/root` 不可写，npm 写缓存会失败。
    // Windows 宿主没有 `--user`，容器内是 root，同样受此影响。
    '-e',
    'HOME=/tmp',
    ...(spec.envNames ?? []).flatMap((name) => ['-e', name]),
    '-v',
    workspaceMount(spec.mountSource ?? spec.workspaceRoot),
    '-w',
    `/workspace/${toPosixRelative(spec.workspaceRoot, spec.cwd)}`,
    // End Docker option parsing before the image, which may come from project settings.
    '--',
    spec.image,
    spec.executable,
    ...spec.args,
  ]
}

/**
 * 工作区属主 → 容器内以谁的身份运行。
 *
 * `uid === 0` 说明宿主本身是 root，此时 `--user 0:0` 等于不传，容器内仍是 root。
 * 要如实报成 root，doctor 才看得出这里没有降权。
 */
export function containerUserFor(
  owner: { uid: number; gid: number } | undefined,
): SandboxContainerUser {
  if (!owner) return { kind: 'root', reason: 'no-uid-mapping' }
  if (owner.uid === 0) return { kind: 'root', reason: 'workspace-owned-by-root' }
  return { kind: 'uid', uid: owner.uid, gid: owner.gid }
}

async function resolveWorkspaceOwner(
  workspaceRoot: string,
): Promise<{ uid: number; gid: number } | undefined> {
  if (process.platform === 'win32') return undefined
  try {
    const owner = await stat(workspaceRoot)
    return { uid: owner.uid, gid: owner.gid }
  } catch {
    // If ownership cannot be determined, do not guess a uid that could make the
    // authorized workspace inaccessible. The caller still has capability drops
    // and no-new-privileges; integration tests cover the Linux owner-aware path.
    return undefined
  }
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target)
  if (rel === '') return '.'
  return rel.split(path.sep).join('/')
}

/* ------------------------------------------------------------------ *
 * 选择后端
 * ------------------------------------------------------------------ */

export interface SandboxSelection {
  backend: SandboxBackend
  /** 声明"沙箱覆盖了什么"，供 CLI 显式展示（security.md §3.3 覆盖率声明）。 */
  coverage: string[]
  degraded: boolean
}

/**
 * 按配置选择沙箱后端。
 *
 * `sandbox.enabled = true` 而 Docker 不可用时，或 `requireIsolation` 无法满足时：
 * - `failIfUnavailable = true`（默认）→ 抛 SANDBOX_UNAVAILABLE，任务拒绝执行高风险动作；
 * - `failIfUnavailable = false` → 回落到受限子进程，并标记 `degraded`，由调用方显式提示。
 */
export async function selectSandbox(options: {
  settings: Settings
  workspaceRoot: string
  assertCwd: (cwd: string) => string
  /**
   * 可注入的 Docker 可用性探针。默认探测真实 `docker info`；
   * 测试里用它把 Docker 固定为"不可用"，避免结果依赖宿主是否装了 Docker。
   */
  probeDocker?: () => Promise<boolean>
  /** 可注入的 rootless 模式探针；默认读取 Docker SecurityOptions。 */
  probeRootless?: () => Promise<boolean>
}): Promise<SandboxSelection> {
  const { settings, workspaceRoot, assertCwd } = options
  const restricted = new RestrictedSubprocessBackend({
    workspaceRoot,
    maxOutputChars: settings.limits.commandMaxOutputChars,
    maxTotalOutputBytes: settings.limits.commandMaxTotalOutputBytes,
    assertCwd,
    envAllowlist: settings.envAllowlist,
  })

  if (settings.sandbox.requireRootless && !settings.sandbox.requireIsolation) {
    throw new AppError(
      'SANDBOX_UNAVAILABLE',
      'sandbox.requireRootless requires sandbox.requireIsolation; refusing to use a host backend.',
    )
  }

  if (settings.sandbox.requireIsolation && !settings.sandbox.enabled) {
    throw new AppError(
      'SANDBOX_UNAVAILABLE',
      'Required OS-level isolation is enabled, but sandbox.enabled is false. ' +
        'Enable the Docker sandbox; refusing to run on the host.',
    )
  }

  if (!settings.sandbox.enabled) {
    return {
      backend: restricted,
      coverage: [
        'process lifecycle (timeout / cancel kills the whole process tree)',
        'output size limits (per-command and session total)',
        'cwd confined to the authorized workspace',
        'NOT covered: filesystem visibility, network egress',
        'default network profile: inherit (no egress blocking; `none` only triggers a heuristic intent guard)',
      ],
      degraded: false,
    }
  }

  // 镜像按项目探测：Node 项目带 `.node` 原生扩展时需要 glibc（alpine 的 musl 装不了），
  // Python / Go / Rust 项目要换整个工具链镜像。
  const imageChoice = await selectSandboxImage({
    workspaceRoot,
    ...(settings.sandbox.image ? { configured: settings.sandbox.image } : {}),
  })
  const dockerOptions = {
    workspaceRoot,
    maxOutputChars: settings.limits.commandMaxOutputChars,
    maxTotalOutputBytes: settings.limits.commandMaxTotalOutputBytes,
    envAllowlist: settings.envAllowlist,
    image: imageChoice.image,
    ...(settings.sandbox.cpus !== undefined ? { cpus: settings.sandbox.cpus } : {}),
    ...(settings.sandbox.memory !== undefined ? { memory: settings.sandbox.memory } : {}),
    ...(settings.sandbox.pidsLimit !== undefined ? { pidsLimit: settings.sandbox.pidsLimit } : {}),
  }
  const docker = new DockerBackend(dockerOptions)
  const available = options.probeDocker ? await options.probeDocker() : await docker.isAvailable()
  // Windows 上的挂载源要问守护进程（Docker Desktop 用原路径，WSL 用 `/mnt/c/…`）。
  // 失败属于 fail-closed，在构造后端这一步就报出来。
  const mountSource =
    available && !options.probeDocker ? await docker.resolveMountSource() : undefined
  const backend = mountSource ? new DockerBackend({ ...dockerOptions, mountSource }) : docker
  let rootless = true
  if (settings.sandbox.requireRootless && available) {
    rootless = options.probeRootless ? await options.probeRootless() : await backend.isRootless()
  }
  if (available && rootless) {
    if (settings.sandbox.requireIsolation) {
      return {
        backend,
        coverage: [
          'REQUIRED isolation: every command runs in the Docker container; no host Git light tier',
          'network off by default, all capabilities dropped, no-new-privileges',
          ...(settings.sandbox.requireRootless ? ['rootless Docker daemon verified'] : []),
          `container image: ${imageChoice.image} (${imageChoice.reason})`,
          'mount: only the authorized workspace',
          'pids / memory / cpu limits (configurable: sandbox.pidsLimit / memory / cpus)',
          'process lifecycle and output limits',
        ],
        degraded: false,
      }
    }
    return {
      /**
       * 只读 Git 检查留在宿主进程后端，其余命令进容器，免得高频的
       * `git status` / `git diff` 每条都付一次容器冷启动。
       * 路由与边界见 `sandbox/tiered.ts`（轻档只认只读 git、显式 `none` 永远走容器）。
       */
      backend: new TieredSandboxBackend({ light: restricted, isolated: backend }),
      coverage: [
        'tiered sandbox: read-only git inspection runs on the host (process limits only; no fs/network isolation)',
        'all other commands run in the container: network off by default, all capabilities dropped, no-new-privileges',
        `container image: ${imageChoice.image} (${imageChoice.reason})`,
        'mount: only the authorized workspace (container tier); dependencies already installed in the workspace stay visible',
        'pids / memory / cpu limits (container tier; configurable: sandbox.pidsLimit / memory / cpus)',
        'process lifecycle and output limits (both tiers)',
        'NOT covered: the light tier has no network or filesystem isolation; explicit networkProfile=none always routes to the container tier',
      ],
      degraded: false,
    }
  }

  if (settings.sandbox.requireRootless && available && !rootless) {
    throw new AppError(
      'SANDBOX_UNAVAILABLE',
      'Rootless Docker is required, but the active daemon does not advertise the rootless security option.',
    )
  }

  if (settings.sandbox.failIfUnavailable || settings.sandbox.requireIsolation) {
    let message: string
    if (settings.sandbox.requireRootless) {
      message =
        'Required rootless Docker isolation is unavailable; refusing to run on a rootful daemon or the host.'
    } else if (settings.sandbox.requireIsolation) {
      message =
        'Required OS-level isolation is unavailable because Docker is not available; refusing to run unsandboxed.'
    } else {
      message = [
        'Sandbox is enabled but Docker is not available; refusing to run unsandboxed (fail-closed).',
        'Set sandbox.enabled=false explicitly if you accept restricted-subprocess execution.',
      ].join(' ')
    }
    throw new AppError('SANDBOX_UNAVAILABLE', message)
  }
  return {
    backend: restricted,
    coverage: [
      'DEGRADED: Docker unavailable, fell back to restricted subprocess',
      'NOT covered: filesystem visibility, network egress',
      'default network profile: inherit (no egress blocking)',
    ],
    degraded: true,
  }
}

export { OutputBudget, runProcess, killTree } from './process-runner'
