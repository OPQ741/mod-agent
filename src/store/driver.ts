/**
 * SQLite 驱动层：`node:sqlite` 只在这个文件里出现（ADR 2026-12-10 · 决策 1）。
 *
 * 为什么隔离：`node:sqlite` 仍是 experimental，API 没有 LTS 保证。如果直接散在
 * `sqlite.ts`（900+ 行）里，将来 Node 改 API 或要换驱动，得在一整个 Store 实现里翻。
 * 这里只暴露两件事——"打开一个库"和两个结构类型——上层不认识具体模块。
 *
 * 为什么用**结构类型**而不是 `import type { DatabaseSync } from "node:sqlite"`：
 * 1. 类型层也不该绑到 experimental 模块（旧 `@types/node` 上会直接编译失败）；
 * 2. 结构契约只有三个方法，换成 `better-sqlite3` 这类驱动时更容易对齐差异。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

export interface StatementSyncLike {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface DatabaseSyncLike {
  exec(sql: string): void
  prepare(sql: string): StatementSyncLike
  close(): void
}

/**
 * 打开结果。
 *
 * 判别式联合而不是"两个都可选"：`{ db?: X; reason?: string }` 允许"既没 db 也没原因"
 * 这种无意义状态，调用方只能靠 `!opened.db` 后再对 `reason` 兜底。现在两个分支
 * 各自完整，`if (!opened.db)` 之后 `reason` 一定是字符串。
 */
export type OpenDatabaseResult =
  { db: DatabaseSyncLike; reason?: undefined } | { db?: undefined; reason: string }

/** 驱动不可用时的版本提示。和 `package.json` 的 `engines.node` 一起看。 */
const MIN_NODE_HINT = '需要 Node >= 22.5'

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 打开（必要时创建）一个 SQLite 文件。
 *
 * 失败不抛异常而是返回 `reason`：用户需要"是该升级 Node，还是目录没权限"这种
 * 能行动的提示，而不是一个栈。真正迁移失败仍然抛——那属于程序缺陷，不是环境问题。
 */
export async function openDatabase(file: string): Promise<OpenDatabaseResult> {
  let ctor: (new (file: string) => DatabaseSyncLike) | undefined
  try {
    const mod: unknown = await import('node:sqlite')
    ctor = (mod as { DatabaseSync?: new (file: string) => DatabaseSyncLike }).DatabaseSync
  } catch (err) {
    return { reason: `node:sqlite 不可用（${messageOf(err)}）；${MIN_NODE_HINT}` }
  }
  if (!ctor) return { reason: 'node:sqlite 没有导出 DatabaseSync' }

  try {
    // 目录不存在时 SQLite 会直接打不开文件（它不会自己建目录），先建出来。
    await fs.mkdir(path.dirname(file), { recursive: true })
    return { db: new ctor(file) }
  } catch (err) {
    return { reason: `无法打开 ${file}（${messageOf(err)}）` }
  }
}
