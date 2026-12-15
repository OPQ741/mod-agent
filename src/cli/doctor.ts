/**
 * `doctor` 的人读渲染。
 *
 * CLI 的 `mod doctor` 与交互式 `/doctor` 必须说同一套话术：
 * - 一个是启动前的自检，一个是会话里的排查入口；
 * - 如果两边字段名不同，用户会以为是两种配置。
 *
 * 这里只做文本渲染，不碰网络、不读凭证内容。
 */

import type { DoctorReport } from '../runtime/runtime'
import type { Settings } from '../config/settings'
import type { SandboxContainerUser, SandboxResourceLimits } from '../sandbox/types'
import { resolveContextWindowTokens, resolveModelProfile } from '../model/catalog'
import type { ProviderAuth } from './provider'

function formatContainerUser(user: SandboxContainerUser): string {
  if (user.kind === 'uid') return `workspace-owner(${user.uid}:${user.gid})`
  if (user.kind === 'root') return `root(${user.reason})`
  return 'host（未使用容器）'
}

function formatLimits(limits: SandboxResourceLimits | undefined): string {
  return limits
    ? `cpus=${limits.cpus} · memory=${limits.memory} · pids=${limits.pids}`
    : '(宿主执行，无容器限额)'
}

/**
 * 搜索引擎状态：回退不是错误，但用户必须知道它为什么变慢、以及怎么修。
 * `rg` 装在容器外而命令跑在容器里时同样会走到这一支 —— 这是事实，不是误报。
 */
function formatSearch(search: NonNullable<DoctorReport['search']>): string {
  return search.engine === 'ripgrep'
    ? `ripgrep ${search.version ?? '(版本未知)'}（.gitignore 生效）`
    : '内置 walk（rg 不可用：大仓库明显变慢；安装 ripgrep 后自动切回）'
}

/**
 * 沙箱选择失败时的诊断块。
 *
 * 为什么不能只抛错：`requireIsolation=true` 而 Docker 不可用，正是最需要 doctor 的机器，
 * 但 Runtime 构造会 fail-closed 抛 SANDBOX_UNAVAILABLE。这里只报"为什么拒绝、怎么修"，
 * 绝不伪造一份 coverage —— 没跑起来的后端没有资格自述隔离。
 */
