/**
 * `agent.spawn`：只读侦察子 Agent。
 *
 * 首版刻意只做一条窄路径：给一个独立任务、只给读工具、只回摘要。
 * 不做可写子 Agent，也不允许子 Agent 继续派生 —— 递归多 Agent 的取消、
 * 预算和审批账本都还没准备好，先不开放。
 */

import { z } from "zod"

import type { AgentTool, ToolExecutionContext } from "../../shared/contracts.js"

const SpawnInput = z.object({
  task: z.string().min(1).max(2_000).describe("子 Agent 要独立调查的问题；只给结论所需的信息"),
  maxRounds: z.number().int().positive().max(20).default(8).describe("子 Agent 最大轮次"),
})
export type SpawnInput = z.infer<typeof SpawnInput>

export interface SubagentResult {
  childTaskId: string
  status: "completed" | "failed" | "blocked"
  summary: string
  changedFiles: string[]
  turns: number
  usage?: {
    inputTokens: number
    outputTokens: number
    costUsd: number
  }
}

export interface SubagentRunner {
  spawn(input: SpawnInput, ctx: ToolExecutionContext): Promise<SubagentResult>
}

export const SUBAGENT_READ_ONLY_TOOLS = [
  "repo.list_files",
  "repo.read_file",
  "repo.search_text",
  "repo.symbols",
  "repo.definition",
  "repo.read_diff",
  "repo.git_status",
] as const

export function createSubagentTool(runner: SubagentRunner): AgentTool<SpawnInput> {
  return {
    name: "agent.spawn",
    description:
      "Spawn a read-only sub-agent with an isolated context. Use it for independent reconnaissance (find call sites, map a module, summarize a large area) when the parent does not need the child's raw transcript. The child cannot write files, run commands, use MCP/browser tools, or spawn another sub-agent; it returns a short summary plus changedFiles (always empty in this version).",
    inputSchema: SpawnInput,
    risk: "external_side_effect",
    idempotency: "non_idempotent",
    timeoutMs: 120_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    async execute(input, ctx) {
      return runner.spawn(input, ctx)
    },
  }
}
