/**
 * 分层配置（ADR-9 / security.md §4.1）。
 *
 * 层级（高 → 低）：
 *   托管策略(managed) > 命令行 --settings > 团队 .mod/settings.json
 *   > 用户 ~/.mod/settings.json > 项目 settings.local.json
 *
 * 合并语义按键类型区分：
 * - 数组类（`permissions.allow` / `permissions.deny` / `permissions.ask` /
 *   `excludeDirs` / `mcpPresets` / `mcpServers` 键集合）跨层取并集；
 * - 标量类（`model` / `permissionMode` / `mode`）由最具体的一层替换。
 *
 * 权限规则不能按"更具体的赢"处理，否则团队级 deny 会被个人级精确 allow 覆盖。
 */

import { z } from 'zod'
import { OutputStyleSchema, UiThemeSchema } from '../shared/contracts'
import { errnoCode, isRecord } from '../shared/guards'
import {
  ModelProfileIdSchema,
  ModelProfilesSchema,
  profileAuthRequired,
  profileAuthStyle,
  profileBaseUrl,
  type ModelProfile,
  type ModelProfileInput,
  type ModelProfiles,
} from '../shared/model-profiles'
import { HttpUrlSchema } from '../shared/url'
import { TransportFields } from '../shared/transport'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/* ------------------------------------------------------------------ *
 * Schema
 * ------------------------------------------------------------------ */

const PermissionRuleSchema = z.string().min(1)

/**
 * 端点 URL 校验定义在 shared/url.ts，model 的 credentials / profiles 共用，
 * 避免 model 反向依赖 config。这里 re-export 给既有调用点。
 */
export { HttpUrlSchema }

/**
 * 把用户输入的 provider 名归一化成内置后端 id。
 * `--provider`、环境变量和 settings 共用这一处，保证三个入口的识别结果一致。
 */
export function normalizeProviderId(input: string): 'anthropic' | 'openai-compat' | undefined {
  const normalized = input.trim().toLowerCase()
  if (normalized.length === 0) return undefined
  if (normalized.startsWith('anthropic') || normalized === 'claude') return 'anthropic'
  if (normalized.startsWith('openai') || normalized === 'compat') return 'openai-compat'
  return undefined
}

/** settings 里 `provider` 的合法取值提示。 */
export const PROVIDER_CHOICES = 'anthropic | openai-compat'

/**
 * 外部 MCP server 声明。
 *
 * 单独导出，settings 与插件 bundle（`src/plugins/manifest.ts`）共用同一份 schema。
 */
const McpServerConfigSchema = z.union([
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
      url: z.url(),
      headers: z.record(z.string(), z.string()).default({}),
      /** 明确允许连接 loopback / 私网 / 链路本地地址；默认拒绝。 */
      allowPrivateNetwork: z.boolean().default(false),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .strict(),
])

export const McpServersSchema = z.record(z.string(), McpServerConfigSchema)

/** 工作区信任与 MCP 启动指纹（存放在用户级 settings.json 的 `trust` 字段）。 */
const TrustEntrySchema = z
  .object({
    workspaceRoot: z.string().min(1),
    serverName: z.string().min(1),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
  })
  .strict()

const TrustSchema = z
  .object({
    workspaces: z.array(z.string().min(1)).default([]),
    entries: z.array(TrustEntrySchema).default([]),
  })
  .strict()

