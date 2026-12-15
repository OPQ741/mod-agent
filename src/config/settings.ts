/**
 * 分层配置（ADR-9 / security.md §4.1）。
 *
 * 层级（高 → 低）：
 *   托管策略(managed) > 命令行 --settings > 团队 .mod/settings.json
 *   > 用户 ~/.mod/settings.json > 项目 settings.local.json
 *
 * 合并语义按键类型区分，这是最容易写反的地方：
 * - **数组类**（`permissions.allow` / `permissions.deny` / `permissions.ask` /
 *   `excludeDirs` / `mcpPresets` / `mcpServers` 键集合）跨层取**并集**；
 * - **标量类**（`model` / `permissionMode` / `mode`）按**最 specific 层**替换。
 *
 * 直觉上"更具体的规则赢"是错的：那会让团队级 deny 被个人级精确 allow 翻掉。
 */

import { z } from 'zod'
import { OutputStyleSchema } from '../shared/contracts'
import { isRecord } from '../shared/guards'
import { HttpUrlSchema } from '../shared/url'
import { TransportFields } from '../shared/transport'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/* ------------------------------------------------------------------ *
 * Schema
 * ------------------------------------------------------------------ */

export const PermissionRuleSchema = z.string().min(1)

/**
 * 端点 URL 校验已下沉到 shared/url.ts：model 的 credentials / profiles 也要用
 * 同一条规则，挂在 config 下会让 model 反向依赖 config。
 *
 * 这里 re-export，settings 内部与既有调用点不变。
 */
export { HttpUrlSchema }

/**
 * 外部 MCP server 声明。
 *
 * 单独导出是因为它有两个消费者：settings 与**插件 bundle**（`src/plugins/manifest.ts`）。
 * 两处各写一份 schema 迟早会漂移 —— 一处加了 `allowPrivateNetwork`、另一处没加，
 * 表现为"设置里能用、bundle 里被静默拒掉"。
 */
