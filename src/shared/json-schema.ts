/**
 * Zod → JSON Schema 转换器。
 *
 * 使用 Zod 4 的官方转换 API，不读取 `_def` 等私有结构。
 * 输入 schema 以 Draft 2020-12 表达；循环引用直接拒绝，避免展开成下游 provider 可能不支持的引用。
 */

import { z } from 'zod'

export interface JsonSchemaObject {
  $ref?: string
  $defs?: Record<string, JsonSchemaObject | boolean>
  type?: string | string[]
  description?: string
  title?: string
  format?: string
  properties?: Record<string, JsonSchemaObject | boolean>
  required?: string[]
  additionalProperties?: boolean | JsonSchemaObject
  items?: JsonSchemaObject | boolean
  enum?: unknown[]
  const?: unknown
  default?: unknown
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
  exclusiveMaximum?: number
  multipleOf?: number
  minProperties?: number
  maxProperties?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  pattern?: string
  anyOf?: Array<JsonSchemaObject | boolean>
  allOf?: Array<JsonSchemaObject | boolean>
  oneOf?: Array<JsonSchemaObject | boolean>
  not?: JsonSchemaObject | boolean
}

/**
 * 把 Zod schema 转成 JSON Schema Draft 2020-12。
 *
 * `io: input` 描述调用方可以提交的输入，而不是 parse 后的输出；
 * `cycles: throw` 与 `reused: inline` 让工具 schema 自包含，不产生远程引用。
 */
export function toJsonSchema(schema: z.ZodType): JsonSchemaObject {
  try {
    const output = z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io: 'input',
      cycles: 'throw',
      reused: 'inline',
      unrepresentable: 'throw',
    })
    if (typeof output !== 'object' || output === null || Array.isArray(output)) {
      throw new Error('Zod conversion did not return a JSON Schema object')
    }
    // Zod 返回的 `JsonSchema` 与这里的接口形状一致但类型不同，上面已排除非对象，这里只做类型收窄
    return output as JsonSchemaObject
  } catch (err) {
    const schemaName = schema.constructor?.name ?? 'unknown'
    throw new Error(
      `Unsupported Zod schema in tool input (${schemaName}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    )
  }
}

/** 工具 schema 的形态校验：下发前先确认能转，避免运行时才发现不兼容。 */
export function assertConvertible(schema: z.ZodType, toolName: string): JsonSchemaObject {
  try {
    return toJsonSchema(schema)
  } catch (err) {
    throw new Error(
      `Tool "${toolName}" has an input schema that cannot be converted to JSON Schema: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    )
  }
}
