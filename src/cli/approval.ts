/**
 * 审批交互（security.md §4.4）。
 *
 * 三档选择，语义必须稳定：
 *   1) 允许一次 —— 只放行**这个参数**这一回；
 *   2) 本会话放行 —— 同一工具 + 同一参数在本进程内不再问；
 *   3) 拒绝 —— 把错误回喂给模型，让它换条路走。
 *
 * 两处 fail-closed：
 * - 默认值是 **3) 拒绝**，回车或超时都按拒绝算；
 * - 非 TTY（headless / CI）**一律拒绝**，因为"无人值守"不等于"自动同意"。
 *   想无人值守地放行，唯一的途径是在配置里写 allow 规则，让它走策略而不是交互。
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import type { CliIo } from './io'
import type { ApprovalResolution, ApprovalResolver, PendingApproval } from '../runtime/driver'
import { TrustStore, type McpServerStartupRequest } from '../mcp/trust'

export function createInteractivePrompter(io: CliIo): ApprovalResolver {
  return async (request: PendingApproval): Promise<ApprovalResolution> => {
    if (!io.isTty) return denyWithNotice(io, request, '非交互环境')
    io.err('')
    io.err(`[审批] 动作需要批准：${request.tool}`)
    io.err(`       原因：${request.reason || '(未给出)'}`)
    io.err(`       参数指纹：${request.parameterHash}（参数变了会重新问）`)
    io.err('')
    io.err('  1) 允许一次   2) 本会话放行   3) 拒绝')
    // 输入结束（Ctrl-D）与直接回车一样按拒绝处理 —— 拿不到明确同意就不动
    const answer = (await io.ask('选择 [默认 3]：'))?.trim() ?? ''
    switch (answer) {
      case '1':
        return { decision: 'allowed', sessionScope: false, by: 'user' }
      case '2':
        return { decision: 'allowed', sessionScope: true, by: 'user' }
      case '3':
      case '':
        return { decision: 'denied', by: 'user' }
      default:
        io.err(`无法识别 "${answer}"，按拒绝处理。`)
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
    `[审批] ${reason}：拒绝执行 ${request.tool}（${request.approvalId}）。\n` +
      `       若确认安全，在 settings 的 permissions.allow 里加规则，或改用交互模式运行。`,
  )
  return { decision: 'denied', by: 'system:no-tty' }
}

export function createMcpStartupApprover(
  io: CliIo,
  options: { workspaceRoot: string; homeDir?: string },
): (request: McpServerStartupRequest) => Promise<boolean> {
  const trustStore = new TrustStore(options.homeDir)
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
      io.err('[MCP 信任] 无法读取信任记录：' + trustStoreError + '\n')
    }

    if (!io.isTty) {
      io.err(
        '[MCP 信任] 非交互环境不会启动未信任的 server：' +
          request.serverName +
          '。\n' +
          '       请在交互模式下确认，或先对这份配置选择“始终信任”。\n',
      )
      return false
    }

    io.err('\n[MCP 信任] 即将启动一个外部 MCP server。请确认来源与启动参数：\n')
    io.err('  名称：' + request.serverName + '\n')
    io.err('  传输：' + request.transport + '\n')
    if (request.transport === 'stdio') {
      io.err('  命令：' + (request.command ?? '(unknown)') + '\n')
      io.err('  参数：' + JSON.stringify(request.args ?? []) + '\n')
      io.err('  环境变量名：' + (request.environmentKeys ?? []).join(', ') + '\n')
    } else {
      io.err('  地址：' + (request.url ?? '(invalid URL)') + '\n')
      io.err('  请求头名称：' + (request.headerNames ?? []).join(', ') + '\n')
    }
    io.err('  配置指纹：' + request.fingerprint.slice(0, 16) + '\n')
    if (trustStoreError) {
      io.err('  信任记录不可用；本次可以临时允许，但无法保存长期信任。\n')
    }
    io.err('  1) 仅本次允许   2) 始终信任这份配置   3) 拒绝\n')

    const answer = (await io.ask('选择 [默认 3]：'))?.trim() ?? ''
    if (answer === '1') return true
    if (answer === '2') {
      if (trustStoreError) {
        io.err('[MCP 信任] 信任记录不可用，未保存长期信任；server 不会启动。\n')
        return false
      }
      try {
        await trustStore.trust(options.workspaceRoot, request.serverName, request.fingerprint)
        io.err('[MCP 信任] 已保存 ' + request.serverName + ' 的配置指纹。\n')
        return true
      } catch (error) {
        io.err(
          '[MCP 信任] 无法保存信任记录，server 不会启动：' +
            (error instanceof Error ? error.message : String(error)) +
            '\n',
        )
        return false
      }
    }
    if (answer !== '' && answer !== '3') {
      io.err('[MCP 信任] 无法识别 "' + answer + '"，按拒绝处理。\n')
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
  let storeError: string | undefined
  try {
    if (await store.isWorkspaceTrusted(options.workspaceRoot)) return true
  } catch (error) {
    storeError = error instanceof Error ? error.message : String(error)
    io.err('[工作区信任] 无法读取信任记录：' + storeError + '\n')
  }

  if (options.explicitTrust) {
    try {
      await store.trustWorkspace(options.workspaceRoot)
      io.err('[工作区信任] 已信任当前工作区。\n')
      return true
    } catch (error) {
      io.err(
        '[工作区信任] 无法保存信任记录：' +
          (error instanceof Error ? error.message : String(error)) +
          '；本次仍按未信任处理。\n',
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
      '[工作区信任] 当前目录尚未信任；团队/项目设置未加载。请在交互模式下确认，' +
        '或显式传入 --trust-workspace。\n',
    )
    return false
  }

  io.err('\n[工作区信任] 当前仓库包含项目级设置文件：\n')
  for (const file of projectSettings) {
    if (existsSync(file)) io.err('  - ' + path.relative(options.workspaceRoot, file) + '\n')
  }
  io.err(
    '信任工作区后，这些文件可以影响权限规则、沙箱设置和 MCP 配置；' +
      '它们仍不能绕过 MCP 单独启动审批。\n',
  )
  if (storeError) io.err('  信任记录不可用；本次可以临时信任，但无法保存长期信任。\n')
  io.err('  1) 仅本次加载   2) 始终信任此工作区   3) 不加载项目设置\n')
  // NFKC 归一化：中文输入法下输入的 "２" 是全角字符，不归一化会被当成无法识别的输入
  const answer = ((await io.ask('选择 [默认 3]：')) ?? '').normalize('NFKC').trim()
  if (answer === '1') {
    io.err(
      '[工作区信任] 本次已加载项目设置，但仅对本次运行有效，下次启动仍会询问。' +
        '需要长期生效请选 2，或运行 mod trust --yes。\n',
    )
    return true
  }
  if (answer === '2') {
    if (storeError) {
      io.err('[工作区信任] 信任记录不可用，未保存长期信任；项目设置不会加载。\n')
      return false
    }
    try {
      await store.trustWorkspace(options.workspaceRoot)
      io.err('[工作区信任] 已保存当前工作区信任。记录文件：~/.mod/trust-store.json\n')
      return true
    } catch (error) {
      io.err(
        '[工作区信任] 无法保存信任记录；项目设置不会加载：' +
          (error instanceof Error ? error.message : String(error)) +
          '\n',
      )
      return false
    }
  }
  if (answer !== '' && answer !== '3') {
    io.err(`[工作区信任] 无法识别 "${answer}"，按不加载项目设置处理（不保存信任）。\n`)
  }
  return false
}
