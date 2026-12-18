/**
 * 编辑类内置工具（code-editing.md §2 / §2.1）。
 *
 * 默认档是 search-and-replace（code-editing.md §2.2）：行号编辑会被插入位移打乱，
 * AST 编辑在语法损坏的文件上会报错，unified diff 对格式敏感，
 * 整文件重写在大文件上费 token 且容易漏改。
 *
 * search-and-replace 的另一个优点是防幻觉：模型给出文件中不存在的字符串会直接失败，
 * 促使它重读；整文件重写则会把错误内容静默写入。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { AgentTool, ToolExecutionContext } from '../../shared/contracts'
import { AppError } from '../../shared/errors'
import type { PathGuard } from '../../policy/pathguard'
import { validateStructuredFile } from '../../patch/edit'
import { diffText } from '../../patch/diff'

const AbsolutePath = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value), {
    message: 'path must be an absolute path (relative paths are never accepted)',
  })

interface EditToolDeps {
  pathGuard: PathGuard
}

/* ------------------------------------------------------------------ *
 * repo.edit_file
 * ------------------------------------------------------------------ */

const EditFileInputSchema = z.object({
  path: AbsolutePath,
  oldString: z.string().min(1, 'oldString must not be empty'),
  newString: z.string(),
  /** 显式放开批量替换；默认要求恰好匹配一次。 */
  allowMultiple: z.boolean().default(false),
})
type EditFileInput = z.infer<typeof EditFileInputSchema>

