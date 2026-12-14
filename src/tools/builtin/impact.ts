/**
 * Impact analysis for changed repository files.
 *
 * 两层边：
 * 1. **导入边**：谁 import 了 changed file（文件级依赖，直接或传递）；
 * 2. **调用边**：谁在文件里调用了 changed file 绑定进来的符号（标识符 / 命名空间成员）。
 *
 * v1 的调用边不产生导入边之外的新文件——能调用就一定有导入绑定；它的独立价值是
 * 标出 `invoked`：这份受影响文件是真的调用了变更模块里的符号，还是只 import / 引用了它。
 * 不做实例类型解析：`this.method`、原型方法、工厂返回对象上的方法不在调用边里；
 * `import type` 也不产生边（实现改动不应波及纯类型使用者）。
 */
import path from 'node:path'
import { z } from 'zod'

import { repoMapIndexFor } from '../../context/repo-map'
import type { AgentTool } from '../../shared/contracts'

const RepoImpactInputSchema = z.object({
  changedPaths: z
    .array(z.string().trim().min(1).max(500))
    .min(1)
    .max(20)
    .describe('Workspace-relative paths of changed files; use forward slashes'),
  maxDepth: z.number().int().min(1).max(5).default(3),
  limit: z.number().int().min(1).max(100).default(30),
})
export type RepoImpactInput = z.infer<typeof RepoImpactInputSchema>

export interface RepoImpactDeps {
  workspaceRoot: string
  excludeDirs: readonly string[]
}

const TEST_FILE_PATTERN = /(?:^|\/)(?:__tests__\/.*|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/iu

function isTestFile(file: string): boolean {
  return TEST_FILE_PATTERN.test(file)
}

function normalizeChangedPath(value: string): string {
  const portable = value.replace(/\\/gu, '/')
  if (
    portable.startsWith('/') ||
    /^[a-zA-Z]:/u.test(portable) ||
    portable.includes(String.fromCharCode(0)) ||
    portable.split('/').includes('..')
  ) {
    throw new Error(`changed path must stay inside the workspace: ${value}`)
  }
  const normalized = path.posix.normalize(portable)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`invalid workspace-relative path: ${value}`)
  }
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

export function createRepoImpactTool(deps: RepoImpactDeps): AgentTool<RepoImpactInput> {
  return {
    name: 'repo.impact',
    description:
      'Find files that directly or transitively depend on changed files, using the import graph plus call-site detection. Each affected file is marked `invoked` when it actually calls into the changed module (identifier or namespace member); otherwise it only imports/references it. Also list affected test files. Instance-method and prototype dispatch are not type-resolved; type-only imports do not count.',
    inputSchema: RepoImpactInputSchema,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 20_000,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute(input) {
      const changedPaths = [...new Set(input.changedPaths.map(normalizeChangedPath))]
      const index = await repoMapIndexFor(deps.workspaceRoot).refresh({
        minFiles: 1,
        excludeDirs: deps.excludeDirs,
      })
      const knownPaths = new Set(index.files.map((file) => file.path))
      const missingPaths = changedPaths.filter((file) => !knownPaths.has(file))

      // 反向导入边：被依赖文件 → 导入它的文件
      const importers = new Map<string, Set<string>>()
      // 反向调用边：被调文件 → 调用它的文件
      const callers = new Map<string, Set<string>>()
      for (const file of index.files) {
        for (const dependency of file.imports) {
          const dependents = importers.get(dependency) ?? new Set<string>()
          dependents.add(file.path)
          importers.set(dependency, dependents)
        }
        for (const callee of file.calls) {
          const dependents = callers.get(callee) ?? new Set<string>()
          dependents.add(file.path)
          callers.set(callee, dependents)
        }
      }

      const changedSet = new Set(changedPaths)
      const depths = new Map<string, number>()
      const invoked = new Set<string>()
      const queue = changedPaths
        .filter((file) => knownPaths.has(file))
        .map((file) => ({ file, depth: 0 }))

      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const current = queue[cursor]
        if (!current || current.depth >= input.maxDepth) continue
        const next = [
          ...[...(importers.get(current.file) ?? [])].map((file) => ({
            file,
            viaCall: false,
          })),
          ...[...(callers.get(current.file) ?? [])].map((file) => ({
            file,
            viaCall: true,
          })),
        ]
        for (const edge of next) {
          if (changedSet.has(edge.file)) continue
          if (edge.viaCall) invoked.add(edge.file)
          const depth = current.depth + 1
          const previous = depths.get(edge.file)
          if (previous !== undefined && previous <= depth) continue
          depths.set(edge.file, depth)
          queue.push({ file: edge.file, depth })
        }
      }

      const ranked = [...depths.entries()]
        .map(([file, depth]) => ({ file, depth, invoked: invoked.has(file) }))
        .sort((a, b) => a.depth - b.depth || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
      const affectedTests = ranked.filter((entry) => isTestFile(entry.file))
      return {
        changedPaths,
        missingPaths,
        affected: ranked.slice(0, input.limit),
        truncated: ranked.length > input.limit,
        affectedTests: affectedTests.slice(0, input.limit),
        affectedTestsTruncated: affectedTests.length > input.limit,
        maxDepth: input.maxDepth,
        graphFiles: index.files.length,
      }
    },
  }
}