export const McpServerConfigSchema = z.union([
  z
    .object({
      transport: z.literal('stdio').optional(),
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      env: z.record(z.string(), z.string()).default({}),
      /** 单次 initialize / tools/call 的超时；默认 10s。 */
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .strict(),
  z
    .object({
      transport: z.literal('http'),
      /** Streamable HTTP endpoint（POST JSON-RPC）。 */
      url: z.string().url(),
      headers: z.record(z.string(), z.string()).default({}),
      /** 明确允许连接 loopback / 私网 / 链路本地地址；默认拒绝。 */
      allowPrivateNetwork: z.boolean().default(false),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .strict(),
])

export const McpServersSchema = z.record(z.string(), McpServerConfigSchema)

export const SettingsSchema = z.object({
  /**
   * 模型 id：**必填项**（除非用 `--model` / `/model` 覆盖）。
   *
   * 真实后端没有"默认模型"可退：漏配时主循环只能发 "default"，网关回 404。
   * trim 是为了吃掉复制粘贴带进来的首尾空格 —— 一个空格就是一个 model_not_found。
   */
  model: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  baseUrl: HttpUrlSchema.optional(),
  /** Hosted OpenAI-compatible endpoints may require auth; local Ollama/vLLM can opt out. */
  authRequired: z.boolean().optional(),
  /** Name of the profile-scoped credential selected by `mod models use`. */
  credentialRef: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
    .optional(),
  /**
   * 传输层：鉴权风格 / 附加头 / 附加 query（来源：`mod models use` 或手写）。
   *
   * 与 `profiles.ts` 共用 shared/transport.ts 的定义与校验，两处不会漂移。
   */
  ...TransportFields,
  /** overview.md §1.2 任务模式。 */
  mode: z.enum(['ask', 'plan', 'edit', 'autopilot']).optional(),
  /** 表达风格；与任务模式、权限档位互不影响。 */
  outputStyle: OutputStyleSchema.default('default'),
  /** security.md §4.2 权限档位。 */
  permissionMode: z
    .enum(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'])
    .optional(),
  /**
   * 是否为任务开独立 git worktree。
   *
   * 开启后 CLI 会在仓库的兄弟目录 `.mod-worktrees/` 下创建检出，
   * 会话与工具都以它为工作区根：改动不落在主检出，主检出始终保持干净。
   * 默认 `false`：隔离会改变"改动在哪"，必须让用户显式选择；
   * 且要求当前目录位于一个 Git 仓库内，否则报错而不是静默退回主检出。
   */
  worktree: z.boolean().optional(),
  /**
   * 外部 MCP server（stdio 或 Streamable HTTP）。
   *
   * 连接失败不阻塞启动：runtime 会记录诊断并跳过该 server，`doctor` 里可见。
   * 工具默认按 `external_side_effect` 处理，即使 `bypassPermissions` 也需要显式放行。
   */
  mcpServers: McpServersSchema.prefault({}),
  /**
   * 内置 MCP 预设。可选项见 `src/mcp/presets.ts`：
   * `browser`（Playwright MCP，本机 npx 启动）与 `github`（GitHub 远程 MCP）。
   * 显式写在 `mcpServers` 里的同名 server 优先，预设只负责补默认项。
   */
  mcpPresets: z.array(z.enum(['browser', 'github'])).default([]),
  respectGitignore: z.boolean().optional(),
  permissions: z
    .object({
      allow: z.array(PermissionRuleSchema).default([]),
      ask: z.array(PermissionRuleSchema).default([]),
      deny: z.array(PermissionRuleSchema).default([]),
    })
    .strict()
    .default({ allow: [], ask: [], deny: [] }),
  budget: z
    .object({
      maxRounds: z.number().int().positive().optional(),
      maxToolCalls: z.number().int().positive().optional(),
      maxCostUsd: z.number().nonnegative().optional(),
      maxWallClockMs: z.number().int().positive().optional(),
      maxRepairRounds: z.number().int().nonnegative().optional(),
      maxNoProgressRounds: z.number().int().nonnegative().optional(),
    })
    .strict()
    .prefault({}),
  /** 命令执行相关硬阈值（tools-and-extensions.md §2.5 要求可查可改、一处定义）。 */
  limits: z
    .object({
      commandTimeoutMs: z.number().int().positive().default(120_000),
      commandMaxTimeoutMs: z.number().int().positive().default(600_000),
      commandMaxOutputChars: z.number().int().positive().default(30_000),
      commandMaxTotalOutputBytes: z
        .number()
        .int()
        .positive()
        .default(5 * 1024 ** 3),
      readMaxOutputTokens: z.number().int().positive().default(25_000),
      readMaxBytes: z
        .number()
        .int()
        .positive()
        .default(256 * 1024),
      searchMaxResults: z.number().int().positive().default(100),
      modelTimeoutMs: z.number().int().positive().default(300_000),
      modelMaxRetries: z.number().int().nonnegative().default(2),
      compactionThreshold: z.number().min(0.1).max(0.99).default(0.8),
      /**
       * 显式覆盖模型上下文窗口（token）。
       *
       * 不给默认值是有意的：默认值会让"用户没配置"和"用户配了 200k"
       * 无法区分，模型画像就永远轮不到生效（见 `model/catalog.ts`）。
       * 未配置时由 `resolveContextWindowTokens()` 按模型名解析。
       */
      contextWindowTokens: z.number().int().positive().optional(),
      /**
       * 变更范围守卫。两项都不给默认值：只有显式配置才启用，
       * 避免把正常的大重构误判成越界。达到上限后任务失败并给出诊断，
       * 而不是等交付后才发现"计划改一个组件却动了整个仓库"。
       */
      maxChangedFiles: z.number().int().positive().optional(),
      maxChangedLines: z.number().int().positive().optional(),
    })
    .strict()
    .prefault({}),
  /** 沙箱：默认 fail-closed（security.md §3.1）。 */
  sandbox: z
    .object({
      enabled: z.boolean().default(false),
      /**
       * 强制要求真正的 OS / 容器隔离。
       * 开启后必须同时启用 Docker 沙箱；Docker 不可用、或试图回退到宿主 Git 轻档时都拒绝运行。
       * 默认 false 仅为兼容现有用户；不可信仓库可在用户级 / managed 配置中开启。
       */
      requireIsolation: z.boolean().default(false),
      /**
       * 要求 Docker daemon 本身运行在 rootless 模式；需要同时开启 requireIsolation。
       * 默认 false，兼容已有 Docker Desktop / rootful daemon。
       */
      requireRootless: z.boolean().default(false),
      /**
       * 对未显式信任的工作区自动强制 Docker 隔离；启用后 Docker 不可用时 fail-closed。
       */
      requireIsolationForUntrustedWorkspace: z.boolean().default(false),
      failIfUnavailable: z.boolean().default(true),
      allowedDomains: z.array(z.string()).default([]),
      deniedDomains: z.array(z.string()).default([]),
      networkMode: z.enum(['full', 'limited']).default('limited'),
      /**
       * 容器镜像覆盖。省略时按项目清单自动探测（`src/sandbox/image.ts`），
       * 探测不出退回 `node:22-alpine`。
       */
      image: z.string().optional(),
      /**
       * 容器 CPU 上限（`docker run --cpus`）。默认 1。
       * CI / 大仓库上 `vitest`、`cargo build` 并行会被 1 核卡住，可按机器上调。
       */
      cpus: z.number().positive().max(64).optional(),
      /**
       * 容器内存上限（`docker run --memory`），Docker 语义的容量字符串，
       * 例如 `2g`、`512m`。默认 `2g`。
       */
      memory: z
        .string()
        .regex(/^\d+(?:[bkmg])?$/iu, { message: 'memory must look like 512m or 2g' })
        /**
         * `--memory 0` 在 Docker 里表示"不限制"，等于把内存上限静默关掉。
         * 这个键存在的前提是"有一个上限"，所以零值必须拒绝。
         */
        .refine((value) => Number.parseInt(value, 10) > 0, {
          message: 'memory must be greater than zero',
        })
        .optional(),
      /**
       * 容器内进程数上限（`docker run --pids-limit`），防 fork 炸弹。
       * 默认 256；重型工具链（TypeScript + 并行测试）可上调。
       */
      pidsLimit: z.number().int().positive().max(100_000).optional(),
    })
    .strict()
    .prefault({}),
  /**
   * 费用估算用的单价（每百万 token）。
   *
   * 覆盖模型画像里的参考价：接的是代理、企业协议价或自建端点时，
   * 内置价格表不可能对得上的。配置后 `costUsd` 与预算门禁都按它算。
   */
  pricing: z
    .object({
      inputUsdPerMTok: z.number().nonnegative(),
      outputUsdPerMTok: z.number().nonnegative(),
      cacheReadUsdPerMTok: z.number().nonnegative().optional(),
      cacheWriteUsdPerMTok: z.number().nonnegative().optional(),
    })
    .strict()
    .optional(),
  /**
   * 检索排序偏好。`repo.search_text` 先按目录分档、再按命中数排：列在前面的目录
   * 优先，没列进来的目录排在最后。空数组（默认）= 纯命中数排序，行为与从前一致。
   *
   * 不在这里硬编码 `src/`：文档型仓库与 monorepo 子包目录的差异太大，"哪份文件更该
   * 先读"属于仓库约定，交给仓库自己声明（依据见 tech-stack.md §P1 的 T3.0 基线）。
   * 有序数组，不做跨层并集——并集会打乱声明顺序，按层替换更可预期。
   */
  search: z
    .object({
      priorityDirs: z.array(z.string()).default([]),
    })
    .strict()
    .prefault({}),
  excludeDirs: z
    .array(z.string())
    .default([
      'node_modules',
      '.git',
      'dist',
      'build',
      'coverage',
      '.next',
      '.nuxt',
      'out',
      '.workbuddy',
      'temp',
    ]),
  /** 环境变量白名单补充项。 */
  envAllowlist: z.array(z.string()).default([]),
})
export type Settings = z.infer<typeof SettingsSchema>
export type SettingsInput = z.input<typeof SettingsSchema>

/* ------------------------------------------------------------------ *
 * 默认值
 * ------------------------------------------------------------------ */

export const DEFAULT_SETTINGS: Settings = {
  mode: 'plan',
  outputStyle: 'default',
  permissionMode: 'default',
  // 隔离会改变"改动落在哪里"，所以默认关闭，必须由用户显式开启
  worktree: false,
  respectGitignore: true,
  mcpServers: {},
  mcpPresets: [],
  permissions: { allow: [], ask: [], deny: [] },
  budget: {},
  limits: {
    commandTimeoutMs: 120_000,
    commandMaxTimeoutMs: 600_000,
    commandMaxOutputChars: 30_000,
    commandMaxTotalOutputBytes: 5 * 1024 ** 3,
    readMaxOutputTokens: 25_000,
    readMaxBytes: 256 * 1024,
    searchMaxResults: 100,
    modelTimeoutMs: 300_000,
    modelMaxRetries: 2,
    compactionThreshold: 0.8,
  },
  search: { priorityDirs: [] },
  sandbox: {
    enabled: false,
    requireIsolation: false,
    requireRootless: false,
    requireIsolationForUntrustedWorkspace: false,
    failIfUnavailable: true,
    allowedDomains: [],
    deniedDomains: [],
    networkMode: 'limited',
  },
  excludeDirs: [
    'node_modules',
    '.git',
    'dist',
    'build',
    'coverage',
    '.next',
    '.nuxt',
    'out',
    '.workbuddy',
    'temp',
  ],
  envAllowlist: [],
}

/** 需要跨层取并集的数组键（点分路径）。 */
const ARRAY_KEYS: ReadonlySet<string> = new Set([
  'permissions.allow',
  'permissions.ask',
  'permissions.deny',
  'excludeDirs',
  'mcpPresets',
  'envAllowlist',
  'sandbox.allowedDomains',
  'sandbox.deniedDomains',
])

/* ------------------------------------------------------------------ *
 * 分层合并
 * ------------------------------------------------------------------ */

export type SettingsLayerName = 'managed' | 'cli' | 'team' | 'user' | 'project'

export interface SettingsLayer {
  name: SettingsLayerName
  /** 该层的来源路径或说明，用于审计与错误提示。 */
  source: string
  values: SettingsInput
}

/** 层级优先级：越靠前越 specific（数值越小优先级越高）。 */
const LAYER_PRIORITY: readonly SettingsLayerName[] = ['managed', 'cli', 'team', 'user', 'project']

export function isArrayKey(key: string): boolean {
  return ARRAY_KEYS.has(key)
}

/**
 * 按 ADR-9 合并若干层配置。
 *
 * `layers` 顺序无关，内部按 LAYER_PRIORITY 排序后再合并。
 * 数组键：所有层的值拼接去重（高层的排在前面）。
 * 标量键：取优先级最高的那层里第一个显式给出值的。
 */
export function mergeSettings(layers: readonly SettingsLayer[]): Settings {
  const ordered = [...layers].sort(
    (a, b) => LAYER_PRIORITY.indexOf(a.name) - LAYER_PRIORITY.indexOf(b.name),
  )
  const merged: Record<string, unknown> = structuredClone(DEFAULT_SETTINGS)
  applyInto(merged, ordered)
  return SettingsSchema.parse(merged)
}

function applyInto(target: Record<string, unknown>, ordered: readonly SettingsLayer[]): void {
  const topLevelKeys = collectKeys(ordered)
  for (const key of topLevelKeys) {
    const pathParts = key.split('.')
    const values = ordered
      .map((layer) => ({
        layer,
        value: readPath(layer.values, pathParts),
      }))
      .filter(
        (entry): entry is { layer: SettingsLayer; value: unknown } => entry.value !== undefined,
      )

    if (values.length === 0) continue

    if (isArrayKey(key)) {
      const union: unknown[] = []
      const seen = new Set<string>()
      for (const { value } of values) {
        const arr = Array.isArray(value) ? value : [value]
        for (const item of arr) {
          const marker = typeof item === 'string' ? item : JSON.stringify(item)
          if (seen.has(marker)) continue
          seen.add(marker)
          union.push(item)
        }
      }
      writePath(target, pathParts, union)
      continue
    }

    // 标量：取最 specific 层（ordered 已按优先级排序）
    const winner = values[0]
    if (winner === undefined) continue
    if (isRecord(winner.value)) {
      // 嵌套对象：递归进一层，继续按标量/数组语义合并
      const current = readPath(target, pathParts)
      const base = isRecord(current) ? current : {}
      for (const nested of collectNestedKeys(ordered, pathParts)) {
        const nestedPath = [...pathParts, nested]
        const nestedValues = ordered
          .map((layer) => ({
            layer,
            value: readPath(layer.values, nestedPath),
          }))
          .filter((e): e is { layer: SettingsLayer; value: unknown } => e.value !== undefined)
        if (nestedValues.length === 0) continue
        if (isArrayKey(nestedPath.join('.'))) {
          const union: unknown[] = []
          const seen = new Set<string>()
          for (const { value } of nestedValues) {
            for (const item of Array.isArray(value) ? value : [value]) {
              const marker = typeof item === 'string' ? item : JSON.stringify(item)
              if (seen.has(marker)) continue
              seen.add(marker)
              union.push(item)
            }
          }
          writePath(base, [nested], union)
        } else {
          writePath(base, [nested], nestedValues[0]?.value)
        }
      }
      writePath(target, pathParts, base)
      continue
    }
    writePath(target, pathParts, winner.value)
  }
}

function collectKeys(ordered: readonly SettingsLayer[]): string[] {
  const keys = new Set<string>()
  for (const layer of ordered) {
    for (const key of Object.keys(layer.values)) {
      keys.add(key)
    }
  }
  return [...keys]
}

function collectNestedKeys(
  ordered: readonly SettingsLayer[],
  basePath: readonly string[],
): string[] {
  const keys = new Set<string>()
  for (const layer of ordered) {
    const node = readPath(layer.values, basePath)
    if (!isRecord(node)) continue
    for (const key of Object.keys(node)) keys.add(key)
  }
  return [...keys]
}

function readPath(root: unknown, parts: readonly string[]): unknown {
  let current: unknown = root
  for (const part of parts) {
    if (!isRecord(current)) return undefined
    current = current[part]
  }
  return current
}

function writePath(root: Record<string, unknown>, parts: readonly string[], value: unknown): void {
  if (parts.length === 0) return
  let current = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    if (key === undefined) return
    const next = current[key]
    if (!isRecord(next)) {
      const created: Record<string, unknown> = {}
      current[key] = created
      current = created
    } else {
      current = next
    }
  }
  const last = parts[parts.length - 1]
  if (last !== undefined) current[last] = value
}

/* ------------------------------------------------------------------ *
 * 加载
 * ------------------------------------------------------------------ */

export interface LoadSettingsOptions {
  cwd: string
  /** 命令行 --settings，可以是文件路径或内联 JSON。 */
  cliSettings?: string
  homeDir?: string
  /** 只有用户信任当前工作区后，才加载仓库提交的 team/project 配置层。 */
  workspaceTrusted?: boolean
}

export interface LoadedSettings {
  settings: Settings
  layers: SettingsLayer[]
  /** 加载过程中被跳过或解析失败的文件；未信任工作区的 team/project 层会跳过。 */
  warnings: string[]
}

/**
 * settings 里本不该出现凭证。
 *
 * SettingsSchema 会静默丢掉未知字段（zod 默认行为），于是"把 key 写进 settings"
 * 的表现是：不报错、也不生效，直到请求 401 才被发现。这里改成一条显式警告，
 * 把用户导向唯一正确的两个位置：环境变量或 `~/.mod/credentials`。
 */
const CREDENTIAL_LIKE_KEY = /^(api[-_]?key|apikey|token|secret|password|credential|credentials)$/i

function unknownSettingsKeys(values: SettingsInput): string[] {
  if (!isRecord(values)) return []
  const known = new Set(Object.keys(SettingsSchema.shape))
  return Object.keys(values).filter((key) => !known.has(key) && !CREDENTIAL_LIKE_KEY.test(key))
}

function credentialLikeKeys(values: SettingsInput): string[] {
  if (!isRecord(values)) return []
  return Object.keys(values).filter((key) => CREDENTIAL_LIKE_KEY.test(key))
}

/**
 * 从磁盘加载分层配置。
 *
 * fail-closed 规则：**managed 层解析失败时拒绝启动**，而不是当作没有策略继续运行。
 * team/project 层只有在工作区已获信任时才加载；其余解析失败只记录警告。
 */
export async function loadSettings(options: LoadSettingsOptions): Promise<LoadedSettings> {
  const homeDir = options.homeDir ?? os.homedir()
  const layers: SettingsLayer[] = []
  const warnings: string[] = []

  const warnCredentialKeys = (values: SettingsInput, source: string): void => {
    const suspicious = credentialLikeKeys(values)
    if (suspicious.length === 0) return
    warnings.push(
      `${source} 里出现疑似凭证字段 ${suspicious.join(', ')}：配置层不读取凭证，key 请改用环境变量或 ~/.mod/credentials`,
    )
  }

  const managedPath = process.env.MOD_AGENT_MANAGED_SETTINGS
  if (managedPath) {
    const parsed = await readSettingsFile(managedPath)
    if (parsed.ok) {
      warnCredentialKeys(parsed.value, managedPath)
      layers.push({ name: 'managed', source: managedPath, values: parsed.value })
    } else {
      // managed 是硬失败：没有它就没有组织策略，宁可拒绝启动
      throw new Error(
        `Managed settings could not be parsed (${managedPath}): ${parsed.error}. Refusing to start.`,
      )
    }
  }

  if (options.cliSettings) {
    const parsed = await readSettingsInput(options.cliSettings)
    if (parsed.ok) {
      warnCredentialKeys(parsed.value, '--settings')
      const unknown = unknownSettingsKeys(parsed.value)
      if (unknown.length > 0) {
        warnings.push(
          `--settings 包含未知配置字段：${unknown.join(', ')}。字段已忽略，请检查拼写或版本。`,
        )
      }
      layers.push({ name: 'cli', source: '--settings', values: parsed.value })
    } else warnings.push(`--settings could not be parsed: ${parsed.error}`)
  }

  const candidates: Array<{ name: SettingsLayerName; file: string }> = [
    { name: 'team', file: path.join(options.cwd, '.mod', 'settings.json') },
    { name: 'user', file: path.join(homeDir, '.mod', 'settings.json') },
    { name: 'project', file: path.join(options.cwd, 'settings.local.json') },
  ]
  for (const { name, file } of candidates) {
    if (!existsSync(file)) continue
    if ((name === 'team' || name === 'project') && options.workspaceTrusted !== true) {
      warnings.push(
        `Skipped ${file}: workspace is not trusted; run interactively or pass --trust-workspace.`,
      )
      continue
    }
    const parsed = await readSettingsFile(file)
    if (parsed.ok) {
      warnCredentialKeys(parsed.value, file)
      const unknown = unknownSettingsKeys(parsed.value)
      if (unknown.length > 0) {
        warnings.push(
          `${file} 包含未知配置字段：${unknown.join(', ')}。字段已忽略，请检查拼写或版本。`,
        )
      }
      layers.push({ name, source: file, values: parsed.value })
    } else warnings.push(`Skipped ${file}: ${parsed.error}`)
  }

  return { settings: mergeSettings(layers), layers, warnings }
}

/** 用户级配置的固定路径；凭证绝不写这里。 */
export function userSettingsPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.mod', 'settings.json')
}

/** 展示给用户的固定路径，不暴露真实 HOME。 */
export function displaySettingsPath(): string {
  return '~/.mod/settings.json'
}

/**
 * 写入用的补丁类型。
 *
 * 值为 `null` 表示**从文件里删掉这个键** —— 有些状态必须能被主动清掉：
 * 从一个 Azure 档案切到普通 OpenAI 端点时，残留的 `extraQuery.api-version`
 * 与 `api-key` 鉴权风格会静默送出错误请求。合并语义里 `undefined` 是"没提到"，
 * 不能兼任"删掉"，所以单独用一个 `null`。
 */
export type SettingsPatch = {
  [K in keyof SettingsInput]?: SettingsInput[K] | null
}

/**
 * 写入用户级 settings（首次引导 / 旧配置迁移用，不对外提供编辑入口）。
 *
 * 合并语义：对象递归合并、数组与标量整体替换、`null` 删除键、未知键保留 ——
 * 只补字段，不替用户重排或删掉别的配置。写入前用同一份 schema 校验，
 * 写坏文件比写不进去更难收拾。
 */
export async function saveUserSettings(
  patch: SettingsPatch,
  homeDir: string = os.homedir(),
): Promise<string> {
  const file = userSettingsPath(homeDir)
  let base: Record<string, unknown> = {}
  if (existsSync(file)) {
    const parsed = await readSettingsFile(file)
    if (!parsed.ok) throw new Error(`无法解析现有 ${file}：${parsed.error}`)
    base = { ...parsed.value }
  }

  const merged = deepMergeObjects(base, patch)
  const checked = SettingsSchema.safeParse(merged)
  if (!checked.success) {
    throw new Error(`写入 ${file} 前校验失败：${formatSettingsIssues(checked.error)}`)
  }

  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => undefined)
    await rename(tmp, file)
    await chmod(file, 0o600).catch(() => undefined)
    return file
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}

/**
 * 把迁移 / 首次引导产生的补丁合到已解析的配置上。
 *
 * 认 `model` / `provider` / `baseUrl` / `authRequired` 与三个传输字段：这些字段的
 * 补丁同时写盘，本次运行必须立刻看到同样的值，否则会出现"文件已改、进程还用旧值"。
 */
export function applyScalarSettingsPatch(base: Settings, patch: SettingsInput): Settings {
  const next: Settings = { ...base }
  if (patch.model !== undefined) next.model = patch.model
  if (patch.provider !== undefined) next.provider = patch.provider
  if (patch.baseUrl !== undefined) next.baseUrl = patch.baseUrl
  if (patch.authRequired !== undefined) next.authRequired = patch.authRequired
  if (patch.authStyle !== undefined) next.authStyle = patch.authStyle
  if (patch.extraHeaders !== undefined) next.extraHeaders = patch.extraHeaders
  if (patch.extraQuery !== undefined) next.extraQuery = patch.extraQuery
  return next
}

function deepMergeObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    // null 是显式删除：序列化进文件会变成合法但无意义的 null，所以从底座上摘掉
    if (value === null) {
      delete out[key]
      continue
    }
    const current = out[key]
    out[key] = isRecord(current) && isRecord(value) ? deepMergeObjects(current, value) : value
  }
  return out
}