export const SettingsSchema = z.object({
  /**
   * 模型 id，必填（可用 `--model` / `/model` 覆盖）。
   *
   * 后端没有默认模型，漏配时主循环只能发 "default"，网关会回 404。
   * trim 用来去掉复制粘贴带入的首尾空格。
   */
  model: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  baseUrl: HttpUrlSchema.optional(),
  /** Hosted OpenAI-compatible endpoints may require auth; local Ollama/vLLM can opt out. */
  authRequired: z.boolean().optional(),
  /** 当前启用的模型档案 ID；生效时覆盖上面的连接字段，切换只需改这一个值。 */
  activeProfile: ModelProfileIdSchema.optional(),
  /**
   * 传输层：鉴权风格、附加头、附加 query（来自 `mod models use` 或手写）。
   * 与 `profiles.ts` 共用 shared/transport.ts 的定义。
   */
  ...TransportFields,
  /** overview.md §1.2 任务模式。 */
  mode: z.enum(['ask', 'plan', 'edit', 'autopilot']).optional(),
  /** 表达风格；与任务模式、权限档位互不影响。 */
  outputStyle: OutputStyleSchema.default('default'),
  /** 终端配色主题；`--theme` 可在本次进程覆盖。 */
  ui: z
    .object({
      theme: UiThemeSchema.default('default'),
    })
    .strict()
    .prefault({}),
  /** security.md §4.2 权限档位。 */
  permissionMode: z
    .enum(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'])
    .optional(),
  /**
   * 是否为任务开独立 git worktree，默认 `false`。
   *
   * 开启后在仓库兄弟目录 `.mod-worktrees/` 下创建检出，会话与工具以它为工作区根，
   * 主检出不受改动影响。要求当前目录在 Git 仓库内，否则报错。
   */
  worktree: z.boolean().optional(),
  /**
   * 外部 MCP server（stdio 或 Streamable HTTP）。
   *
   * 连接失败不阻塞启动，runtime 记录诊断并跳过该 server，可在 `doctor` 中查看。
   * 工具默认按 `external_side_effect` 处理，`bypassPermissions` 下也需要显式放行。
   */
  mcpServers: McpServersSchema.prefault({}),
  /**
   * 内置 MCP 预设。可选项见 `src/mcp/presets.ts`：
   * `browser`（Playwright MCP，本机 npx 启动）与 `github`（GitHub 远程 MCP）。
   * `mcpServers` 中的同名 server 优先，预设只补默认项。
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
  /** 命令执行相关阈值，集中在此定义（tools-and-extensions.md §2.5）。 */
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
       * 不设默认值，以便区分"未配置"和"配成了某个值"；未配置时由
       * `resolveContextWindowTokens()` 按模型名解析（见 `model/catalog.ts`）。
       */
      contextWindowTokens: z.number().int().positive().optional(),
      /**
       * 变更范围守卫。两项都无默认值，显式配置才启用，避免误伤正常的大重构。
       * 达到上限后任务失败并给出诊断。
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
       * 要求真正的 OS / 容器隔离，默认 false。
       * 开启后必须同时启用 Docker 沙箱；Docker 不可用或要回退到宿主 Git 轻档时拒绝运行。
       * 不可信仓库可在用户级 / managed 配置中开启。
       */
      requireIsolation: z.boolean().default(false),
      /**
       * 要求 Docker daemon 运行在 rootless 模式，需同时开启 requireIsolation，默认 false。
       */
      requireRootless: z.boolean().default(false),
      /**
       * 对未显式信任的工作区强制 Docker 隔离；Docker 不可用时拒绝运行。
       */
      requireIsolationForUntrustedWorkspace: z.boolean().default(false),
      failIfUnavailable: z.boolean().default(true),
      allowedDomains: z.array(z.string()).default([]),
      deniedDomains: z.array(z.string()).default([]),
      networkMode: z.enum(['full', 'limited']).default('limited'),
      /**
       * 容器镜像覆盖。省略时按项目清单探测（`src/sandbox/image.ts`），
       * 探测不到用 `node:26-alpine`。
       */
      image: z.string().optional(),
      /**
       * 容器 CPU 上限（`docker run --cpus`），默认 1。
       * CI / 大仓库上并行构建、测试可按机器上调。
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
         * Docker 里 `--memory 0` 表示不限制，而这个键的含义是设置上限，所以拒绝零值。
         */
        .refine((value) => Number.parseInt(value, 10) > 0, {
          message: 'memory must be greater than zero',
        })
        .optional(),
      /**
       * 容器内进程数上限（`docker run --pids-limit`），默认 256。
       * 重型工具链（TypeScript + 并行测试）可上调。
       */
      pidsLimit: z.number().int().positive().max(100_000).optional(),
    })
    .strict()
    .prefault({}),
  /**
   * 费用估算用的单价（每百万 token），覆盖模型画像里的参考价。
   * 用代理、协议价或自建端点时按实际价格配置，`costUsd` 与预算门禁都按它计算。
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
   * 检索排序偏好。`repo.search_text` 先按目录分档、再按命中数排，列在前面的目录
   * 优先，未列出的排在最后。默认空数组，即纯按命中数排序。
   *
   * 不硬编码 `src/`：文档型仓库与 monorepo 子包的目录差异大，由仓库自己声明
   * （依据见 tech-stack.md §P1 的 T3.0 基线）。数组有序，按层替换，不取并集。
   */
  search: z
    .object({
      priorityDirs: z.array(z.string()).default([]),
    })
    .strict()
    .prefault({}),
  excludeDirs: z
    .array(z.string())
    .default(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.nuxt', 'out']),
  /** 环境变量白名单补充项。 */
  envAllowlist: z.array(z.string()).default([]),
  /**
   * 可复用的模型连接档案（用户级；对象键即档案 ID 与凭证槽位，
   * API Key 存 `~/.mod/credentials.json`）。
   */
  profiles: ModelProfilesSchema.default({}),
  /** 工作区信任与 MCP 启动指纹（仅用户级 settings.json 生效）。 */
  trust: TrustSchema.optional(),
})
export type Settings = z.infer<typeof SettingsSchema>
export type SettingsInput = z.input<typeof SettingsSchema>

