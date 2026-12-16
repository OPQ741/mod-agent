/**
 * `permissionMode: "auto"` 的裁决器（security.md §4.2 / 档位表）。
 *
 * 这是确定性分类器，不调用模型：结果可复现、可测试，不增加每次调用的成本和延迟，
 * 也不会被注入影响。deny 规则和 bypass-immune 路径/命令在 `PolicyEngine` 里先于
 * 本分类器执行，这里只判断档位内能否自动放行。
 *
 * 档位对齐 `--auto low`（安全编辑）：
 * - 只读：放行；
 * - 工作区写入：放行（路径仍由 PathGuard 与 deny 规则兜底）；
 * - 命令：默认不放行，需要放行时由配置给出 `allowedCommands`；
 * - 外部副作用（MCP 等）：不放行，交回确认（非交互环境下会被拒绝）。
 *
 * 无法识别的形状一律返回 `ask`，引擎侧 `classifyWithFallback` 对异常同样回落 `ask`。
 */

import type { AutoClassifier, PolicyRequest } from './engine'
import { isUnresolvableShape, parseCommandSegments, usesSudo } from './command'

export interface AutoClassifierOptions {
  /** 档位内是否自动放行工作区写入（默认 true，对应"安全编辑"）。 */
  allowWorkspaceWrites?: boolean
  /**
   * 允许自动执行的命令可执行文件名（小写，不含路径）。
   *
   * 默认空，命令一律退回确认。只应填参数怎么写都改不了磁盘的只读命令（如 `git status`），
   * 由配置者负责判断。
   */
  allowedCommands?: readonly string[]
}

/** 分类器名，用于日志与错误信息。 */
export const AUTO_CLASSIFIER_NAME = 'conservative-low'

export function createAutoClassifier(options: AutoClassifierOptions = {}): AutoClassifier {
  const allowWorkspaceWrites = options.allowWorkspaceWrites ?? true
  const allowedCommands = new Set(
    (options.allowedCommands ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
  )

  return {
    name: AUTO_CLASSIFIER_NAME,
    async classify(request: PolicyRequest): Promise<'allow' | 'deny' | 'ask'> {
      switch (request.risk) {
        case 'read':
          return 'allow'

        case 'workspace_write':
          return allowWorkspaceWrites ? 'allow' : 'ask'

        case 'command': {
          if (allowedCommands.size === 0) return 'ask'
          const command = request.command
          if (!command) return 'ask'
          const segments = parseCommandSegments(command)
          if (segments.length === 0) return 'ask'
          for (const segment of segments) {
            if (usesSudo(segment)) return 'ask'
            if (isUnresolvableShape(segment).unresolvable) return 'ask'
            if (!allowedCommands.has(segment.executable.toLowerCase())) return 'ask'
          }
          return 'allow'
        }

        case 'external_side_effect':
          return 'ask'

        default:
          return 'ask'
      }
    },
  }
}
