/**
 * 分层边界规则表（architecture-layers.md §2 / §4、AGENTS.md §7、codebase-map.md §5）。
 *
 * 为什么单独成文件：18 个目录各一组 `no-restricted-imports`，写在 flat config 里会让
 * `eslint.config.ts` 从 60 行涨到 430 行，反而看不出规则本身。这里用一张表描述
 * "谁不能依赖谁"，config 只负责 `...boundaryConfigs()`。
 *
 * 两条约定：
 * 1. 规则只覆盖**今天成立**的边。现状全部满足，以后谁写出反向依赖就会在 CI 红。
 *    历史上留白的 4 条借道（store→model、tools→model、validation→tools、model→config）
 *    已于 2026-12-15 全部消除并收紧，见 architecture-layers.md §4；以后新增跨层能力时
 *    先看该节，不要直接把规则改松。
 * 2. `../x/*` 与 `../../x/*` 都要生成：`tools/builtin/` 比别的层深一层，只写单层前缀会漏掉
 *    `repo.ts`、`edit.ts` 这类文件。
 *
 * `cli/` 没有反向依赖规则是刻意的：它是装配器，必须能触达各层（见 architecture-layers.md §4）。
 */

import type { Linter } from 'eslint'

/** 所有层。`shared` 之外的一切都不得被 `shared` 依赖。 */
const ALL_LAYERS = [
  'cli',
  'config',
  'context',
  'mcp',
  'model',
  'observability',
  'patch',
  'plugins',
  'policy',
  'runtime',
  'sandbox',
  'sdk',
  'shared',
  'skills',
  'store',
  'tools',
  'validation',
  'worktree',
]

/** 除指定层以外的全部层。 */
const except = (...allowed: string[]): string[] =>
  ALL_LAYERS.filter((layer) => !allowed.includes(layer))

/** 一条分层边界规则（见下方 `BOUNDARIES` 的字段说明）。 */
interface BoundaryRule {
  files: string[]
  forbidLayers?: string[]
  forbidBuiltins?: string[]
  forbidFiles?: string[]
  reason?: string
  builtinReason?: string
  fileReason?: string
}

/**
 * 每条记录 = 一组文件 + 它们不能依赖的东西。
 *
 * - `forbidLayers`：不得 import 的层（相对路径）
 * - `forbidBuiltins`：不得 import 的 Node 内置模块
 * - `forbidFiles`：精确到文件的引用（例：厂商适配器）
 * - `reason`：跨层报错文案；`builtinReason` / `fileReason` 可按需覆盖
 */
