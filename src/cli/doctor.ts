/**
 * `doctor` 的人读渲染。
 *
 * `mod doctor` 与交互式 `/doctor` 使用同一套话术和字段名，
 * 一个是启动前自检，一个是会话内排查。
 *
 * 这里只做文本渲染，不碰网络、不读凭证内容。
 */

import type { DoctorReport } from '../runtime/runtime'
import type { Settings } from '../config/settings'
import type { SandboxContainerUser, SandboxResourceLimits } from '../sandbox/types'
import { resolveContextWindowTokens, resolveModelProfile } from '../model/catalog'
import type { ProviderAuth } from './provider'
import type { Palette } from './ui/shared/color'
import { displayWidth } from './ui/shared/text'

const DOCTOR_LABEL_WIDTH = 12
const DOCTOR_WARN_LABELS = new Set(['安全警告', '安全提示', '建议', '修复'])

function styleDoctorValue(label: string, value: string, palette: Palette): string {
  if (label === '工作区' || label === '模型端点') return palette.path(value)
  if (label === '模型后端') {
    if (value.includes('缺失')) return palette.error(value)
    if (value.includes('已配置')) return palette.success(value)
    return value
  }
  if (label === 'MCP') {
    if (value.includes('失败')) return palette.error(value)
    if (value.includes('已连接')) return palette.success(value)
  }
  if (label === '验证命令' && value === '(未发现)') return palette.dim(value)
  return value
}

const DOCTOR_LABELS = [
  '隔离策略',
  '容器用户',
  '安全警告',
  '安全提示',
  '模型后端',
  '模型端点',
  '凭证来源',
  '模型窗口',
  '计费单价',
  '验证命令',
  '策略版本',
  '工作区',
  '运行时',
  '存储',
  '检索',
  '沙箱',
  '镜像',
  '挂载',
  '网络',
  '限额',
  '建议',
  '原因',
  '结论',
  '修复',
  '提示',
  'MCP',
  '工具',
].sort((a, b) => b.length - a.length)

/**
 * 给 `formatDoctorReport` 的纯文本输出做克制的着色。
 *
 * 纯文本版本保持不变（管道 / 日志 / 测试用）；只有真正连着支持颜色的终端时才走这里：
 * 标签统一暗色、路径与关键状态用语义色、警告行黄色，不再给每行堆图标。
 */
export function styleDoctorReport(text: string, palette: Palette): string {
  if (!palette.enabled) return text
  const styled = text.split('\n').map((line) => {
    if (line.length === 0) return line
    const config = /^\[配置\]\s*(.*)$/.exec(line)
    if (config) return `${palette.warn('⚠')} ${palette.warn(config[1] ?? '')}`
    if (/^ {6,}\S/.test(line)) return `  ${palette.dim(line.trim())}`
    for (const label of DOCTOR_LABELS) {
      if (!line.startsWith(label)) continue
      const rest = line.slice(label.length)
      const match = /^\s+(.*)$/.exec(rest)
      if (!match) continue
      const padded = label + ' '.repeat(Math.max(1, DOCTOR_LABEL_WIDTH - displayWidth(label)))
      const raw = match[1] ?? ''
      if (DOCTOR_WARN_LABELS.has(label)) return `${palette.warn(padded)} ${palette.warn(raw)}`
      return `${palette.dim(padded)} ${styleDoctorValue(label, raw, palette)}`
    }
    return line
  })
  return styled.join('\n')
}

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
 * 搜索引擎状态：回退不是错误，但要告诉用户为什么变慢、怎么修。
 * `rg` 装在容器外而命令跑在容器里时也会走到这一支。
 */
function formatSearch(search: NonNullable<DoctorReport['search']>): string {
  return search.engine === 'ripgrep'
    ? `ripgrep ${search.version ?? '(版本未知)'}（.gitignore 生效）`
    : '内置 walk（rg 不可用：大仓库明显变慢；安装 ripgrep 后自动切回）'
}

/**
 * 沙箱选择失败时的诊断块。
 *
 * 不能只抛错：`requireIsolation=true` 而 Docker 不可用时，Runtime 构造会 fail-closed
 * 抛 SANDBOX_UNAVAILABLE，这正是最需要 doctor 的场景。这里只报拒绝原因和修法，
 * 不伪造 coverage。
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
    '结论        任务不会退回宿主执行（fail-closed）',
    '修复        启动 Docker 后重跑 mod doctor，或关闭 sandbox.requireIsolation / sandbox.enabled（失去 OS 级隔离）',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * 传输层摘要。
 *
 * 只打印附加头的名字：值可能是 `${ENV}` 展开出的真实凭证，不能回显到终端和日志。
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
  settingsPath?: string,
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
          ? '本地文件 ~/.mod/credentials.json'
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

  // 五项事实：镜像 / 挂载 / 网络档 / 容器用户 / 限额。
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
      '安全警告  当前不是 OS 级沙箱：命令可访问当前用户的文件和网络，仅有超时与输出限制',
      '建议      不可信仓库请设置 sandbox.enabled=true 与 sandbox.requireIsolation=true',
    )
  } else if (report.sandbox.backend === 'tiered-light-isolated') {
    lines.push(
      '安全提示  容器命令有文件系统/网络隔离，只读 Git 检查在宿主机运行；sandbox.requireIsolation=true 可禁用后者',
    )
  }
  if (report.sandbox.degraded) {
    lines.push('安全警告  沙箱已降级为非 OS 隔离后端')
  }
  // root 是已知降级，需要显示在用户可见的输出里。
  const containerUser = report.sandbox.facts?.containerUser
  if (containerUser?.kind === 'root') {
    const why =
      containerUser.reason === 'workspace-owned-by-root'
        ? '工作区属主是 root'
        : '宿主平台无 uid 映射（win32）'
    lines.push(`安全警告  容器内以 root 运行：${why}；文件系统隔离与权限限制仍生效`)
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
          ? '未知模型，按默认值'
          : `画像 ${profile.id}`
    }）`,
    `计费单价    $${pricing.inputUsdPerMTok}/M 输入 · $${pricing.outputUsdPerMTok}/M 输出（${
      settings.pricing
        ? '配置覆盖'
        : profile.pricingKnown
          ? '参考价'
          : '未核实：默认估算，不代表真实价格'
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
      `提示        未指定模型：在 ${settingsPath ?? '~/.mod/settings.json'} 写入 "model"，或用 --model 指定`,
    )
  }

  if (!auth.credentialsPresent && auth.authRequired) {
    lines.push(
      `修复        设置 ${auth.credentialEnv ?? '对应 API Key'}，或写入 ~/.mod/credentials.json`,
    )
  }

  for (const warning of warnings) lines.push(`[配置] ${warning}`)
  return `${lines.join('\n')}\n`
}