/* ------------------------------------------------------------------ *
 * 默认值
 * ------------------------------------------------------------------ */

/**
 * 默认值从 schema 派生，避免两处手写漂移；只有 schema 里声明为 `.optional()`
 * 又需要运行期默认值的四个顶层字段在这里单独补上。
 */
export const DEFAULT_SETTINGS: Settings = {
  ...SettingsSchema.parse({}),
  mode: 'plan',
  permissionMode: 'default',
  // 默认关闭，由用户显式开启
  worktree: false,
  respectGitignore: true,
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

type SettingsLayerName = 'managed' | 'cli' | 'team' | 'user' | 'project'

export interface SettingsLayer {
  name: SettingsLayerName
  /** 该层的来源路径或说明，用于审计与错误提示。 */
  source: string
  values: SettingsInput
}

/** 层级优先级：越靠前越具体（数值越小优先级越高）。 */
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

    // 标量：取优先级最高的层（ordered 已排序）
    const winner = values[0]
    if (winner === undefined) continue
    if (isRecord(winner.value)) {
      // 嵌套对象：递归一层，继续按标量/数组语义合并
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

interface LoadSettingsOptions {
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
 * settings 里不应出现凭证。
 *
 * SettingsSchema 会静默丢弃未知字段，写进 settings 的 key 既不报错也不生效，
 * 直到请求 401 才暴露，所以这里显式警告，提示改用环境变量或 `~/.mod/credentials.json`。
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
 * managed 层解析失败时拒绝启动，不当作没有策略继续运行。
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
      `${source} 里出现疑似凭证字段 ${suspicious.join(', ')}：配置层不读取凭证，key 请改用环境变量或 ~/.mod/credentials.json`,
    )
  }

  /**
   * provider 写错（如 `authropic`）此前只在运行时静默回退到按模型名推断，
   * 用户看不到来源文件与合法取值。这里按层校验，`mod config validate` 也会因此失败。
   */
  const warnInvalidProvider = (values: SettingsInput, source: string): void => {
    if (!isRecord(values)) return
    const provider = values.provider
    if (typeof provider !== 'string' || provider.trim().length === 0) return
    if (normalizeProviderId(provider)) return
    warnings.push(
      `${source} 的 provider "${provider}" 无效，可选值为 ${PROVIDER_CHOICES}；` +
        '当前会按模型名推断后端，请修改该文件。',
    )
  }

  const managedPath = process.env.MOD_AGENT_MANAGED_SETTINGS
  if (managedPath) {
    const parsed = await readSettingsFile(managedPath)
    if (parsed.ok) {
      warnCredentialKeys(parsed.value, managedPath)
      warnInvalidProvider(parsed.value, managedPath)
      layers.push({ name: 'managed', source: managedPath, values: parsed.value })
    } else {
      // managed 解析失败直接拒绝启动
      throw new Error(
        `Managed settings could not be parsed (${managedPath}): ${parsed.error}. Refusing to start.`,
      )
    }
  }

  if (options.cliSettings) {
    const parsed = await readSettingsInput(options.cliSettings)
    if (parsed.ok) {
      warnCredentialKeys(parsed.value, '--settings')
      warnInvalidProvider(parsed.value, '--settings')
      const unknown = unknownSettingsKeys(parsed.value)
      if (unknown.length > 0) {
        warnings.push(
          `--settings 包含未知配置字段：${unknown.join(', ')}。字段已忽略，请检查拼写或版本。`,
        )
      }
      layers.push({ name: 'cli', source: '--settings', values: parsed.value })
    } else warnings.push(`--settings could not be parsed: ${parsed.error}`)
  }

  const candidates: { name: SettingsLayerName; file: string }[] = [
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
      warnInvalidProvider(parsed.value, file)
      const unknown = unknownSettingsKeys(parsed.value)
      if (unknown.length > 0) {
        warnings.push(
          `${file} 包含未知配置字段：${unknown.join(', ')}。字段已忽略，请检查拼写或版本。`,
        )
      }
      layers.push({ name, source: file, values: parsed.value })
    } else warnings.push(`Skipped ${file}: ${parsed.error}`)
  }

  const merged = mergeSettings(layers)
  const active = resolveActiveProfileSettings(merged)
  if (active.missingProfile) {
    const available = Object.keys(merged.profiles)
    warnings.push(
      `${displaySettingsPath()} 的 activeProfile "${active.missingProfile}" 不在 profiles 中` +
        (available.length > 0 ? `（可选：${available.join(', ')}）` : '（当前没有任何档案）') +
        '；请运行 mod models use <id> 或修改该字段。',
    )
  }
  return { settings: active.settings, layers, warnings }
}