const BOUNDARIES: BoundaryRule[] = [
  {
    files: ['src/runtime/**/*.ts'],
    forbidLayers: ['cli', 'sdk'],
    forbidBuiltins: ['node:fs', 'node:child_process'],
    forbidFiles: ['../model/providers/anthropic.js', '../model/providers/openai-compat.js'],
    reason: 'runtime 是内核，不得反向依赖前端（cli / sdk）。',
    builtinReason:
      'runtime 不得直接读盘或起子进程：workspace I/O 与命令执行都要经注入的接口（architecture.md §5）。',
    fileReason: 'runtime 只能经 ModelGateway 调模型，不得直接引用厂商适配器（ADR-6）。',
  },
  {
    // 两处已知例外：`loop/artifacts.ts` 落产物、`runtime.ts` 写计划文件与解析工作区路径时直接用了 `node:fs`。
    // 产物落盘已经收进 `loop/artifacts.ts` 一个文件（原来散在 `loop.ts`），将来接注入式
    // `WorkspaceIo` 只需要替换这两处。
    // 正确的修法是把这些 workspace I/O 抽成注入的 `WorkspaceIo`（属于行为改造，不在边界规则范围内）。
    // 本块必须排在 runtime 之后：flat config 里后匹配到的同名规则整体替换前一条，所以要重列其余规则。
    files: ['src/runtime/loop/artifacts.ts', 'src/runtime/runtime.ts'],
    forbidLayers: ['cli', 'sdk'],
    forbidBuiltins: ['node:child_process'],
    forbidFiles: ['../model/providers/anthropic.js', '../model/providers/openai-compat.js'],
    reason: 'runtime 是内核，不得反向依赖前端（cli / sdk）。',
    builtinReason: 'runtime 不得直接起子进程：命令执行一律经 sandbox（architecture.md §5）。',
    fileReason: 'runtime 只能经 ModelGateway 调模型，不得直接引用厂商适配器（ADR-6）。',
  },
  {
    files: ['src/shared/**/*.ts'],
    forbidLayers: except('shared'),
    forbidBuiltins: [
      'node:fs',
      'node:child_process',
      'node:http',
      'node:https',
      'node:net',
      'node:os',
    ],
    reason: 'shared 是叶子层，不得反向依赖任何上层模块（codebase-map.md §5）。',
    builtinReason: 'shared 是纯函数层：不读盘、不起进程、不发网络请求。',
  },
  {
    files: ['src/store/**/*.ts'],
    forbidLayers: except('shared'),
    reason: 'store 只应依赖 shared：上层逻辑不得下沉进持久化层（消息契约已下沉 shared/message）。',
  },
  {
    files: ['src/model/**/*.ts'],
    forbidLayers: except('shared', 'model'),
    reason:
      'model 只应依赖 shared：适配器不承载业务编排（端点校验已下沉 shared/url，落盘归 cli）。',
  },
  {
    files: ['src/policy/**/*.ts'],
    forbidLayers: except('shared', 'policy', 'config'),
    reason: 'policy 不得依赖上层：判定必须能脱离 runtime 与工具实现独立测试（ADR-8）。',
  },
  {
    files: ['src/context/**/*.ts'],
    forbidLayers: except('shared', 'context', 'model', 'observability'),
    reason: 'context 只装配上下文，不驱动执行、不判权限。',
  },
  {
    files: ['src/tools/**/*.ts'],
    forbidLayers: except('shared', 'tools', 'policy', 'patch', 'observability', 'context'),
    reason: 'tools 不得反向依赖 runtime / sandbox / store：执行入口只由 runtime 调用。',
  },
  {
    files: ['src/sandbox/**/*.ts'],
    forbidLayers: except('shared', 'sandbox', 'policy', 'config'),
    reason: 'sandbox 不应感知任务、模型与工具：它只执行收到且通过策略的结构化请求。',
  },
  {
    files: ['src/validation/**/*.ts'],
    forbidLayers: except('shared', 'validation'),
    reason:
      'validation 只产出检查报告，不反向依赖 runtime 与 tools（失败摘要已下沉 shared/failure-summary）。',
  },
  {
    files: ['src/mcp/**/*.ts'],
    forbidLayers: except('shared', 'mcp', 'sandbox'),
    reason: 'mcp 只负责传输与工具适配，不参与编排与判定。',
  },
  {
    files: ['src/sdk/**/*.ts'],
    forbidLayers: except(
      'shared',
      'sdk',
      'runtime',
      'model',
      'config',
      'observability',
      'validation',
    ),
    reason: 'sdk 与 CLI 平级：两者都只能经 runtime 内核（ADR-10）。',
  },
  {
    files: ['src/plugins/**/*.ts'],
    forbidLayers: except('shared', 'plugins', 'config', 'mcp'),
    reason:
      'plugins 只做声明式 bundle 的发现与合并：允许 shared / config / mcp，不得反向依赖 runtime / tools 等上层。',
  },
  {
    files: [
      'src/config/**/*.ts',
      'src/observability/**/*.ts',
      'src/patch/**/*.ts',
      'src/skills/**/*.ts',
      'src/worktree/**/*.ts',
    ],
    forbidLayers: except('shared', 'config', 'observability', 'patch', 'skills', 'worktree'),
    reason: '该层只应依赖 shared：需要上层能力时应由调用方注入。',
  },
]

/**
 * 生成 flat config 片段数组。
 *
 * `no-restricted-imports` 的 `patterns` 里，`node:fs` 这个模式同时覆盖 `node:fs/promises`，
 * 所以内置模块不要重复列，否则同一行会报两次。
 */
export function boundaryConfigs(): Linter.Config[] {
  return BOUNDARIES.map((entry) => {
    const patterns: { group: string[]; message?: string }[] = []

    for (const layer of entry.forbidLayers ?? []) {
      const message = entry.reason ?? `${layer} 不在本层允许的依赖范围内。`
      patterns.push({ group: [`../${layer}/*`, `../../${layer}/*`], message })
    }
    for (const name of entry.forbidBuiltins ?? []) {
      const message = entry.builtinReason ?? entry.reason
      patterns.push(message === undefined ? { group: [name] } : { group: [name], message })
    }
    for (const file of entry.forbidFiles ?? []) {
      const message = entry.fileReason ?? entry.reason
      patterns.push(message === undefined ? { group: [file] } : { group: [file], message })
    }

    return {
      files: entry.files,
      rules: { 'no-restricted-imports': ['error', { patterns }] },
    }
  })
}
