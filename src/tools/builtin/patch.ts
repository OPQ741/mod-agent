/**
 * `repo.apply_patch`：补丁生成与应用。
 *
 * 两种互斥入参：
 * - `patch`：标准 unified diff 文本（路径相对工作区根，不接受绝对路径与 `..`，
 *   不支持重命名 / 二进制 / 删除文件），按 hunk 上下文应用；
 * - `edits`：精确 search-and-replace 列表（与 `repo.edit_file` 同一套引擎校验）。
 *
 * `dryRun: true` 时只校验并返回生成的 unified diff，不写盘。非 dryRun 时：
 * 1. 已存在的文件必须先在本任务里用 `repo.read_file` 读过且 mtime 未变（read-before-edit）；
 * 2. 所有目标文件在内存里全部算完并通过 JSON/JSONC 结构校验后才统一写盘，
 *    任何一个 hunk / 文件失败都不会留下半应用的改动；
 * 3. 写盘后刷新已读表并上报 `trackChange`，让主循环生成 `file.changed`。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import type { AgentTool, ToolExecutionContext } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import type { PathGuard } from '../../policy/pathguard'
import { validateStructuredFile } from '../../patch/edit'
import {
  applyFilePatch,
  createFilePatch,
  parseUnifiedDiff,
  type ParsedFilePatch,
} from '../../patch/apply'

const AbsolutePath = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value), {
    message: 'path must be an absolute path (relative paths are never accepted)',
  })

const EditSpecSchema = z.object({
  path: AbsolutePath,
  oldString: z.string().min(1, 'oldString must not be empty'),
  newString: z.string(),
  allowMultiple: z.boolean().default(false),
})

const RepoApplyPatchInputSchema = z.object({
  patch: z
    .string()
    .min(1)
    .max(200_000)
    .describe(
      'Unified diff text (--- / +++ / @@ hunks). Paths are workspace-relative ' +
        '(optional a/ b/ prefixes); absolute paths, "..", renames, binaries and file deletion ' +
        '(+++ /dev/null) are rejected. Use "--- /dev/null" to create a new file.',
    )
    .optional(),
  edits: z
    .array(EditSpecSchema)
    .min(1)
    .max(20)
    .describe(
      'Exact search-and-replace edits (same rules as repo.edit_file: each path once per call, ' +
        'oldString must match exactly once unless allowMultiple is true). Mutually exclusive with `patch`.',
    )
    .optional(),
  dryRun: z
    .boolean()
    .default(false)
    .describe(
      'When true, validate everything and return the generated unified diff without writing.',
    ),
})
type RepoApplyPatchInput = z.infer<typeof RepoApplyPatchInputSchema>

export interface ApplyPatchDeps {
  pathGuard: PathGuard
}

interface TargetFile {
  abs: string
  rel: string
  existed: boolean
  before: string | null
  after: string
  additions: number
  deletions: number
}

/** 把 patch 里的路径规范成工作区相对 POSIX 路径；越界直接拒绝。 */
export function toWorkspaceRelative(raw: string): string {
  const portable = raw.replace(/\\/gu, '/')
  if (
    portable.length === 0 ||
    portable.startsWith('/') ||
    /^[a-zA-Z]:/u.test(portable) ||
    portable.includes(String.fromCharCode(0)) ||
    portable.split('/').includes('..')
  ) {
    throw new AppError(
      'PATH_POLICY_VIOLATION',
      `Patch path must be workspace-relative and stay inside the workspace: ${raw}`,
    )
  }
  const normalized = path.posix.normalize(portable)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new AppError('PATH_POLICY_VIOLATION', `Patch path must stay inside the workspace: ${raw}`)
  }
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

