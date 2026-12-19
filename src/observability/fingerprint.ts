/**
 * 运行指纹（observability-evaluation.md §1.4）。
 *
 * 把「这段 run 实际生效的配置」压成一组短指纹与明细，作为 `task.environment` 事件的载荷：
 * - `promptVersion`：静态系统提示词的 sha256 前 16 位；
 * - `toolsetFingerprint`：下发工具规格（名称 / 描述 / inputSchema）与延迟工具名单的哈希；
 * - `configFingerprint`：以上全部字段（不含派生的 `promptChars`）稳定序列化后的汇总哈希。
 *
 * 纯函数：不读盘、不读时钟、不依赖 store / runtime。所有数组先排序再参与哈希，
 * 入参顺序不同不会得到不同指纹；两个 run 的 `configFingerprint` 不同，就能从
 * `task.environment` 明细里逐字段找出是提示词、工具集、规则还是模型配置变了。
 */

import type {
  OutputStyle,
  PermissionMode,
  TaskEnvironmentPayload,
  TaskMode,
} from '../shared/contracts'
import { sha256, stableStringify } from '../shared/hash'
import type { ToolSpec } from '../shared/tool-spec'

const FINGERPRINT_LEN = 16

function shortHash(value: unknown): string {
  return sha256(stableStringify(value)).slice(0, FINGERPRINT_LEN)
}

/** 与区域设置无关的字典序，保证跨机器指纹一致（不用 localeCompare）。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export interface TaskEnvironmentInput {
  agentVersion: string
  model: string
  provider: string
  mode: TaskMode
  permissionMode: PermissionMode
  outputStyle: OutputStyle
  streaming: boolean
  policyVersion: string
  /** 实际装配出的静态系统提示词全文（只取哈希与长度，不落正文）。 */
  systemPrompt: string
  /** 本轮下发给模型的工具规格。 */
  tools: readonly ToolSpec[]
  /** 未激活的延迟工具名。 */
  deferredTools: readonly string[]
  skills: ReadonlyArray<{ name: string; fingerprint: string }>
  /** 规则文件；路径应已归一化为相对工作区根。 */
  rules: ReadonlyArray<{ path: string; sha256: string }>
  projectMemorySha256?: string
  mcpServers: readonly string[]
  sandbox: string
  checks: readonly string[]
}

/** 由当前生效配置计算 `task.environment` 载荷。确定性：入参数组顺序不影响结果。 */
export function buildTaskEnvironment(input: TaskEnvironmentInput): TaskEnvironmentPayload {
  const tools = [...input.tools]
    .map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
    }))
    .sort((left, right) => compareText(left.name, right.name))
  const deferredTools = [...input.deferredTools].sort(compareText)
  const skills = [...input.skills]
    .map((skill) => ({ name: skill.name, fingerprint: skill.fingerprint }))
    .sort(
      (left, right) =>
        compareText(left.name, right.name) || compareText(left.fingerprint, right.fingerprint),
    )
  const rules = [...input.rules]
    .map((rule) => ({ path: rule.path, sha256: rule.sha256 }))
    .sort((left, right) => compareText(left.path, right.path))
  const mcpServers = [...input.mcpServers].sort(compareText)
  const checks = [...input.checks].sort(compareText)

  const promptVersion = sha256(input.systemPrompt).slice(0, FINGERPRINT_LEN)
  const toolsetFingerprint = shortHash({ specs: tools, deferred: deferredTools })

  const identity = {
    promptVersion,
    toolsetFingerprint,
    policyVersion: input.policyVersion,
    agentVersion: input.agentVersion,
    model: input.model,
    provider: input.provider,
    mode: input.mode,
    permissionMode: input.permissionMode,
    outputStyle: input.outputStyle,
    streaming: input.streaming,
    sandbox: input.sandbox,
    tools: tools.map((tool) => tool.name),
    deferredTools,
    skills,
    rules,
    ...(input.projectMemorySha256 !== undefined
      ? { projectMemorySha256: input.projectMemorySha256 }
      : {}),
    mcpServers,
    checks,
  }

  return {
    configFingerprint: shortHash(identity),
    ...identity,
    promptChars: input.systemPrompt.length,
  }
}
