/**
 * SQLite 驱动层：`node:sqlite` 只在这个文件里出现（ADR 2026-12-10 · 决策 1）。
 *
 * 隔离原因：`node:sqlite` 仍是 experimental，API 无 LTS 保证，换驱动时只改这里。
 * 只暴露"打开一个库"和两个结构类型。
 *
 * 用结构类型而不直接 import `DatabaseSync` 类型：旧 `@types/node` 上会编译失败，
 * 且三个方法的契约便于对齐 `better-sqlite3` 等驱动。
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

/** 打开结果。判别式联合，`!opened.db` 之后 `reason` 必为字符串。 */
export type OpenDatabaseResult =
  { db: DatabaseSyncLike; reason?: undefined } | { db?: undefined; reason: string }

/** 驱动不可用时的版本提示。和 `package.json` 的 `engines.node` 一起看。 */
const MIN_NODE_HINT = '需要 Node >= 22.5'

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 打开（必要时创建）一个 SQLite 文件。环境问题返回 `reason`，迁移失败仍抛出。 */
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
    // SQLite 不会自己建目录
    await fs.mkdir(path.dirname(file), { recursive: true })
    return { db: new ctor(file) }
  } catch (err) {
    return { reason: `无法打开 ${file}（${messageOf(err)}）` }
  }
}
