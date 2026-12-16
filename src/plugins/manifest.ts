/**
 * 插件 bundle 的声明格式（ADR 2026-12-11 · 决策 2）。
 *
 * bundle 只提供两类数据：额外的技能目录和 MCP server，不含可执行代码，不新增安全边界。
 *
 * 不支持：
 * - 函数级 mod：Node 的 `vm` 不是安全边界；
 * - 命令型 hook：能改写入参、执行命令，需单独设计审批；
 * - 版本求解：`version` 仅作记录，冲突按同名不覆盖并告警处理。
 */

import { z } from 'zod'

import { McpServersSchema } from '../config/settings'

/** bundle 名会进日志、告警与技能来源标签，限制为 slug。 */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

export const PluginManifestSchema = z
  .object({
    name: z.string().min(1).max(64).regex(NAME_PATTERN, 'bundle 名只允许小写字母、数字与 ._-'),
    version: z.string().default('0.0.0'),
    description: z.string().optional(),
    /** 相对 bundle 根的技能目录列表，每个目录下是 `<skill>/SKILL.md`。 */
    skills: z.array(z.string().min(1)).default([]),
    /** 与 settings 的 `mcpServers` 同形状，启动仍需审批。 */
    mcpServers: McpServersSchema.default({}),
  })
  .strict()

export type PluginManifest = z.infer<typeof PluginManifestSchema>