/**
 * 把某个档案的字段套到 settings 上（返回新对象，不落盘）。
 *
 * 连接字段全部以档案为准：档案未声明的附加头 / query / 窗口 / 价格会被清掉，
 * 避免从 Azure 档案切到普通端点时残留 `api-version`。
 */
export function applyProfileToSettings(base: Settings, profile: ModelProfile): Settings {
  const next: Settings = {
    ...base,
    provider: profile.provider,
    model: profile.model,
    baseUrl: profileBaseUrl(profile),
    authRequired: profileAuthRequired(profile),
    authStyle: profileAuthStyle(profile),
    limits: { ...base.limits },
  }
  if (profile.extraHeaders) next.extraHeaders = profile.extraHeaders
  else delete next.extraHeaders
  if (profile.extraQuery) next.extraQuery = profile.extraQuery
  else delete next.extraQuery
  if (profile.pricing) next.pricing = profile.pricing
  else delete next.pricing
  if (profile.contextWindowTokens !== undefined) {
    next.limits.contextWindowTokens = profile.contextWindowTokens
  } else {
    delete next.limits.contextWindowTokens
  }
  return next
}

/** 按 `activeProfile` 计算生效配置；指针指向不存在的档案时保持原样并报告缺失。 */
export function resolveActiveProfileSettings(settings: Settings): {
  settings: Settings
  missingProfile?: string
} {
  if (!settings.activeProfile) return { settings }
  const profile = settings.profiles[settings.activeProfile]
  if (!profile) return { settings, missingProfile: settings.activeProfile }
  return { settings: applyProfileToSettings(settings, profile) }
}

/**
 * 写入用户级 settings.json 的模型档案对象（对象键为档案 ID），保留其它配置。
 */
export async function saveModelProfiles(
  profiles: Record<string, ModelProfileInput>,
  homeDir: string = os.homedir(),
): Promise<string> {
  const checked = ModelProfilesSchema.parse(profiles)
  return saveUserSettings({ profiles: checked }, homeDir)
}

