/**
 * `agent.spawn`：只读侦察子 Agent。
 *
 * 首版刻意只做一条窄路径：给一个独立任务、只给读工具、只回摘要。
 * 不做可写子 Agent，也不允许子 Agent 继续派生 —— 递归多 Agent 的取消、
 * 预算和审批账本都还没准备好，先不开放。
 */

import { z } from 'zod'

import type { AgentTool, ToolExecutionContext } from '../../shared/contracts'

const SpawnInputSchema = z.object({
  task: z.string().min(1).max(2_000).describe('子 Agent 要独立调查的问题；只给结论所需的信息'),
  maxRounds: z.number().int().positive().max(20).default(8).describe('子 Agent 最大轮次'),
  mode: z
    .enum(['read_only', 'worktree'])
    .default('read_only')
    .describe('read_only 只读侦察；worktree 在独立 Git worktree 中允许受控改文件'),
})
export type SpawnInput = z.infer<typeof SpawnInputSchema>

export interface SubagentResult {
  childTaskId: string
  status: 'completed' | 'failed' | 'blocked'
  summary: string
  changedFiles: string[]
  turns: number
  usage?: {
    inputTokens: number
    outputTokens: number
    costUsd: number
  }
  worktree?: {
    path: string
    branch: string
    baseCommit: string
  }
}

export interface SubagentRunner {
  spawn(input: SpawnInput, ctx: ToolExecutionContext): Promise<SubagentResult>
}

export const SUBAGENT_READ_ONLY_TOOLS = [
  'repo.list_files',
  'repo.read_file',
  'repo.search_text',
  'repo.symbols',
  'repo.definition',
  'repo.read_diff',
  'repo.git_status',
] as const

/** Writable Subagents can edit only inside their dedicated Git worktree. */
export const SUBAGENT_WORKTREE_TOOLS = [
  ...SUBAGENT_READ_ONLY_TOOLS,
  'repo.write_file',
  'repo.edit_file',
] as const

export function createSubagentTool(runner: SubagentRunner): AgentTool<SpawnInput> {
  return {
    name: 'agent.spawn',
    description:
      'Spawn an isolated sub-agent. Default mode is read_only for reconnaissance. Use mode=worktree only when parallel implementation is useful: it gives the child a dedicated Git worktree and limited file-write tools; the parent must review its diff. The child cannot run shell commands, use MCP/browser tools, or spawn another sub-agent. Changes are never merged automatically.',
    inputSchema: SpawnInputSchema,
    risk: 'external_side_effect',
    idempotency: 'non_idempotent',
    timeoutMs: 300_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    async execute(input, ctx) {
      return runner.spawn(input, ctx)
    },
  }
}