export function createEditFileTool(deps: EditToolDeps): AgentTool<EditFileInput> {
  return {
    name: 'repo.edit_file',
    description:
      'Replace an exact string in an existing file (search-and-replace). The file must have been read with repo.read_file in this session. oldString must match exactly once unless allowMultiple is true — this is the primary guard against hallucinated edits.',
    inputSchema: EditFileInputSchema,
    risk: 'workspace_write',
    idempotency: 'keyed',
    timeoutMs: 15_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyPaths: (input) => [input.path],
    async validate(input, ctx) {
      // 在读盘/审批之前先检查：文件必须存在且本次任务已读过。否则用户先点了允许，
      // 执行阶段才报 READ_BEFORE_EDIT，既意外又多一次无用的审批。
      const guard = await deps.pathGuard.assertWritable(input.path)
      if (!(await fileExists(guard.path))) {
        throw new AppError(
          'READ_BEFORE_EDIT',
          `File not found: ${guard.path}. Create it with write_file instead of edit_file.`,
        )
      }
      await assertReadAndFresh(guard.path, ctx)
    },
    async execute(input, ctx: ToolExecutionContext) {
      const guard = await deps.pathGuard.assertWritable(input.path)
      if (guard.needsApproval) {
        // 看似数据、实为代码的位置：不静默写，抛给策略层走审批
        throw new AppError('TOOL_PERMISSION_DENIED', guard.reason ?? 'Path requires approval')
      }

      const outcome = await ctx.editEngine.replace({
        path: guard.path,
        oldString: input.oldString,
        newString: input.newString,
        allowMultiple: input.allowMultiple,
      })

      // 结构化配置保护：改完必须仍是合法 JSON
      const structured = validateStructuredFile(outcome.path, outcome.content)
      if (!structured.ok) {
        throw new AppError('PATCH_CONFLICT', `${structured.error} The file was NOT written.`)
      }

      const before = await fs.readFile(outcome.path, 'utf8').catch(() => '')
      await fs.writeFile(outcome.path, outcome.content, 'utf8')
      await ctx.editEngine.recordWrite(outcome.path, outcome.content)
      ctx.trackWrite(outcome.path)
      // 前后内容交给主循环，由它决定事件里放多少 diff
      ctx.trackChange?.({ path: outcome.path, before, after: outcome.content })

      const diff = diffText(before, outcome.content, outcome.path)
      return {
        path: outcome.path,
        matches: outcome.matches,
        additions: diff.additions,
        deletions: diff.deletions,
        baseHash: outcome.baseHash,
        newHash: outcome.newHash,
        note: `Edited ${outcome.path} (+${diff.additions}/-${diff.deletions}).`,
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * repo.write_file
 * ------------------------------------------------------------------ */

const WriteFileInputSchema = z.object({
  path: AbsolutePath,
  content: z.string(),
  /** 覆盖已有文件时必须为 true（防止误覆盖）。 */
  overwrite: z.boolean().default(false),
  /** 大文件整写上限（字节）。 */
  maxBytes: z.number().int().positive().max(2_000_000).default(64_000),
})
type WriteFileInput = z.infer<typeof WriteFileInputSchema>

export function createWriteFileTool(deps: EditToolDeps): AgentTool<WriteFileInput> {
  return {
    name: 'repo.write_file',
    description:
      'Create a new file, or fully rewrite a small existing one. For existing files larger than maxBytes, use repo.edit_file instead — wholesale rewrites of large files risk dropping code you did not intend to change.',
    inputSchema: WriteFileInputSchema,
    risk: 'workspace_write',
    idempotency: 'keyed',
    timeoutMs: 15_000,
    isReadOnly: false,
    isConcurrencySafe: () => false,
    policyPaths: (input) => [input.path],
    async validate(input, ctx) {
      if (input.content.length > input.maxBytes) {
        throw new AppError(
          'FILE_TOO_LARGE',
          `Content is ${input.content.length} bytes, over maxBytes=${input.maxBytes}. Use repo.edit_file for incremental changes.`,
        )
      }
      // 覆盖已有文件时，把“必须先读”和 overwrite 约定提前到审批前检查。
      const guard = await deps.pathGuard.assertWritable(input.path)
      if (!(await fileExists(guard.path))) return
      if (!input.overwrite) {
        throw new AppError(
          'PATCH_CONFLICT',
          `${guard.path} already exists. Pass overwrite:true to replace it, or use repo.edit_file for a targeted change.`,
        )
      }
      await assertReadAndFresh(guard.path, ctx)
    },
    async execute(input, ctx: ToolExecutionContext) {
      const guard = await deps.pathGuard.assertWritable(input.path)
      if (guard.needsApproval) {
        throw new AppError('TOOL_PERMISSION_DENIED', guard.reason ?? 'Path requires approval')
      }

      const exists = await fileExists(guard.path)
      if (exists && !input.overwrite) {
        throw new AppError(
          'PATCH_CONFLICT',
          `${guard.path} already exists. Pass overwrite:true to replace it, or use repo.edit_file for a targeted change.`,
        )
      }

      const structured = validateStructuredFile(guard.path, input.content)
      if (!structured.ok) {
        throw new AppError('PATCH_CONFLICT', `${structured.error} The file was NOT written.`)
      }

      const before = exists ? await fs.readFile(guard.path, 'utf8').catch(() => '') : ''
      // 走 `EditEngine.writeWhole` 而不是直接 `fs.writeFile`：它对已有文件强制
      // read-before-edit 与 mtime 校验，并拒绝超过 maxBytes 的整写。直接写会绕过这些护栏。
      const outcome = await ctx.editEngine.writeWhole(guard.path, input.content, {
        maxBytes: input.maxBytes,
      })
      await fs.mkdir(path.dirname(guard.path), { recursive: true })
      await fs.writeFile(guard.path, outcome.content, 'utf8')
      await ctx.editEngine.recordWrite(guard.path, outcome.content)
      ctx.trackWrite(guard.path)
      ctx.trackChange?.({ path: guard.path, before, after: input.content })

      const diff = diffText(before, input.content, guard.path)
      return {
        path: guard.path,
        created: !exists,
        additions: diff.additions,
        deletions: diff.deletions,
        note: exists
          ? `Rewrote ${guard.path} (+${diff.additions}/-${diff.deletions}).`
          : `Created ${guard.path} (${diff.additions} lines).`,
      }
    },
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** 审批前预检：目标必须已读，且 mtime 仍与读取时一致。 */
async function assertReadAndFresh(resolved: string, ctx: ToolExecutionContext): Promise<void> {
  const record = ctx.editEngine.readRecord(resolved)
  if (!record) {
    throw new AppError(
      'READ_BEFORE_EDIT',
      `Please read ${resolved} before editing it. This guarantees the edit is based on current content, not stale memory.`,
    )
  }
  const stat = await fs.stat(resolved)
  if (Math.floor(stat.mtimeMs) !== Math.floor(record.mtimeMs)) {
    throw new AppError(
      'MTIME_CHANGED',
      `${resolved} changed on disk after you read it (mtime ${record.mtimeMs} → ${stat.mtimeMs}). ` +
        'Re-read the file and redo the edit; refusing to overwrite external changes.',
    )
  }
}
