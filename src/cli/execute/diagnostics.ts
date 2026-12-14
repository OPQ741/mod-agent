/**
 * `mod trust` / `mod doctor` / `mod config *` 的执行体。
 *
 * 命令注册在 `../commands/trust.ts` 与 `../commands/config.ts`；这里只负责诊断与配置
 * 读取。`doctor` 与正式运行共用同一个状态库路径，否则报告说的不是"真正会用的存储"。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'

import { loadSettings } from '../../config/settings'
import { EXIT_BLOCKED, EXIT_ERROR, EXIT_OK } from '../../runtime/driver'
import type { CliIo } from '../io'
import { formatDoctorReport, formatSandboxUnavailableReport } from '../doctor'
import { CliSession } from '../session'
import { applyWorkspaceSandboxPolicy } from '../../sandbox/index'
import { AppError } from '../../shared/errors'
import { resolveWorkspaceTrust } from '../approval'
import { resolveProvider } from '../provider'
import { resolveContextWindowTokens, resolveModelProfile } from '../../model/catalog'
import { loadModelProfiles } from '../../model/profiles'
import { loadCredentials } from '../credentials'
import { TrustStore } from '../../mcp/trust'
import { applyModelOverrides, defaultStateFile } from '../args'

export async function executeWorkspaceTrust(input: {
  io: CliIo
  cwd: string
  homeDir?: string
  action: 'trust' | 'untrust'
  yes: boolean
}): Promise<number> {
  const { io } = input
  const store = new TrustStore(input.homeDir)

  try {
    const canonical = await fs.realpath(path.resolve(input.cwd))
    if (input.action === 'trust' && !input.yes) {
      if (!io.isTty) {
        io.err('非交互环境下请显式运行 mod trust --yes。\n')
        return EXIT_BLOCKED
      }
      const answer = await io.ask(
        '信任工作区 ' +
          canonical +
          '？这将允许加载其中的团队/项目设置；MCP Server 仍需单独确认。[y/N] ',
      )
      if (answer === null || !/^(y|yes)$/i.test(answer.trim())) {
        io.err('未修改工作区信任状态。\n')
        return EXIT_BLOCKED
      }
    }

    if (input.action === 'trust') {
      const alreadyTrusted = await store.isWorkspaceTrusted(canonical)
      if (!alreadyTrusted) await store.trustWorkspace(canonical)
      io.out(
        alreadyTrusted
          ? '工作区已处于信任状态：' + canonical + '\n'
          : '已信任工作区：' + canonical + '\n',
      )
      return EXIT_OK
    }

    await store.revokeWorkspace(canonical)
    io.out('已撤销工作区信任，并清除该工作区的 MCP Server 信任记录：' + canonical + '\n')
    return EXIT_OK
  } catch (error) {
    io.err(
      '[工作区信任] 操作失败：' + (error instanceof Error ? error.message : String(error)) + '\n',
    )
    return EXIT_ERROR
  }
}

export async function executeDoctor(input: {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  cliSettings?: string
  model?: string
  provider?: string
  baseUrl?: string
  homeDir?: string
  trustWorkspace?: boolean
  asJson: boolean
}): Promise<number> {
  const { io, env } = input
  const workspaceRoot = path.resolve(input.cwd)
  const workspaceTrusted = await resolveWorkspaceTrust(io, {
    workspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: input.trustWorkspace === true,
  })
  const loaded = await loadSettings({
    cwd: workspaceRoot,
    workspaceTrusted,
    ...(input.cliSettings ? { cliSettings: input.cliSettings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  /**
   * 全局的 `--model` / `--provider` / `--base-url` 在诊断命令上同样生效：
   * 用户排查"我传的参数到底有没有被读到"时，`doctor` 就是那个答案。
   */
  const overrides = applyModelOverrides(loaded.settings, {
    ...(input.model ? { model: input.model } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
  })
  if (!overrides.ok) {
    io.err(`${overrides.error}\n`)
    return EXIT_ERROR
  }
  const settings = applyWorkspaceSandboxPolicy(overrides.settings, workspaceTrusted)
  // doctor 只诊断，不真的去调模型：给一个不带凭证的 provider，避免误触发网络请求
  const resolution = await resolveProvider({
    settings,
    env,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  let session: CliSession | undefined
  try {
    session = await CliSession.open({
      workspaceRoot,
      settings,
      provider: resolution.provider,
      providerAuth: resolution,
      env,
      io,
      format: 'text',
      // doctor 要报告**真实**会用到的存储，所以指向与正式运行同一个状态文件
      sqliteFile: defaultStateFile(workspaceRoot, env, input.homeDir),
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    })
  } catch (error) {
    /**
     * `requireIsolation=true` + Docker 不可用时，Runtime 构造会 fail-closed 抛错。
     * 但"沙箱起不来"恰恰是用户跑 doctor 的理由，所以这里转成一份不依赖后端的诊断，
     * 而不是把同一句话再抛一遍让用户自己去猜。
     */
    if (error instanceof AppError && error.code === 'SANDBOX_UNAVAILABLE') {
      if (input.asJson) {
        io.out(
          `${JSON.stringify(
            {
              workspaceRoot,
              error: { code: error.code, message: error.message },
              sandbox: {
                backend: 'unavailable',
                requireIsolation: settings.sandbox.requireIsolation,
              },
            },
            null,
            2,
          )}\n`,
        )
      } else {
        io.out(
          formatSandboxUnavailableReport({
            workspaceRoot,
            node: process.version,
            platform: process.platform,
            settings,
            message: error.message,
          }),
        )
      }
      return EXIT_ERROR
    }
    throw error
  }
  // 上面的 catch 分支全部 return / throw，走到这里必然已开出会话；这道判断只为类型收窄。
  if (!session) return EXIT_ERROR
  try {
    const report = await session.doctor()
    const credentials = {
      provider: resolution.id,
      credentialsPresent: resolution.credentialsPresent,
      authRequired: resolution.authRequired,
      credentialSaved: Boolean(
        resolution.credentialSource && resolution.credentialSource !== 'none',
      ),
      credentialSource: resolution.credentialSource,
      credentialEnv: resolution.credentialEnv,
      baseUrl: resolution.baseUrl,
      notes: resolution.notes,
    }
    if (input.asJson) {
      /**
       * 实际生效的窗口与单价：压缩阈值与预算门禁都按这两个值算。
       * doctor 必须把"用的是配置还是画像"说清楚，否则用户看到 128k 的模型
       * 却以为还在按 200k 压缩，就无从判断该不该改配置。
       */
      const profile = resolveModelProfile(settings.model)
      const contextWindowTokens = resolveContextWindowTokens(
        settings.limits.contextWindowTokens,
        settings.model,
      )
      const pricing = settings.pricing ?? profile.pricing
      const model = {
        name: settings.model ?? '(provider default)',
        contextWindowTokens,
        windowSource: settings.limits.contextWindowTokens ? 'settings' : `profile:${profile.id}`,
        pricing,
        pricingSource: settings.pricing ? 'settings' : `profile:${profile.id}`,
      }
      io.out(
        `${JSON.stringify({ ...report, credentials, model, warnings: loaded.warnings }, null, 2)}\n`,
      )
    } else {
      io.out(formatDoctorReport(report, resolution, settings, loaded.warnings))
    }
    return EXIT_OK
  } finally {
    await session.close()
  }
}

export async function executeConfig(input: {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  cliSettings?: string
  model?: string
  provider?: string
  baseUrl?: string
  homeDir?: string
  trustWorkspace?: boolean
  asJson: boolean
}): Promise<number> {
  const workspaceRoot = path.resolve(input.cwd)
  const workspaceTrusted = await resolveWorkspaceTrust(input.io, {
    workspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: input.trustWorkspace === true,
  })
  const loaded = await loadSettings({
    cwd: workspaceRoot,
    workspaceTrusted,
    ...(input.cliSettings ? { cliSettings: input.cliSettings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  /** 全局覆盖项同样体现在 `config show`：它展示的是"这次运行真正会用的值"。 */
  const overrides = applyModelOverrides(loaded.settings, {
    ...(input.model ? { model: input.model } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
  })
  if (!overrides.ok) {
    input.io.err(`${overrides.error}\n`)
    return EXIT_ERROR
  }
  const settings = overrides.settings
  if (input.asJson) {
    /**
     * 分层只输出"名字 + 来源"，**不带每层原始 values**。
     *
     * values 是文件原文：用户误把 apiKey / MCP args 里的 token 写进配置时，
     * 这里会把它们原样抄进 stdout（进而进日志、截图、issue）。生效值已经在
     * `settings` 里给出，且那是经过 schema 收敛、不含凭证字段的结果。
     */
    input.io.out(
      `${JSON.stringify(
        {
          settings,
          layers: loaded.layers.map((layer) => ({ name: layer.name, source: layer.source })),
          warnings: loaded.warnings,
        },
        null,
        2,
      )}\n`,
    )
  } else {
    input.io.out('生效分层（优先级从高到低）：\n')
    for (const layer of loaded.layers) input.io.out(`  ${layer.name.padEnd(8)} ${layer.source}\n`)
    if (loaded.layers.length === 0) input.io.out('  （没有找到任何配置层，全部使用默认值）\n')
    input.io.out('\n生效值：\n')
    input.io.out(`${JSON.stringify(settings, null, 2)}\n`)
    for (const warning of loaded.warnings) input.io.err(`[配置] ${warning}\n`)
  }
  return EXIT_OK
}

/**
 * `mod config validate`：校验当前可见配置层并报告字段错误。
 *
 * 这是原来写在命令注册里的内联逻辑，搬出来才能让 `commands/config.ts` 只做参数接线。
 */
export async function executeConfigValidate(input: {
  io: CliIo
  cwd: string
  cliSettings?: string
  homeDir?: string
  trustWorkspace?: boolean
}): Promise<number> {
  const { io } = input
  const workspaceRoot = path.resolve(input.cwd)
  const trusted = await resolveWorkspaceTrust(io, {
    workspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: input.trustWorkspace === true,
  })
  try {
    const loaded = await loadSettings({
      cwd: workspaceRoot,
      workspaceTrusted: trusted,
      ...(input.cliSettings ? { cliSettings: input.cliSettings } : {}),
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    })
    const modelProfiles = await loadModelProfiles(input.homeDir)
    const credentials = await loadCredentials(input.homeDir)
    if (credentials.error) throw new Error('凭证文件校验失败：' + credentials.error)
    io.out('模型档案：通过（' + modelProfiles.profiles.length + ' 个）\n')
    io.out('凭证文件：通过\n')
    for (const warning of loaded.warnings) io.err(`[配置] ${warning}\n`)
    if (loaded.warnings.length > 0) {
      io.err(`配置校验未通过：发现 ${loaded.warnings.length} 条警告或未验证配置层。\n`)
      io.out('请修复配置问题；若项目配置因工作区未信任而跳过，请先显式信任工作区后重新运行。\n')
      return EXIT_ERROR
    }
    io.out(`配置校验通过：已加载 ${loaded.layers.length} 个配置层。\n`)
    return EXIT_OK
  } catch (error) {
    io.err(`配置校验失败：${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT_ERROR
  }
}

/** `mod config path`：只打印固定路径，不读文件，也不校验。 */
export function executeConfigPath(io: CliIo): number {
  io.out('settings     ~/.mod/settings.json\n')
  io.out('models       ~/.mod/models.json\n')
  io.out('credentials  ~/.mod/credentials（仅 API Key）\n')
  io.out('state        ~/.mod/state.sqlite\n')
  return EXIT_OK
}
