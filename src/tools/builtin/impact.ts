/**
 * Import-graph impact analysis for changed repository files.
 *
 * This intentionally answers dependency impact, not semantic call-site impact:
 * it reports files that import the changed files (directly or transitively).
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
      'Find files that directly or transitively import changed files using the repository import graph. Also list affected test files to help scope regression tests. This is dependency-graph analysis, not semantic function call-site analysis.',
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

      const importers = new Map<string, Set<string>>()
      for (const file of index.files) {
        for (const dependency of file.imports) {
          const dependents = importers.get(dependency) ?? new Set<string>()
          dependents.add(file.path)
          importers.set(dependency, dependents)
        }
      }

      const changedSet = new Set(changedPaths)
      const depths = new Map<string, number>()
      const queue = changedPaths
        .filter((file) => knownPaths.has(file))
        .map((file) => ({ file, depth: 0 }))

      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const current = queue[cursor]
        if (!current || current.depth >= input.maxDepth) continue
        for (const dependent of importers.get(current.file) ?? []) {
          if (changedSet.has(dependent)) continue
          const depth = current.depth + 1
          const previous = depths.get(dependent)
          if (previous !== undefined && previous <= depth) continue
          depths.set(dependent, depth)
          queue.push({ file: dependent, depth })
        }
      }

      const ranked = [...depths.entries()]
        .map(([file, depth]) => ({ file, depth }))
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
