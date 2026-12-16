/**
 * 沙箱选择与 fail-closed（security.md §3.1）。
 *
 * 沙箱起不来就拒绝执行，不降级裸跑。
 * Devin 官方原文："If `--sandbox` is passed but sandbox resolution fails…
 * the CLI will refuse to start rather than running unsandboxed."
 * 静默回退会让用户以为自己一直在隔离环境里。
 */

import { AppError } from '../shared/errors'
import type { Settings } from '../config/settings'
import { TieredSandboxBackend } from './tiered'
import { selectSandboxImage } from './image'
import { DockerBackend } from './docker'
import { RestrictedSubprocessBackend } from './restricted'
import type { SandboxBackend } from './types'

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