function toRelPosix(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join('/')
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** 与 repo.edit_file 相同的审批前预检：目标必须已读，且 mtime 仍与读取时一致。 */
async function assertReadAndFresh(resolved: string, ctx: ToolExecutionContext): Promise<void> {
  const record = ctx.editEngine.readRecord(resolved)
  if (!record) {
    throw new AppError(
      'READ_BEFORE_EDIT',
      `Please read ${resolved} with repo.read_file before patching it. This guarantees the patch is applied to current content, not stale memory.`,
    )
  }
  const stat = await fs.stat(resolved)
  if (Math.floor(stat.mtimeMs) !== Math.floor(record.mtimeMs)) {
    throw new AppError(
      'MTIME_CHANGED',
      `${resolved} changed on disk after you read it (mtime ${record.mtimeMs} → ${stat.mtimeMs}). ` +
        'Re-read the file and redo the patch; refusing to overwrite external changes.',
    )
  }
}

function assertPatchShape(files: readonly ParsedFilePatch[]): void {
  const seen = new Set<string>()
  for (const file of files) {
    const rel = toWorkspaceRelative(file.newPath)
    if (file.oldPath !== null && toWorkspaceRelative(file.oldPath) !== rel) {
      throw new AppError(
        'PATCH_PARSE_ERROR',
        `Renaming files via patch is not supported: ${file.oldPath} -> ${file.newPath}`,
      )
    }
    if (seen.has(rel)) {
      throw new AppError(
        'INVALID_INPUT',
        `Patch contains multiple sections for ${rel}; combine them into one file section`,
      )
    }
    seen.add(rel)
  }
}

export function createApplyPatchTool(deps: ApplyPatchDeps): AgentTool<RepoApplyPatchInput> {
  async function planFromPatch(
    patchText: string,
    ctx: ToolExecutionContext,
    dryRun: boolean,
  ): Promise<TargetFile[]> {
    const files = parseUnifiedDiff(patchText)
    assertPatchShape(files)
    const targets: TargetFile[] = []
    for (const file of files) {
      const rel = toWorkspaceRelative(file.newPath)
      const guard = await deps.pathGuard.assertWritable(path.resolve(deps.pathGuard.root, rel))
      if (guard.needsApproval) {
        throw new AppError('TOOL_PERMISSION_DENIED', guard.reason ?? 'Path requires approval')
      }
      const exists = await fileExists(guard.path)
      let original: string | null
      if (file.oldPath === null) {
        if (exists) {
          throw new AppError(
            'PATCH_CONFLICT',
            `${rel} already exists; a new-file patch cannot overwrite it. Use a regular patch.`,
          )
        }
        original = null
      } else {
        if (!exists) {
          throw new AppError(
            'PATCH_CONFLICT',
            `${rel} does not exist; use "--- /dev/null" for a new-file patch`,
          )
        }
        original = await fs.readFile(guard.path, 'utf8')
      }
      // dryRun 不写盘，不要求先读；真正应用前必须已读且 mtime 未变
      if (!dryRun && file.oldPath !== null) await assertReadAndFresh(guard.path, ctx)

      const outcome = applyFilePatch(original, file)
      const structured = validateStructuredFile(guard.path, outcome.content)
      if (!structured.ok) {
        throw new AppError('PATCH_CONFLICT', `${structured.error} Nothing was written.`)
      }
      targets.push({
        abs: guard.path,
        rel,
        existed: exists,
        before: original,
        after: outcome.content,
        additions: outcome.additions,
        deletions: outcome.deletions,
      })
    }
    return targets
  }

  async function planFromEdits(
    edits: readonly z.infer<typeof EditSpecSchema>[],
    ctx: ToolExecutionContext,
  ): Promise<TargetFile[]> {
    const seen = new Set<string>()
    const targets: TargetFile[] = []
    for (const edit of edits) {
      const guard = await deps.pathGuard.assertWritable(edit.path)
      if (guard.needsApproval) {
        throw new AppError('TOOL_PERMISSION_DENIED', guard.reason ?? 'Path requires approval')
      }
      if (seen.has(guard.path)) {
        throw new AppError(
          'INVALID_INPUT',
          `edits contains multiple entries for ${guard.path}; merge them into one edit or make separate calls`,
        )
      }
      seen.add(guard.path)
      if (!(await fileExists(guard.path))) {
        throw new AppError(
          'READ_BEFORE_EDIT',
          `File not found: ${guard.path}. Create it with repo.write_file or a "--- /dev/null" patch.`,
        )
      }
      await assertReadAndFresh(guard.path, ctx)
      const before = await fs.readFile(guard.path, 'utf8')
      const outcome = await ctx.editEngine.replace({
        path: guard.path,
        oldString: edit.oldString,
        newString: edit.newString,
        allowMultiple: edit.allowMultiple,
      })
      const structured = validateStructuredFile(guard.path, outcome.content)
      if (!structured.ok) {
        throw new AppError('PATCH_CONFLICT', `${structured.error} Nothing was written.`)
      }
      targets.push({
        abs: guard.path,
        rel: toRelPosix(deps.pathGuard.root, guard.path),
        existed: true,
        before,
        after: outcome.content,
        additions: outcome.additions,
        deletions: outcome.deletions,
      })
    }
    return targets
  }

  return {
    name: 'repo.apply_patch',
    description:
      'Create and apply code patches atomically. Provide exactly one of: `patch` — a unified diff ' +
      'with workspace-relative paths (no absolute paths, no "..", no renames/binaries/deletions; ' +
      '"--- /dev/null" creates a file); or `edits` — exact search-and-replace edits with the same ' +
      'rules as repo.edit_file. With dryRun:true it validates everything and returns the generated ' +
      'unified diff without writing. Before a real apply, every existing target must have been read ' +
      'with repo.read_file in this session; nothing is written if any hunk or file fails, and ' +
      'JSON/JSONC results are validated. Read-only in dryRun.',
    inputSchema: RepoApplyPatchInputSchema,
    risk: 'workspace_write',
    idempotency: 'keyed',
    timeoutMs: 30_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyPaths: (input) => {
      try {
        if (input.edits) return input.edits.map((edit) => edit.path)
        if (input.patch !== undefined) {
          return parseUnifiedDiff(input.patch).map((file) =>
            path.resolve(deps.pathGuard.root, toWorkspaceRelative(file.newPath)),
          )
        }
      } catch {
        // 非法入参由 validate 拒绝；这里只负责向策略层提供路径
      }
      return []
    },
    async validate(input, ctx) {
      const hasPatch = input.patch !== undefined
      const hasEdits = input.edits !== undefined
      if (hasPatch === hasEdits) {
        throw new AppError(
          'INVALID_INPUT',
          'Provide exactly one of `patch` (unified diff) or `edits` (search-and-replace list).',
        )
      }
      if (hasPatch) {
        const files = parseUnifiedDiff(input.patch ?? '')
        assertPatchShape(files)
        for (const file of files) {
          const rel = toWorkspaceRelative(file.newPath)
          const guard = await deps.pathGuard.assertWritable(path.resolve(deps.pathGuard.root, rel))
          if (guard.needsApproval) {
            throw new AppError('TOOL_PERMISSION_DENIED', guard.reason ?? 'Path requires approval')
          }
          if (input.dryRun) continue
          const exists = await fileExists(guard.path)
          if (file.oldPath === null) {
            if (exists) {
              throw new AppError(
                'PATCH_CONFLICT',
                `${rel} already exists; a new-file patch cannot overwrite it.`,
              )
            }
          } else {
            if (!exists) {
              throw new AppError(
                'PATCH_CONFLICT',
                `${rel} does not exist; use "--- /dev/null" for a new-file patch`,
              )
            }
            await assertReadAndFresh(guard.path, ctx)
          }
        }
        return
      }

      const seen = new Set<string>()
      for (const edit of input.edits ?? []) {
        const guard = await deps.pathGuard.assertWritable(edit.path)
        if (guard.needsApproval) {
          throw new AppError('TOOL_PERMISSION_DENIED', guard.reason ?? 'Path requires approval')
        }
        if (seen.has(guard.path)) {
          throw new AppError(
            'INVALID_INPUT',
            `edits contains multiple entries for ${guard.path}; merge them into one edit or make separate calls`,
          )
        }
        seen.add(guard.path)
        if (!(await fileExists(guard.path))) {
          throw new AppError(
            'READ_BEFORE_EDIT',
            `File not found: ${guard.path}. Create it with repo.write_file or a "--- /dev/null" patch.`,
          )
        }
        await assertReadAndFresh(guard.path, ctx)
      }
    },
    async execute(input, ctx) {
      const targets =
        input.patch !== undefined
          ? await planFromPatch(input.patch, ctx, input.dryRun)
          : await planFromEdits(input.edits ?? [], ctx)

      const files = targets.map((target) => ({
        path: target.abs,
        relativePath: target.rel,
        created: !target.existed,
        additions: target.additions,
        deletions: target.deletions,
      }))

      if (input.dryRun) {
        const diff = targets
          .map((target) => createFilePatch(target.rel, target.before, target.after))
          .join('')
        return { applied: false, dryRun: true, files, diff }
      }

      for (const target of targets) {
        if (!target.existed) await fs.mkdir(path.dirname(target.abs), { recursive: true })
        await fs.writeFile(target.abs, target.after, 'utf8')
        await ctx.editEngine.recordWrite(target.abs, target.after)
        ctx.trackWrite(target.abs)
        ctx.trackChange?.({
          path: target.abs,
          before: target.before ?? '',
          after: target.after,
        })
      }

      return {
        applied: true,
        dryRun: false,
        files,
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      }
    },
  }
}
