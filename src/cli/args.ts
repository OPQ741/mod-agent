/**
 * 命令行参数与执行模块共用的小工具。
 *
 * 这里的函数必须保持无副作用、可单测：它们只做参数解析、路径与预算换算、错误分流，
 * 不碰 runtime。命令注册与 `execute*` 都从这里取，避免把同一段逻辑抄两遍。
 */

import os from 'node:os'
import path from 'node:path'
import type { Command } from 'commander'

import type { Settings } from '../config/settings'
import type { Budget } from '../shared/contracts'
import { AppError } from '../shared/errors'
import { isRecord, stringField } from '../shared/guards'
import { EXIT_ERROR } from '../runtime/driver'
import type { CliIo } from './io'
import { normalizeProviderId } from './provider'
import type { CliSession } from './session'

/** 根命令上的全局选项。子命令从 `program.opts()` 取同一份。 */
export interface GlobalOptions {
  print?: string
  outputFormat?: string
  mode?: string
  outputStyle?: string
  permissionMode?: string
  model?: string
  provider?: string
  baseUrl?: string
  settings?: string
  script?: string
  bare?: boolean
  cwd?: string
  resume?: string
  continue?: boolean
  worktree?: boolean
  trustWorkspace?: boolean
  noValidation?: boolean
  maxRounds?: string
  maxCost?: string
  /** `--no-stream` 时为 false；默认 true（provider 支持就流式）。 */
  stream?: boolean
  /** 交互模式下是否启用全屏 TUI；`--no-tui` 时为 false。 */
  tui?: boolean
  fullscreen?: boolean
  verbose?: boolean
}

/**
 * 解析子命令真正该用的工作区目录。
 *
 * commander 的一个坑：`-C` 声明在 program 上时，写 `mod doctor -C <dir>` 会**被子命令
 * 吞掉** —— 子命令的 options 里是空的，值跑到 `program.opts()` 里去了。
 * 于是 doctor/config 会一直诊断当前目录：看起来在查工作区 A，实际查的是 B，
 * 而输出里那行"工作区"还会让人误以为生效了。两处都取一遍才不会漏。
 */
export function resolveCwd(subOptions: unknown, program: Command, fallback: string): string {
  const own = isRecord(subOptions) ? stringField(subOptions, 'cwd') : undefined
  const global = program.opts<{ cwd?: string }>().cwd
  return own ?? global ?? fallback
}

/** 状态文件落在工作区外：不要把会话数据库写进用户的仓库。 */
export function defaultStateFile(
  _workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): string {
  const home = homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir()
  return path.join(home, '.mod', 'state.sqlite')
}

export async function findResumableTask(
  session: CliSession,
  workspaceRoot: string,
): Promise<string | undefined> {
  const tasks = await session.runtime.store.listTasks()
  const candidates = tasks
    .filter((task) => path.resolve(task.workspaceRoot) === path.resolve(workspaceRoot))
    .filter((task) => !['completed', 'failed', 'cancelled', 'expired'].includes(task.status))
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
  return candidates[0]?.id
}

export interface ModelOverrideInput {
  model?: string
  provider?: string
  baseUrl?: string
}

export type ModelOverrideResult = { ok: true; settings: Settings } | { ok: false; error: string }

/**
 * 命令行上的模型选择：`--model` / `--provider` / `--base-url`。
 *
 * 三者都只覆盖**本次进程**的生效值，不写回任何配置文件；想长期生效写进
 * `settings.json`（`model` / `provider` / `baseUrl`）。凭证绝不在这里出现，
 * 否则会进进程列表与 shell history（security.md §5）。
 */
export function applyModelOverrides(
  settings: Settings,
  overrides: ModelOverrideInput,
): ModelOverrideResult {
  let next = settings
  if (overrides.provider !== undefined) {
    const provider = normalizeProviderId(overrides.provider)
    if (!provider) {
      return {
        ok: false,
        error: `--provider 非法：${overrides.provider}（可选 anthropic | openai-compat）`,
      }
    }
    next = { ...next, provider }
  }
  if (overrides.baseUrl !== undefined) {
    const parsed = parseBaseUrl(overrides.baseUrl)
    if (!parsed.ok) return parsed
    next = { ...next, baseUrl: parsed.value }
  }
  if (overrides.model !== undefined) {
    const model = overrides.model.trim()
    if (model.length === 0) return { ok: false, error: '--model 不能为空' }
    next = { ...next, model }
  }
  return { ok: true, settings: next }
}

