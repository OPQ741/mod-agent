/**
 * 审批交互（security.md §4.4）。
 *
 * 三档选择：
 *   1) 允许一次：只放行这一次的这组参数；
 *   2) 本会话放行：同一工具和同一参数在本进程内不再询问；
 *   3) 拒绝：把错误回喂给模型，让它换条路。
 *
 * 默认 fail-closed：
 * - 默认值是 3) 拒绝，回车或超时都按拒绝处理；
 * - 非 TTY（headless / CI）一律拒绝。无人值守要放行，只能在配置里写 allow 规则走策略。
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import type { CliIo } from './io'
import type { ApprovalResolution, ApprovalResolver, PendingApproval } from '../runtime/driver'
import type { McpServerStartupRequest } from '../mcp/trust'
import { TrustStore } from '../config/trust-store'
import { createPalette, detectColorSupport } from './ui/shared/color'
import { formatApprovalReason } from './ui/output/render'

export function createInteractivePrompter(io: CliIo): ApprovalResolver {
  const palette = createPalette(detectColorSupport(io))
  const richErr = (io as CliIo & { richErr?: (text: string) => void }).richErr
  const show = (text: string): void => {
    const payload = text.endsWith('\n') ? text : `${text}\n`
    if (richErr) richErr.call(io, payload)
    else io.err(payload)
  }
  return async (request: PendingApproval): Promise<ApprovalResolution> => {
    if (!io.isTty) return denyWithNotice(io, request, '非交互环境')
    show('')
    show(palette.dim('─'.repeat(52)))
    const target = request.detail ? palette.dim(` · ${request.detail}`) : ''
    const shortHash =
      request.parameterHash.length > 12
        ? `${request.parameterHash.slice(0, 8)}…`
        : request.parameterHash
    show(`${palette.warn('⚠')} 需要批准：${palette.accent(request.tool)}${target}`)
    show(`  ${palette.dim('原因')}  ${formatApprovalReason(request.reason)}`)
    show(`  ${palette.dim('指纹')}  ${shortHash} ${palette.dim('· 参数变化后会重新确认')}`)
    show('')

    const choices = [
      { value: '1', label: `${palette.success('1')} 允许本次` },
      { value: '2', label: `${palette.accent('2')} 本会话放行` },
      { value: '3', label: `${palette.error('3')} 拒绝` },
    ] as const
    let answer: string
    if (io.select) {
      answer = (await io.select('请选择处理方式', choices, 2)) ?? ''
    } else {
      show(
        `  ${palette.success('1')} 允许本次    ${palette.accent('2')} 本会话放行    ${palette.error('3')} 拒绝`,
      )
      // 输入结束（Ctrl-D）与直接回车一样按拒绝处理
      answer = (await io.ask('选择 [1/2/3，默认 3]：'))?.normalize('NFKC').trim() ?? ''
    }
    switch (answer) {
      case '1':
        return { decision: 'allowed', sessionScope: false, by: 'user' }
      case '2':
        return { decision: 'allowed', sessionScope: true, by: 'user' }
      case '3':
      case '':
        return { decision: 'denied', by: 'user' }
      default:
        show(`${palette.error('✗')} 无法识别 "${answer}"，按拒绝处理。`)
        return { decision: 'denied', by: 'user' }
    }
  }
}

/** headless 默认：拒绝并说明怎么改成配置放行。 */
export function createDenyResolver(io: CliIo): ApprovalResolver {
  return async (request: PendingApproval) => denyWithNotice(io, request, '--print / 非交互模式')
}

function denyWithNotice(io: CliIo, request: PendingApproval, reason: string): ApprovalResolution {
  io.err(
    `[审批] ${reason}：拒绝 ${request.tool}（${request.approvalId}）\n` +
      `       可在 settings 的 permissions.allow 加规则，或用交互模式。`,
  )
  return { decision: 'denied', by: 'system:no-tty' }
}

