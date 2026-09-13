/**
 * `permissionMode: "auto"` 的裁决器（security.md §4.2 / 档位表）。
 *
 * 这里刻意做一个**确定性**分类器，而不是让另一个模型逐次判断：
 * - 判定必须可复现、可测试 —— 同一请求两次运行不能得到不同答案；
 * - 每次工具调用多打一次模型是真实成本与延迟，且模型判断本身也可能被注入；
 * - 真正的硬边界（deny 规则、bypass-immune 路径/命令）在 `PolicyEngine` 的三段判定里
 *   已经先于本分类器执行，这里只回答"档位内能不能自动放行"。
 *
 * 档位对齐 `--auto low`（安全编辑）：
 * - 只读：放行；
 * - 工作区写入（建/改文件）：放行（路径仍由 PathGuard 与 deny 规则兜底）；
 * - 命令：默认**不**放行 —— 本仓库还没有经过验证的命令风险分类器，
 *   宁可退回确认，也不拿一份拍脑袋的白名单去自动跑 shell；
 *   需要放行时由配置显式给出 `allowedCommands`；
 * - 外部副作用（MCP 等）：不放行，交回确认（非交互环境下会被拒绝，fail-closed）。
 *
 * 任何无法识别的形状一律返回 `ask`：引擎侧 `classifyWithFallback` 对异常同样回落 `ask`。
 */

import type { AutoClassifier, PolicyRequest } from "./engine.js"
import { isUnresolvableShape, parseCommandSegments, usesSudo } from "./command.js"

export interface AutoClassifierOptions {
  /** 档位内是否自动放行工作区写入（默认 true，对应"安全编辑"）。 */
  allowWorkspaceWrites?: boolean
  /**
   * 允许自动执行的命令可执行文件名（小写，不含路径）。
   *
   * 默认空：命令一律退回确认。只建议填只读类命令（`git status` 这类），
   * 且每条都应当是"参数再怎么写也改不了磁盘"的命令 —— 这个判断由配置者负责。
   */
  allowedCommands?: readonly string[]
}

/** 基线名，便于日志与错误信息里分辨"哪个分类器"。 */
export const AUTO_CLASSIFIER_NAME = "conservative-low"

export function createAutoClassifier(options: AutoClassifierOptions = {}): AutoClassifier {
  const allowWorkspaceWrites = options.allowWorkspaceWrites ?? true
  const allowedCommands = new Set(
    (options.allowedCommands ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
  )

  return {
    name: AUTO_CLASSIFIER_NAME,
    async classify(request: PolicyRequest): Promise<"allow" | "deny" | "ask"> {
      switch (request.risk) {
        case "read":
          return "allow"

        case "workspace_write":
          return allowWorkspaceWrites ? "allow" : "ask"

        case "command": {
          if (allowedCommands.size === 0) return "ask"
          const command = request.command
          if (!command) return "ask"
          const segments = parseCommandSegments(command)
          if (segments.length === 0) return "ask"
          for (const segment of segments) {
            if (usesSudo(segment)) return "ask"
            if (isUnresolvableShape(segment).unresolvable) return "ask"
            if (!allowedCommands.has(segment.executable.toLowerCase())) return "ask"
          }
          return "allow"
        }

        case "external_side_effect":
          return "ask"

        default:
          return "ask"
      }
    },
  }
}