/** 端点只接受 http(s)：别的协议到不了任何模型服务，早点报错好过 30 秒超时。 */
function parseBaseUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, error: '--base-url 不能为空' }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/iu.exec(trimmed)?.[1]
  if (authority?.includes('@')) {
    return {
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials',
    }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    // 不回显原文：用户可能把 user:pass 拼在地址里，错误信息不该抄一遍
    return { ok: false, error: '--base-url 不是合法地址（需要 http(s) URL）' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '--base-url 必须是 http(s) 地址' }
  }
  if (url.username || url.password) {
    return {
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials',
    }
  }
  return { ok: true, value: trimmed.replace(/\/+$/, '') }
}

export function buildBudgetOverride(options: GlobalOptions): Partial<Budget> | undefined {
  const budget: Partial<Budget> = {}
  if (options.maxRounds !== undefined) {
    const parsed = Number(options.maxRounds)
    if (!Number.isFinite(parsed) || parsed <= 0)
      throw new Error(`--max-rounds 非法：${options.maxRounds}`)
    budget.maxRounds = Math.floor(parsed)
  }
  if (options.maxCost !== undefined) {
    const parsed = Number(options.maxCost)
    if (!Number.isFinite(parsed) || parsed < 0)
      throw new Error(`--max-cost 非法：${options.maxCost}`)
    budget.maxCostUsd = parsed
  }
  return Object.keys(budget).length > 0 ? budget : undefined
}

export function reportFailure(io: CliIo, err: unknown): number {
  const appError = err instanceof AppError ? err : undefined
  const message = err instanceof Error ? err.message : String(err)
  /**
   * 凭证缺失的 message 已经是完整的人读说明（含设置命令与自检入口），
   * 再套一层 `[失败] MODEL_AUTH_FAILED` 只会把它压成一行。
   */
  if (appError?.details?.reason === 'missing_model') {
    // 未指定模型同样是"还没开始"，整段说明直接给用户，不压成一行错误码
    io.err(`${message}\n`)
    return EXIT_ERROR
  }
  if (
    appError?.code === 'MODEL_AUTH_FAILED' &&
    appError.details?.reason === 'missing_credentials'
  ) {
    io.err(`${message}\n`)
    return EXIT_ERROR
  }
  if (appError?.code === 'MODEL_AUTH_FAILED') {
    io.err(`[失败] ${appError.code} ${message}\n`)
    io.err('提示：运行 /doctor 查看当前后端与凭证状态；401/403 通常是 Key 无效、过期或无权限。\n')
    return EXIT_ERROR
  }
  io.err(`[失败]${appError ? ` ${appError.code}` : ''} ${message}\n`)
  return EXIT_ERROR
}

export function isCommanderError(err: unknown): err is { exitCode: number; code: string } {
  return (
    typeof err === 'object' && err !== null && 'exitCode' in err && typeof err.exitCode === 'number'
  )
}

/**
 * 版本号由构建期注入（`scripts/build.mjs` 读 `package.json` 的 version）。
 *
 * 不保留"运行时按 `import.meta.url` 找 package.json"的写法：打包后入口可能被挪到
 * `dist/cli/` 之外的层级，相对路径会指向不存在的位置，而失败又是静默降级成
 * `0.0.0-dev`，等于版本号悄悄错掉。未注入时（vitest 之外的裸跑）退回占位值。
 */
declare const __MOD_AGENT_VERSION__: string

export function readVersion(): string {
  return typeof __MOD_AGENT_VERSION__ === 'string' && __MOD_AGENT_VERSION__ !== ''
    ? __MOD_AGENT_VERSION__
    : '0.0.0-dev'
}