/**
 * `mod models use` / `/models use` 的落盘补丁：
 * 只记录指针，并清掉顶层重复的连接字段，保证 settings.json 里只有一份配置。
 */
export function activeProfileSettingsPatch(id: string): SettingsPatch {
  return {
    activeProfile: id,
    model: null,
    provider: null,
    baseUrl: null,
    authRequired: null,
    authStyle: null,
    extraHeaders: null,
    extraQuery: null,
    pricing: null,
    limits: { contextWindowTokens: null },
  }
}

/** 用户级配置的固定路径，凭证不写在这里。 */
export function userSettingsPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.mod', 'settings.json')
}

/** 展示给用户的固定路径，不暴露真实 HOME。 */
export function displaySettingsPath(): string {
  return '~/.mod/settings.json'
}

/**
 * 读取用户 settings.json 里的模型档案（`profiles` 对象）与当前启用的档案指针。
 * 文件不存在视为还没有档案；JSON 损坏或 schema 不合法时明确报错，不静默退回空对象。
 */
export async function loadModelProfiles(homeDir: string = os.homedir()): Promise<{
  profiles: ModelProfiles
  activeProfile?: string
}> {
  const file = userSettingsPath(homeDir)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { profiles: {} }
    throw new Error(
      `无法读取模型配置 ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new Error(`模型配置 ${file} 不是合法 JSON；请备份后修复`)
  }
  if (!isRecord(json)) throw new Error(`模型配置 ${file} 必须是 JSON 对象`)
  const parsed = ModelProfilesSchema.safeParse(json.profiles ?? {})
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new Error(`模型配置 ${file} 校验失败：${detail}`)
  }
  const active = typeof json.activeProfile === 'string' ? json.activeProfile : undefined
  return {
    profiles: parsed.data,
    ...(active !== undefined ? { activeProfile: active } : {}),
  }
}

/**
 * 写入用的补丁类型（支持嵌套对象局部更新）。
 *
 * 值为 `null` 表示从文件里删掉这个键。合并语义里 `undefined` 表示"没提到"，
 * 所以删除单独用 `null`。
 */
type NullablePatch<T> = T extends readonly unknown[]
  ? T | null
  : T extends Record<string, unknown>
    ? { [K in keyof T]?: NullablePatch<T[K]> | null }
    : T | null

type SettingsPatch = NullablePatch<SettingsInput>

/**
 * 写入用户级 settings（首次引导用，不对外提供编辑入口）。
 *
 * 合并语义：对象递归合并，数组与标量整体替换，`null` 删除键，未知键保留。
 * 写入前用同一份 schema 校验。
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
 * 处理 `model` / `provider` / `baseUrl` / `authRequired` 与三个传输字段：
 * 这些补丁同时写盘，本次运行要立刻使用相同的值。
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
  topLevel = true,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    // null 表示显式删除，从底座上摘掉，不写入文件
    if (value === null) {
      delete out[key]
      continue
    }
    const current = out[key]
    // profiles 是整份映射：删除某个档案 / 去掉档案里的字段必须整体替换，
    // 否则递归合并会把旧条目或旧字段又留下来。
    if (topLevel && key === 'profiles') {
      out[key] = value
      continue
    }
    if (isRecord(value)) {
      const mergedChild = deepMergeObjects(isRecord(current) ? current : {}, value, false)
      if (Object.keys(mergedChild).length > 0) out[key] = mergedChild
      else delete out[key]
    } else {
      out[key] = value
    }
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
     * 返回值仍用原始 JSON，避免 schema 默认值在这一层注入，覆盖低优先级层的配置。
     * 校验失败时整层丢弃，并说明哪一项不对。
     */
    const checked = SettingsSchema.safeParse(json)
    if (!checked.success) return { ok: false, error: formatSettingsIssues(checked.error) }
    return { ok: true, value: json }
  } catch {
    /**
     * 不回显 `err.message`：Node 的 JSON 解析错误带一小段原文，
     * 配置文件里误放 key 时会被抄进终端。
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
