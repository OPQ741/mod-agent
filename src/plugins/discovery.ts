/**
 * 插件 bundle 的发现（ADR 2026-12-11 · 决策 2）。
 *
 * 扫描位置与技能根保持同一套思维：**项目根优先于用户根**。
 * - `<workspace>/.mod/plugins/<name>/plugin.json`
 * - `~/.mod/plugins/<name>/plugin.json`
 *
 * `.mod/` 仍在 `.gitignore` 里（见 ADR 决策 4）：bundle 也可以是本地私有的，
 * 想让团队共享就把 bundle 目录放进 `MOD_AGENT_SKILLS_DIR` 之外的自有仓库，
 * 由使用者自己 checkout 到 `~/.mod/plugins`。
 *
 * 这里只做三件事：读、校验、把相对路径解析成**确认落在 bundle 根内**的绝对路径。
 * 不做的事：不执行 bundle 里的任何代码，不替 bundle 申请权限 ——
 * 它声明的 MCP server 一样要走启动审批。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { McpServerConfig } from '../mcp/client.js'
import { PluginManifestSchema, type PluginManifest } from './manifest.js'

export type PluginSource = 'project' | 'user'

export interface PluginBundle {
  name: string
  version: string
  description?: string
  /** bundle 根的绝对路径（已 realpath）。 */
  root: string
  source: PluginSource
  manifest: PluginManifest
  /** 解析后的技能目录（已确认在 bundle 根内）。 */
  skillRoots: string[]
}

export interface PluginDiscovery {
  bundles: PluginBundle[]
  /** 与 bundle 有关、但不足以让启动失败的问题。 */
  warnings: string[]
}

export interface PluginDiscoveryOptions {
  workspaceRoot: string
  homeDir?: string
  /** 便于测试；默认 `process.env`。 */
  env?: NodeJS.ProcessEnv
}

const MANIFEST_FILE = 'plugin.json'

export async function discoverPlugins(options: PluginDiscoveryOptions): Promise<PluginDiscovery> {
  const warnings: string[] = []
  const byName = new Map<string, PluginBundle>()

  const roots: { source: PluginSource; dir: string }[] = [
    {
      source: 'project',
      dir: path.join(path.resolve(options.workspaceRoot), '.mod', 'plugins'),
    },
    { source: 'user', dir: path.join(options.homeDir ?? os.homedir(), '.mod', 'plugins') },
  ]

  for (const root of roots) {
    const found = await scanRoot(root, warnings)
    for (const bundle of found) {
      const existing = byName.get(bundle.name)
      if (existing) {
        // 同名不覆盖：项目根已经赢了，用户根那一份只留一条告警
        warnings.push(
          `plugin "${bundle.name}" from ${bundle.source} is shadowed by ${existing.source}`,
        )
        continue
      }
      byName.set(bundle.name, bundle)
    }
  }

  return {
    bundles: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    warnings,
  }
}

async function scanRoot(
  root: { source: PluginSource; dir: string },
  warnings: string[],
): Promise<PluginBundle[]> {
  let entries
  try {
    entries = await fs.readdir(root.dir, { withFileTypes: true })
  } catch {
    return []
  }

  const bundles: PluginBundle[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifestPath = path.join(root.dir, entry.name, MANIFEST_FILE)
    const text = await readIfFile(manifestPath)
    if (text === undefined) continue

    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      warnings.push(
        `plugin ${entry.name}: ${MANIFEST_FILE} is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
      )
      continue
    }

    const parsed = PluginManifestSchema.safeParse(raw)
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      warnings.push(`plugin ${entry.name}: invalid manifest (${issues})`)
      continue
    }

    // 目录名与 manifest.name 不一致时以 manifest 为准，但要留痕：用户改目录名后
    // "为什么日志里叫另一个名字"是最常见的困惑
    if (parsed.data.name !== entry.name) {
      warnings.push(
        `plugin directory "${entry.name}" declares name "${parsed.data.name}"; using the declared name`,
      )
    }

    const realRoot = await realpathOrUndefined(path.join(root.dir, entry.name))
    if (realRoot === undefined) continue

    const skillRoots: string[] = []
    for (const declared of parsed.data.skills) {
      const resolved = await resolveInside(realRoot, declared)
      if (resolved === undefined) {
        // bundle 不能借 `../..` 把技能根指向仓库外：那等于把任意目录读进上下文
        warnings.push(
          `plugin ${parsed.data.name}: skill path "${declared}" escapes the bundle directory; ignored`,
        )
        continue
      }
      skillRoots.push(resolved)
    }

    bundles.push({
      name: parsed.data.name,
      version: parsed.data.version,
      ...(parsed.data.description ? { description: parsed.data.description } : {}),
      root: realRoot,
      source: root.source,
      manifest: parsed.data,
      skillRoots,
    })
  }
  return bundles
}

/** 解析相对路径并要求它真的落在 bundle 根内（realpath 之后再判，符号链接同样挡）。 */
async function resolveInside(root: string, relative: string): Promise<string | undefined> {
  const target = await realpathOrUndefined(path.resolve(root, relative))
  if (target === undefined) return undefined
  const rel = path.relative(root, target)
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return target
}

async function realpathOrUndefined(candidate: string): Promise<string | undefined> {
  try {
    return await fs.realpath(candidate)
  } catch {
    return undefined
  }
}

async function readIfFile(candidate: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(candidate)
    if (!stat.isFile()) return undefined
    // manifest 是配置，不是数据仓库：2MB 已经远超合理范围
    if (stat.size > 2 * 1024 * 1024) return undefined
    return await fs.readFile(candidate, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * 把 bundle 声明的 MCP server 合进 settings 的服务器表。
 *
 * 冲突规则：**settings 显式声明的同名 server 永远优先**。bundle 是被安装进来的
 * 第三方东西，不能靠重名把用户手写的 `command` 换掉 —— 那是提权路径。
 */
export function mergeBundleMcpServers(
  bundles: readonly PluginBundle[],
  explicit: Readonly<Record<string, McpServerConfig>>,
): { servers: Record<string, McpServerConfig>; conflicts: string[] } {
  const servers: Record<string, McpServerConfig> = { ...explicit }
  const conflicts: string[] = []
  for (const bundle of bundles) {
    for (const [name, config] of Object.entries(bundle.manifest.mcpServers)) {
      if (servers[name]) {
        conflicts.push(`plugin "${bundle.name}" declares mcp server "${name}" which already exists`)
        continue
      }
      servers[name] = config
    }
  }
  return { servers, conflicts }
}
