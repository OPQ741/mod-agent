/**
 * `doctor` 的人读渲染。
 *
 * CLI 的 `mod doctor` 与交互式 `/doctor` 必须说同一套话术：
 * - 一个是启动前的自检，一个是会话里的排查入口；
 * - 如果两边字段名不同，用户会以为是两种配置。
 *
 * 这里只做文本渲染，不碰网络、不读凭证内容。
 */

import type { DoctorReport } from "../runtime/runtime.js"
import type { Settings } from "../config/settings.js"
import { resolveContextWindowTokens, resolveModelProfile } from "../model/catalog.js"
import type { ProviderAuth } from "./provider.js"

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
    ? "已配置"
    : auth.authRequired
      ? "缺失"
      : "未配置（该后端可能允许匿名）"
  const credentialSource = auth.credentialsPresent
    ? auth.credentialSource === "env"
      ? "环境变量"
      : auth.credentialSource === "profile"
        ? "Model Profile 凭证"
        : auth.credentialSource === "file"
          ? "本地文件 ~/.mod/credentials"
          : "来源未知"
    : "无"

  const lines: string[] = [
    `工作区      ${report.workspaceRoot}`,
    `运行时      node ${report.node} · ${report.platform}`,
    `存储        ${report.storeKind}${report.storeDegradedReason ? `（降级：${report.storeDegradedReason}）` : ""}`,
    `沙箱        ${report.sandbox.backend}${report.sandbox.degraded ? "（降级）" : ""}`,
    `隔离策略    ${settings.sandbox.requireIsolation ? "强制 OS 级隔离" : settings.sandbox.enabled ? "启用 Docker（允许宿主 Git 轻档）" : "未启用 OS 级隔离"}`,
    ...report.sandbox.coverage.map((line) => `            ${line}`),
  ]

  if (report.sandbox.backend === "restricted-subprocess") {
    lines.push(
      "安全警告  当前不是 OS 级沙箱：命令仍可访问当前用户有权访问的文件和网络；仅有超时、进程树与输出限制。",
      "建议      处理不可信仓库时，设置 sandbox.enabled=true 与 sandbox.requireIsolation=true；Docker 不可用时会拒绝执行。",
    )
  } else if (report.sandbox.backend === "tiered-light-isolated") {
    lines.push(
      "安全提示  容器命令具备文件系统/网络隔离；只读 Git 检查仍在宿主机运行，不具备这两项隔离。设置 sandbox.requireIsolation=true 可禁用宿主机轻档。",
    )
  }
  if (report.sandbox.degraded) {
    lines.push("安全警告  沙箱已降级到非 OS 隔离后端；不要将本次执行视为受隔离环境保护。")
  }

  for (const server of report.mcpServers) {
    lines.push(
      server.connected
        ? `MCP         ${server.name} 已连接 · ${server.tools?.length ?? 0} 个工具`
        : `MCP         ${server.name} 连接失败：${server.error ?? "未知原因"}`,
    )
  }

  lines.push(
    `模型后端    ${auth.id} · 凭证 ${credentialState}`,
    `模型端点    ${auth.baseUrl ?? "(后端默认)"}`,
    `凭证来源    ${credentialSource}`,
    ...auth.notes.map((note) => `            ${note}`),
    `模型窗口    ${settings.model ?? "(provider default)"} · ${contextWindowTokens} tokens（${
      settings.limits.contextWindowTokens
        ? "配置覆盖"
        : profile.id === "default"
          ? "未知模型默认回退，需核实"
          : `画像 ${profile.id}`
    }）`,
    `计费单价    $${pricing.inputUsdPerMTok}/M 输入 · $${pricing.outputUsdPerMTok}/M 输出（${
      settings.pricing
        ? "配置覆盖"
        : profile.id === "default"
          ? "未知模型默认估算，不代表真实价格"
          : "参考价"
    }）`,
    `工具        ${report.tools.join(", ")}`,
    `验证命令    ${
      report.discoveredChecks.length > 0
        ? report.discoveredChecks
            .map((check) => `${check.id}(${check.command.join(" ")})`)
            .join(" · ")
        : "(未发现)"
    }`,
    `策略版本    ${report.policyVersion}`,
  )

  if (!settings.model && (auth.id === "anthropic" || auth.id === "openai-compat")) {
    lines.push(
      "提示        未指定模型：任务会在创建前被拦下；用 --model 或 settings.json 的 model 指定",
    )
  }

  if (!auth.credentialsPresent && auth.authRequired) {
    lines.push(
      `修复        设置 ${auth.credentialEnv ?? "对应 API Key"}，或在交互式首次启动时写入 ~/.mod/credentials`,
    )
  }

  for (const warning of warnings) lines.push(`[配置] ${warning}`)
  return `${lines.join("\n")}\n`
}
