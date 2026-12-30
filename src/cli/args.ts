/**
 * 命令行参数与执行模块共用的小工具。
 *
 * 这里的函数保持无副作用、可单测：只做参数解析、路径与预算换算、错误分流，不碰 runtime。
 * 命令注册与 `execute*` 共用。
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
import { readAgentVersion } from '../shared/version'
import { createPalette, detectColorSupport } from './ui/shared/color'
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
  /** 交互模式下是否启用 TUI；`--no-tui` 时为 false。 */
  tui?: boolean
  /** 兼容旧参数：全屏 TUI 现在就是默认交互界面。 */
  fullscreen?: boolean
  /** 显式退回保留终端滚动历史的滚动模式（`--scrollback`）。 */
  scrollback?: boolean
  /** 终端配色主题：default | high-contrast | mono。 */
  theme?: string
  /** 强制 ASCII 符号与纯文本链接（`--ascii`）。 */
  ascii?: boolean
  verbose?: boolean
}

/**
 * 解析子命令实际使用的工作区目录。
 *
 * commander 的行为：`-C` 声明在 program 上时，`mod doctor -C <dir>` 的值会出现在
 * `program.opts()` 而不是子命令的 options 里，所以两处都要取。
 */
export function resolveCwd(subOptions: unknown, program: Command, fallback: string): string {
  const own = isRecord(subOptions) ? stringField(subOptions, 'cwd') : undefined
  const global = program.opts<{ cwd?: string }>().cwd
  return own ?? global ?? fallback
}

/** 状态文件放在工作区外，避免把会话数据库写进用户仓库。 */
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

interface ModelOverrideInput {
  model?: string
  provider?: string
  baseUrl?: string
}

type ModelOverrideResult = { ok: true; settings: Settings } | { ok: false; error: string }

/**
 * 命令行上的模型选择：`--model` / `--provider` / `--base-url`。
 *
 * 三者只覆盖本次进程的值，不写回配置文件；长期生效写进 `settings.json`。
 * 凭证不走命令行，避免进入进程列表与 shell history（security.md §5）。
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

/** 端点只接受 http(s)，其他协议直接报错，不等超时。 */
function parseBaseUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, error: '--base-url 不能为空' }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/iu.exec(trimmed)?.[1]
  if (authority?.includes('@')) {
    return {
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials.json',
    }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    // 不回显原文，地址里可能带 user:pass
    return { ok: false, error: '--base-url 不是合法地址（需要 http(s) URL）' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '--base-url 必须是 http(s) 地址' }
  }
  if (url.username || url.password) {
    return {
      ok: false,
      error: '--base-url 不要内嵌用户名/密码：凭证只放环境变量或 ~/.mod/credentials.json',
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
  const palette = createPalette(detectColorSupport(io))
  const tag = palette.error('[失败]')
  /**
   * 凭证缺失的 message 本身就是完整说明（含设置命令与自检入口），不再套错误码前缀。
   */
  if (appError?.details?.reason === 'missing_model') {
    // 未指定模型时同样直接输出完整说明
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
    io.err(`${tag} ${palette.accent(appError.code)} ${message}\n`)
    io.err(
      palette.dim('提示：运行 /doctor 查看当前后端与凭证状态；401/403 通常是 Key 无效或无权限。\n'),
    )
    return EXIT_ERROR
  }
  io.err(`${tag}${appError ? ` ${palette.accent(appError.code)}` : ''} ${message}\n`)
  return EXIT_ERROR
}

export function isCommanderError(err: unknown): err is { exitCode: number; code: string } {
  return (
    typeof err === 'object' && err !== null && 'exitCode' in err && typeof err.exitCode === 'number'
  )
}

/**
 * 版本号由构建期注入（`scripts/build.mjs` 读 `package.json` 的 version），
 * 读取逻辑统一在 `shared/version.ts`（运行时指纹 `task.environment` 也用它）。
 */
export function readVersion(): string {
  return readAgentVersion()
}