/** 读单个配置文件；供迁移等需要"先看原文再合并"的场景使用。 */
export async function readSettingsFile(
  file: string,
): Promise<{ ok: true; value: SettingsInput } | { ok: false; error: string }> {
  try {
    const raw = await readFile(file, 'utf8')
    return parseSettingsJson(raw)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** `--settings` 既接受文件路径，也接受内联 JSON。 */
async function readSettingsInput(
  input: string,
): Promise<{ ok: true; value: SettingsInput } | { ok: false; error: string }> {
  const trimmed = input.trim()
  if (trimmed.startsWith('{')) return parseSettingsJson(trimmed)
  return readSettingsFile(trimmed)
}

function parseSettingsJson(
  raw: string,
): { ok: true; value: SettingsInput } | { ok: false; error: string } {
  try {
    const json: unknown = JSON.parse(raw)
    if (!isRecord(json)) return { ok: false, error: 'settings must be a JSON object' }
    /**
     * 逐层校验，坏层整层丢弃。
     *
     * 只做 JSON 语法检查、把 schema 校验留到 mergeSettings，会让一个类型写错的
     * 字段在启动时抛原始 zod 报错（还把整份配置一起带走）。逐层 `safeParse` 后
     * "跳过 + 说明哪一项不对"，与 warnings 的承诺一致；返回值仍用原始 JSON，
     * 避免 schema 默认值在这一层被注入、覆盖掉更低优先级层的真实配置。
     */
    const checked = SettingsSchema.safeParse(json)
    if (!checked.success) return { ok: false, error: formatSettingsIssues(checked.error) }
    return { ok: true, value: json }
  } catch {
    /**
     * 不回显 `err.message`：Node 的 JSON 解析错误会带一小段原文
     * （`Unexpected token ..., "sk-..." is not valid JSON`）。配置文件里
     * 误放过 Key 时，这条警告就会把它抄进终端。
     */
    return { ok: false, error: '不是合法的 JSON' }
  }
}

/** 把 zod 的 issues 压成一行：`baseUrl: 必须是 http(s) 地址`。 */
function formatSettingsIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
}
