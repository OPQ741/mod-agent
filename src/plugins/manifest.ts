/**
 * 插件 bundle 的声明格式（ADR 2026-12-11 · 决策 2）。
 *
 * 为什么是"bundle"而不是"plugin 框架"：扩展面每多一层，就多一层权限与兼容性
 * 责任。当前真正需要的只有两件事 —— **多一份技能目录**、**多几个 MCP server**。
 * 两者都是数据，不引入可执行代码，也就不需要新增安全边界。
 *
 * 明确不做：
 * - 不做**函数级 mod**：Node 的 `vm` 不是安全边界，进程内加载第三方代码等于把
 *   权限模型交给对方；
 * - 不做**命令型 hook**：`hooks` 能改写入参、能跑任意命令，语义与权限绑定，
 *   必须单独设计审批，不能顺手挂在 bundle 上；
 * - 不做版本求解：`version` 只是记录，冲突靠**同名不覆盖 + 告警**处理。
 */

import { z } from 'zod'

import { McpServersSchema } from '../config/settings.js'

/** bundle 名进日志、告警与技能来源标签，所以限制成稳定 slug。 */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

export const PluginManifestSchema = z
  .object({
    name: z.string().min(1).max(64).regex(NAME_PATTERN, 'bundle 名只允许小写字母、数字与 ._-'),
    version: z.string().default('0.0.0'),
    description: z.string().optional(),
    /**
     * 相对 bundle 根的技能目录列表；每个目录下的子目录是 `<skill>/SKILL.md`。
     * 允许一个 bundle 提供多个目录，是为了让"团队技能包"与"个人技能包"各自成目录。
     */
    skills: z.array(z.string().min(1)).default([]),
    /** 与 settings 里 `mcpServers` 同形状；启动仍要过一遍 MCP 启动审批。 */
    mcpServers: McpServersSchema.default({}),
  })
  .strict()

export type PluginManifest = z.infer<typeof PluginManifestSchema>
