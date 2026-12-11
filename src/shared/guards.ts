/**
 * 运行时守卫（narrowing helpers）。
 *
 * 这里是 `as` 的替代品，不是又一层断言。原则：**收窄多少就检查多少** ——
 * 每个函数都真的看了一眼值，检查不通过就带 `undefined` 返回或抛错，
 * 而不是让编译器闭嘴、把校验留到运行期某个 `undefined.xxx` 上。
 *
 * 为什么集中成一处：`isRecord` 这类判断以前在 `tui.ts`、`trust.ts`、`settings.ts`
 * 各写一份，实现只要有一处写漏 `!Array.isArray(value)`，同一份数据在两个入口
 * 就会有两种解释。
 */

import type { z } from 'zod'
import { AppError } from './errors'

/** 普通对象（排除 null 与数组）：`Record<string, unknown>` 的收窄入口。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读 Node 的错误码（`ENOENT` / `ELOOP` / `EACCES` …）。
 *
 * 代替 `(err as NodeJS.ErrnoException).code`：后者在 `err` 是字符串或普通 Error
 * 时同样"编译通过"，然后拿 `undefined` 去和 `'ENOENT'` 比。
 */
export function errnoCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

/** 从 `unknown` 里读一个字符串字段；类型不对按"没给"处理。 */
export function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

/** 从 `unknown` 里读一个有限数字字段；类型不对按"没给"处理。 */
export function numberField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined
}

/**
 * 解析枚举列（数据库列、外部 JSON）。
 *
 * 用 schema 而不是 `row.status as TaskStatus`：这些列只由本进程写入，
 * 读到枚举外的值是"库被手改或写坏了"，应该带着字段名报错，而不是把它当成
 * 一个合法的 `TaskStatus` 继续跑（下游的 `switch` 会静默落到 default 分支）。
 */
export function parseEnum<T>(schema: z.ZodType<T>, value: unknown, field: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new AppError('INTERNAL_ERROR', `${field} 的值不合法：${JSON.stringify(value)}`, {
      details: { field, value },
    })
  }
  return parsed.data
}
