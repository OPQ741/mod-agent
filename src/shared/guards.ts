/**
 * 运行时守卫（narrowing helpers）。
 *
 * 用来替代 `as`：收窄多少就检查多少，检查不通过返回 `undefined` 或抛错。
 * 集中在一处，避免各模块的 `isRecord` 写法不一致（比如漏掉数组判断）。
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
 * 代替 `(err as NodeJS.ErrnoException).code`，后者在 `err` 不是系统错误时也能编译通过。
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
 * 这些列只由本进程写入，读到枚举外的值说明库被手改或写坏了，
 * 带字段名报错，不用 `as` 硬转。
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
