/**
 * `mod trust` / `mod doctor` / `mod config *` 的执行体。
 *
 * 命令注册在 `../commands/trust.ts` 与 `../commands/config.ts`，这里只负责诊断与
 * 配置读取。`doctor` 与正式运行共用同一个状态库路径。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'

import { loadModelProfiles, userSettingsPath } from '../../config/settings'
import { EXIT_BLOCKED, EXIT_ERROR, EXIT_OK } from '../../runtime/driver'
import type { CommandInput } from '../context'
import type { CliIo } from '../io'
import { formatDoctorReport, formatSandboxUnavailableReport, styleDoctorReport } from '../doctor'
import { createPalette, detectColorSupport } from '../ui/shared/color'
import { CliSession } from '../session'
import { applyWorkspaceSandboxPolicy } from '../../sandbox/index'
import { AppError } from '../../shared/errors'
import { resolveProvider } from '../provider'
import { resolveContextWindowTokens, resolveModelProfile } from '../../model/catalog'
import { loadCredentials } from '../credentials'
import { TrustStore } from '../../config/trust-store'
import { applyModelOverrides, defaultStateFile } from '../args'
import { loadTrustedSettings } from '../trusted-settings'

export async function executeWorkspaceTrust(input: {
  io: CliIo
  cwd: string
  homeDir?: string
  action: 'trust' | 'untrust'
  yes: boolean
}): Promise<number> {
  const { io } = input
  const palette = createPalette(detectColorSupport(io))
  const store = new TrustStore(input.homeDir)

  try {
    const canonical = await fs.realpath(path.resolve(input.cwd))
    const shown = palette.path(canonical)
    if (input.action === 'trust' && !input.yes) {
      if (!io.isTty) {
        io.err(`${palette.warn('⚠')} 非交互环境请显式运行 ${palette.accent('mod trust --yes')}。\n`)
        return EXIT_BLOCKED
      }
      const answer = await io.ask(
        `信任工作区 ${canonical}？将加载其中的团队/项目设置；MCP Server 仍需单独确认。[y/N] `,
      )
      if (answer === null || !/^(y|yes)$/i.test(answer.trim())) {
        io.err(palette.dim('未修改工作区信任状态。\n'))
        return EXIT_BLOCKED
      }
    }

    if (input.action === 'trust') {
      const alreadyTrusted = await store.isWorkspaceTrusted(canonical)
      if (!alreadyTrusted) await store.trustWorkspace(canonical)
      io.out(
        alreadyTrusted
          ? `${palette.dim('工作区已处于信任状态')} ${shown}\n`
          : `${palette.success('✓ 已信任工作区')} ${shown}\n`,
      )
      return EXIT_OK
    }

    await store.revokeWorkspace(canonical)
    io.out(`${palette.accent('已撤销工作区信任')}，清除该工作区的 MCP Server 信任记录：${shown}\n`)
    return EXIT_OK
  } catch (error) {
    io.err(
      `${palette.error('✗ 工作区信任操作失败')}：${error instanceof Error ? error.message : String(error)}\n`,
    )
    return EXIT_ERROR
  }
}

export async function executeDoctor(input: CommandInput & { asJson: boolean }): Promise<number> {
  const { io, env } = input
  const palette = createPalette(detectColorSupport(io))
  const { workspaceRoot, workspaceTrusted, loaded } = await loadTrustedSettings(io, input)
  // 全局的 --model / --provider / --base-url 在 doctor 上同样生效，便于确认参数是否被读到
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
  // doctor 不调用模型，避免触发网络请求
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
      // 与正式运行使用同一个状态文件
      sqliteFile: defaultStateFile(workspaceRoot, env, input.homeDir),
      settingsPath: userSettingsPath(input.homeDir),
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    })
  } catch (error) {
    // requireIsolation=true 且 Docker 不可用时 Runtime 构造会抛错。
    // 这正是用户跑 doctor 的场景，所以输出一份不依赖沙箱后端的诊断。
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
          styleDoctorReport(
            formatSandboxUnavailableReport({
              workspaceRoot,
              node: process.version,
              platform: process.platform,
              settings,
              message: error.message,
            }),
            palette,
          ),
        )
      }
      return EXIT_ERROR
    }
    throw error
  }
  // 仅为类型收窄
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
      // 实际生效的窗口与单价，压缩阈值与预算门禁按这两个值算。附上来源（配置或画像）便于核对。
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
      io.out(
        styleDoctorReport(
          formatDoctorReport(
            report,
            resolution,
            settings,
            loaded.warnings,
            userSettingsPath(input.homeDir),
          ),
          palette,
        ),
      )
    }
    return EXIT_OK
  } finally {
    await session.close()
  }
}

export async function executeConfig(input: CommandInput & { asJson: boolean }): Promise<number> {
  const { loaded } = await loadTrustedSettings(input.io, input)
  // 全局覆盖项也体现在 config show 中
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
    // 分层只输出名字与来源，不输出每层原始 values：values 是文件原文，
    // 若用户把 apiKey 或 MCP args 里的 token 写进配置，会被打到 stdout。
    // 生效值已在 settings 里，经 schema 收敛且不含凭证字段。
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
    const palette = createPalette(detectColorSupport(input.io))
    input.io.out(`${palette.accent('生效分层')} ${palette.dim('（优先级从高到低）')}\n`)
    for (const layer of loaded.layers) {
      input.io.out(`  ${palette.accent(layer.name.padEnd(8))} ${palette.dim(layer.source)}\n`)
    }
    if (loaded.layers.length === 0) {
      input.io.out(palette.dim('  （没有找到任何配置层，全部使用默认值）\n'))
    }
    input.io.out(`\n${palette.accent('生效值')}\n`)
    input.io.out(`${JSON.stringify(settings, null, 2)}\n`)
    for (const warning of loaded.warnings) input.io.err(`${palette.warn('▲')} ${warning}\n`)
  }
  return EXIT_OK
}

/** `mod config validate` */
export async function executeConfigValidate(
  input: Pick<CommandInput, 'io' | 'cwd' | 'cliSettings' | 'homeDir' | 'trustWorkspace'>,
): Promise<number> {
  const { io } = input
  const palette = createPalette(detectColorSupport(io))
  const { loaded } = await loadTrustedSettings(io, input)
  try {
    const modelProfiles = await loadModelProfiles(input.homeDir)
    const credentials = await loadCredentials(input.homeDir)
    if (credentials.error) throw new Error('凭证文件校验失败：' + credentials.error)
    io.out(
      `${palette.success('✓')} 模型档案：通过 ${palette.dim(`（${Object.keys(modelProfiles.profiles).length} 个）`)}\n`,
    )
    io.out(`${palette.success('✓')} 凭证文件：通过\n`)
    for (const warning of loaded.warnings) io.err(`${palette.warn('▲')} ${warning}\n`)
    if (loaded.warnings.length > 0) {
      io.err(
        `${palette.error('✗')} 配置校验未通过：发现 ${loaded.warnings.length} 条警告或未验证配置层。\n`,
      )
      io.out(
        palette.dim('请修复配置问题；项目配置若因工作区未信任被跳过，请先信任工作区再重试。\n'),
      )
      return EXIT_ERROR
    }
    io.out(
      `${palette.success('✓ 配置校验通过')} ${palette.dim(`已加载 ${loaded.layers.length} 个配置层。`)}\n`,
    )
    return EXIT_OK
  } catch (error) {
    io.err(
      `${palette.error('✗ 配置校验失败')}：${error instanceof Error ? error.message : String(error)}\n`,
    )
    return EXIT_ERROR
  }
}

/** `mod config path`：只打印固定路径，不读文件。 */
export function executeConfigPath(io: CliIo): number {
  const palette = createPalette(detectColorSupport(io))
  const row = (label: string, value: string, note?: string): void => {
    io.out(
      `${palette.dim(label.padEnd(12))} ${palette.path(value)}${note ? ` ${palette.dim(note)}` : ''}\n`,
    )
  }
  row('settings', '~/.mod/settings.json', '（模型、档案、工作区信任等）')
  row('credentials', '~/.mod/credentials.json', '（仅 API Key）')
  row('state', '~/.mod/state.sqlite')
  return EXIT_OK
}
