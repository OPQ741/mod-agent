/**
 * 容器镜像选择（security.md §3 / 沙箱分层）。
 *
 * 镜像按项目类型选择，不再固定用 `node:22-alpine`：
 * - 带原生扩展的项目在 musl 上装不上或跑不起来（alpine 没有 glibc）；
 * - Python / Go / Rust 项目在 Node 镜像里没有解释器，命令会 `exit 127`。
 *
 * 探测只看项目根有哪些清单文件、有没有 `.node` 原生扩展，不解析依赖，不猜版本。
 * 探测不出就退回 Node 镜像，失败时原因可解释。
 *
 * 不做的事：按 lockfile 里的 engines 版本严格选镜像（版本矩阵会随项目漂移）、
 * 长驻容器复用（生命周期与清理规则要先在真实 Docker 环境验证）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

export interface SandboxImageChoice {
  image: string
  /** 人读的选择理由，进 `coverage` 与 doctor，方便追查为什么用这个镜像。 */
  reason: string
}

const NODE_ALPINE = 'node:22-alpine'
/** glibc 版：原生扩展（`.node`）在 musl 上不可用时的退路。 */
const NODE_GLIBC = 'node:22-bookworm-slim'

const MAX_SCAN_ENTRIES = 500
const MAX_SCAN_DEPTH = 4

export async function selectSandboxImage(options: {
  workspaceRoot: string
  /** 显式配置优先于任何探测。 */
  configured?: string
}): Promise<SandboxImageChoice> {
  if (options.configured?.trim()) {
    return { image: options.configured.trim(), reason: 'configured in settings.sandbox.image' }
  }

  const root = options.workspaceRoot
  const exists = async (rel: string): Promise<boolean> => {
    try {
      await fs.access(path.join(root, rel))
      return true
    } catch {
      return false
    }
  }

  if (await exists('package.json')) {
    if (await hasNativeAddon(root)) {
      return {
        image: NODE_GLIBC,
        reason:
          'package.json + native addon (.node) detected: glibc image needed (musl cannot load it)',
      }
    }
    return { image: NODE_ALPINE, reason: 'package.json detected' }
  }
  if ((await exists('pyproject.toml')) || (await exists('requirements.txt'))) {
    return { image: 'python:3.12-slim', reason: 'pyproject.toml / requirements.txt detected' }
  }
  if (await exists('go.mod')) {
    return { image: 'golang:1.22-alpine', reason: 'go.mod detected' }
  }
  if (await exists('Cargo.toml')) {
    return { image: 'rust:1-alpine', reason: 'Cargo.toml detected' }
  }
  return {
    image: NODE_ALPINE,
    reason: 'no project manifest detected; falling back to the Node image',
  }
}

/**
 * 扫 `node_modules` 找 `.node` 原生扩展。
 *
 * 有界扫描：最多 500 个条目、4 层目录，命中即返回。
 * 原生扩展通常在 `node_modules/<pkg>/build/Release/*.node`，4 层够用。
 */
async function hasNativeAddon(root: string): Promise<boolean> {
  const nodeModules = path.join(root, 'node_modules')
  try {
    const stat = await fs.stat(nodeModules)
    if (!stat.isDirectory()) return false
  } catch {
    return false
  }

  let scanned = 0
  const stack: Array<{ dir: string; depth: number }> = [{ dir: nodeModules, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) break
    let entries
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      scanned += 1
      if (scanned > MAX_SCAN_ENTRIES) return false
      if (entry.isFile() && entry.name.endsWith('.node')) return true
      if (entry.isDirectory() && current.depth < MAX_SCAN_DEPTH && !entry.name.startsWith('.')) {
        stack.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 })
      }
    }
  }
  return false
}

export const SANDBOX_IMAGE_DEFAULTS = { nodeAlpine: NODE_ALPINE, nodeGlibc: NODE_GLIBC } as const