export function formatSandboxUnavailableReport(input: {
  workspaceRoot: string
  node: string
  platform: string
  settings: Settings
  message: string
}): string {
  const lines = [
    `工作区      ${input.workspaceRoot}`,
    `运行时      node ${input.node} · ${input.platform}`,
    '沙箱        unavailable（后端选择失败）',
    `隔离策略    ${input.settings.sandbox.requireIsolation ? '强制 OS 级隔离' : '启用 Docker'}`,
    `原因        ${input.message}`,
    '结论        任务不会退回宿主执行（fail-closed）；这条报告不依赖任何沙箱后端',
    '修复        启动 Docker（`docker info` 有返回即算可用）后重跑 `mod doctor`；或关闭 sandbox.requireIsolation / sandbox.enabled（会失去 OS 级隔离）',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * 传输层摘要。
 *
 * 只打印附加头的**名字**：它们的值可能是 `${ENV}` 展开出来的真凭证，
 * 回显到 `doctor` 等于把 key 写进终端回滚缓冲和日志采集。
 */
function formatTransport(transport: NonNullable<ProviderAuth['transport']>): string {
  const parts = [`auth=${transport.authStyle}`]
  if (transport.headerNames.length > 0) parts.push(`附加头 ${transport.headerNames.join(', ')}`)
  const query = Object.entries(transport.query)
  if (query.length > 0) parts.push(`query ${query.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  return parts.join(' · ')
}

export function formatDoctorReport(
  report: DoctorReport,
  auth: ProviderAuth,
  settings: Settings,
  warnings: readonly string[] = [],
): string {
  const profile = resolveModelProfile(settings.model)
  const contextWindowTokens = resolveContextWindowTokens(
    settings.limits.contextWindowTokens,
    settings.model,
  )
  const pricing = settings.pricing ?? profile.pricing

  const credentialState = auth.credentialsPresent
    ? '已配置'
    : auth.authRequired
      ? '缺失'
      : '未配置（该后端可能允许匿名）'
  const credentialSource = auth.credentialsPresent
    ? auth.credentialSource === 'env'
      ? '环境变量'
      : auth.credentialSource === 'profile'
        ? 'Model Profile 凭证'
        : auth.credentialSource === 'file'
          ? '本地文件 ~/.mod/credentials'
          : '来源未知'
    : '无'

  const lines: string[] = [
    `工作区      ${report.workspaceRoot}`,
    `运行时      node ${report.node} · ${report.platform}`,
    `存储        ${report.storeKind}${report.storeDegradedReason ? `（降级：${report.storeDegradedReason}）` : ''}`,
    ...(report.search ? [`检索        ${formatSearch(report.search)}`] : []),
    `沙箱        ${report.sandbox.backend}${report.sandbox.degraded ? '（降级）' : ''}`,
    `隔离策略    ${settings.sandbox.requireIsolation ? '强制 OS 级隔离' : settings.sandbox.enabled ? '启用 Docker（允许宿主 Git 轻档）' : '未启用 OS 级隔离'}`,
    ...report.sandbox.coverage.map((line) => `            ${line}`),
  ]

  // 五项事实：镜像 / 挂载 / 网络档 / 容器用户 / 限额。缺这一组时用户只能读 coverage 文本猜。
  const facts = report.sandbox.facts
  if (facts) {
    lines.push(
      `镜像        ${facts.image ?? '(宿主执行，无容器镜像)'}`,
      `挂载        ${facts.mount}`,
      `网络        ${facts.network}`,
      `容器用户    ${formatContainerUser(facts.containerUser)}`,
      `限额        ${formatLimits(facts.limits)}`,
    )
    if (facts.note) lines.push(`            ${facts.note}`)
  }

  if (report.sandbox.backend === 'restricted-subprocess') {
    lines.push(
      '安全警告  当前不是 OS 级沙箱：命令仍可访问当前用户有权访问的文件和网络；仅有超时、进程树与输出限制。',
      '建议      处理不可信仓库时，设置 sandbox.enabled=true 与 sandbox.requireIsolation=true；Docker 不可用时会拒绝执行。',
    )
  } else if (report.sandbox.backend === 'tiered-light-isolated') {
    lines.push(
      '安全提示  容器命令具备文件系统/网络隔离；只读 Git 检查仍在宿主机运行，不具备这两项隔离。设置 sandbox.requireIsolation=true 可禁用宿主机轻档。',
    )
  }
  if (report.sandbox.degraded) {
    lines.push('安全警告  沙箱已降级到非 OS 隔离后端；不要将本次执行视为受隔离环境保护。')
  }
  // 只写在代码注释里等于没写：root 是已知降级，但必须出现在用户看得见的那一屏。
  const containerUser = report.sandbox.facts?.containerUser
  if (containerUser?.kind === 'root') {
    const why =
      containerUser.reason === 'workspace-owned-by-root'
        ? '工作区属主就是 root（当前以 root 身份运行），容器内跟着是 root'
        : '宿主平台没有 uid 映射（win32）'
    lines.push(
      `安全警告  容器内以 root 运行：${why}。文件系统隔离、掉能力与 no-new-privileges 仍生效，不要把「容器内 root」读成「没有隔离」。`,
    )
  }

  for (const server of report.mcpServers) {
    lines.push(
      server.connected
        ? `MCP         ${server.name} 已连接 · ${server.tools?.length ?? 0} 个工具`
        : `MCP         ${server.name} 连接失败：${server.error ?? '未知原因'}`,
    )
  }

  lines.push(
    `模型后端    ${auth.id} · 凭证 ${credentialState}`,
    `模型端点    ${auth.baseUrl ?? '(后端默认)'}`,
    ...(auth.transport ? [`传输        ${formatTransport(auth.transport)}`] : []),
    `凭证来源    ${credentialSource}`,
    ...auth.notes.map((note) => `            ${note}`),
    `模型窗口    ${settings.model ?? '(provider default)'} · ${contextWindowTokens} tokens（${
      settings.limits.contextWindowTokens
        ? '配置覆盖'
        : profile.id === 'default'
          ? '未知模型默认回退，需核实'
          : `画像 ${profile.id}`
    }）`,
    `计费单价    $${pricing.inputUsdPerMTok}/M 输入 · $${pricing.outputUsdPerMTok}/M 输出（${
      settings.pricing
        ? '配置覆盖'
        : profile.id === 'default'
          ? '未知模型默认估算，不代表真实价格'
          : '参考价'
    }）`,
    `工具        ${report.tools.join(', ')}`,
    `验证命令    ${
      report.discoveredChecks.length > 0
        ? report.discoveredChecks
            .map((check) => `${check.id}(${check.command.join(' ')})`)
            .join(' · ')
        : '(未发现)'
    }`,
    `策略版本    ${report.policyVersion}`,
  )

  if (!settings.model && (auth.id === 'anthropic' || auth.id === 'openai-compat')) {
    lines.push(
      '提示        未指定模型：任务会在创建前被拦下；用 --model 或 settings.json 的 model 指定',
    )
  }

  if (!auth.credentialsPresent && auth.authRequired) {
    lines.push(
      `修复        设置 ${auth.credentialEnv ?? '对应 API Key'}，或在交互式首次启动时写入 ~/.mod/credentials`,
    )
  }

  for (const warning of warnings) lines.push(`[配置] ${warning}`)
  return `${lines.join('\n')}\n`
}