export function createMcpStartupApprover(
  io: CliIo,
  options: { workspaceRoot: string; homeDir?: string },
): (request: McpServerStartupRequest) => Promise<boolean> {
  const trustStore = new TrustStore(options.homeDir)
  const palette = createPalette(detectColorSupport(io))
  const tag = palette.warn('[MCP 信任]')
  return async (request) => {
    let trustStoreError: string | undefined
    try {
      if (
        await trustStore.isTrusted(options.workspaceRoot, request.serverName, request.fingerprint)
      ) {
        return true
      }
    } catch (error) {
      trustStoreError = error instanceof Error ? error.message : String(error)
      io.err(`${palette.error('✗')} ${tag} 无法读取信任记录：${trustStoreError}\n`)
    }

    if (!io.isTty) {
      io.err(
        `${palette.error('✗')} ${tag} 非交互环境不会启动未信任的 server：` +
          palette.accent(request.serverName) +
          '。\n' +
          `       ${palette.dim('请在交互模式下确认。')}\n`,
      )
      return false
    }

    io.err(`\n${palette.warn('⚠')} ${tag} ${palette.accent('将启动外部 MCP server')}：\n`)
    const row = (label: string, value: string): void => {
      io.err(`  ${palette.dim(label)}${value}\n`)
    }
    row('名称：', palette.accent(request.serverName))
    row('传输：', request.transport)
    if (request.transport === 'stdio') {
      row('命令：', palette.path(request.command ?? '(unknown)'))
      row('参数：', palette.dim(JSON.stringify(request.args ?? [])))
      row('环境变量名：', palette.dim((request.environmentKeys ?? []).join(', ')))
    } else {
      row('地址：', palette.path(request.url ?? '(invalid URL)'))
      row('请求头名称：', palette.dim((request.headerNames ?? []).join(', ')))
    }
    row('配置指纹：', palette.dim(request.fingerprint.slice(0, 16)))
    if (trustStoreError) {
      io.err(`  ${palette.warn('信任记录不可用，只能临时允许。')}\n`)
    }
    io.err(
      `  ${palette.success('1')} 仅本次允许   ${palette.accent('2')} 始终信任这份配置   ${palette.error('3')} 拒绝\n`,
    )

    const answer = (await io.ask('选择 [默认 3]：'))?.trim() ?? ''
    if (answer === '1') return true
    if (answer === '2') {
      if (trustStoreError) {
        io.err(`${palette.error('✗')} ${tag} 信任记录不可用，未保存长期信任；server 不会启动。\n`)
        return false
      }
      try {
        await trustStore.trust(options.workspaceRoot, request.serverName, request.fingerprint)
        io.err(
          `${palette.success('✓')} ${tag} 已保存 ${palette.accent(request.serverName)} 的配置指纹。\n`,
        )
        return true
      } catch (error) {
        io.err(
          `${palette.error('✗')} ${tag} 无法保存信任记录，server 不会启动：` +
            (error instanceof Error ? error.message : String(error)) +
            '\n',
        )
        return false
      }
    }
    if (answer !== '' && answer !== '3') {
      io.err(`${palette.error('✗')} ${tag} 无法识别 "${answer}"，按拒绝处理。\n`)
    }
    return false
  }
}

/**
 * Decide whether repository-owned settings files may participate in configuration merging.
 * This only trusts the workspace settings layer; MCP servers still require their own approval.
 */
export async function resolveWorkspaceTrust(
  io: CliIo,
  options: { workspaceRoot: string; homeDir?: string; explicitTrust?: boolean },
): Promise<boolean> {
  const store = new TrustStore(options.homeDir)
  const palette = createPalette(detectColorSupport(io))
  const tag = palette.warn('[工作区信任]')
  let storeError: string | undefined
  try {
    if (await store.isWorkspaceTrusted(options.workspaceRoot)) return true
  } catch (error) {
    storeError = error instanceof Error ? error.message : String(error)
    io.err(`${palette.error('✗')} ${tag} 无法读取信任记录：${storeError}\n`)
  }

  if (options.explicitTrust) {
    try {
      await store.trustWorkspace(options.workspaceRoot)
      io.err(`${palette.success('✓')} ${tag} 已信任当前工作区。\n`)
      return true
    } catch (error) {
      io.err(
        `${palette.error('✗')} ${tag} 无法保存信任记录：` +
          (error instanceof Error ? error.message : String(error)) +
          '；按未信任处理。\n',
      )
      return false
    }
  }

  const projectSettings = [
    path.join(options.workspaceRoot, '.mod', 'settings.json'),
    path.join(options.workspaceRoot, 'settings.local.json'),
  ]
  if (!projectSettings.some((file) => existsSync(file))) return false

  if (!io.isTty) {
    io.err(
      `${palette.error('✗')} ${tag} 当前目录尚未信任；团队/项目设置未加载。请在交互模式下确认，` +
        `或显式传入 ${palette.accent('--trust-workspace')}。\n`,
    )
    return false
  }

  io.err(`\n${palette.warn('⚠')} ${tag} 当前仓库包含项目级设置文件：\n`)
  for (const file of projectSettings) {
    if (existsSync(file)) {
      io.err(`  - ${palette.path(path.relative(options.workspaceRoot, file))}\n`)
    }
  }
  io.err(palette.dim('这些文件会影响权限、沙箱和 MCP 配置；它们仍不能绕过 MCP 单独启动审批。\n'))
  if (storeError) io.err(`  ${palette.warn('信任记录不可用，只能临时信任。')}\n`)
  io.err(
    `  ${palette.success('1')} 仅本次加载   ${palette.accent('2')} 始终信任此工作区   ${palette.error('3')} 不加载项目设置\n`,
  )
  // NFKC 归一化：中文输入法下的全角 "２" 要能识别为 2
  const answer = ((await io.ask('选择 [默认 3]：')) ?? '').normalize('NFKC').trim()
  if (answer === '1') {
    io.err(
      `${palette.success('✓')} ${tag} 已加载项目设置，仅对本次运行有效，下次启动仍会询问。` +
        `长期生效请选 2 或运行 ${palette.accent('mod trust --yes')}。\n`,
    )
    return true
  }
  if (answer === '2') {
    if (storeError) {
      io.err(`${palette.error('✗')} ${tag} 信任记录不可用，未保存长期信任；项目设置不会加载。\n`)
      return false
    }
    try {
      await store.trustWorkspace(options.workspaceRoot)
      io.err(
        `${palette.success('✓')} ${tag} 已保存当前工作区信任。${palette.dim('（~/.mod/settings.json）')}\n`,
      )
      return true
    } catch (error) {
      io.err(
        `${palette.error('✗')} ${tag} 无法保存信任记录；项目设置不会加载：` +
          (error instanceof Error ? error.message : String(error)) +
          '\n',
      )
      return false
    }
  }
  if (answer !== '' && answer !== '3') {
    io.err(
      `${palette.error('✗')} ${tag} 无法识别 "${answer}"，按不加载项目设置处理（不保存信任）。\n`,
    )
  }
  return false
}
