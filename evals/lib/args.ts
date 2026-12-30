/**
 * 解析 evals runner 的命令行参数。
 *
 * 只接受 spec 里声明过的开关：布尔开关写 `--flag`，列表与取值开关支持
 * `--key=value` 与 `--key value` 两种写法（列表按逗号分隔）。未知参数直接报错，
 * 避免拼写错误静默退化成"跑全量"。
 */

/** 参数声明：每类列出允许的开关名（kebab-case）。 */
export interface ArgsSpec {
  booleans?: readonly string[]
  lists?: readonly string[]
  values?: readonly string[]
}

/** `update-baseline` → `updateBaseline`，与解析结果对象上的键名一致。 */
type CamelCase<Name extends string> = Name extends `${infer Head}-${infer Tail}`
  ? `${Head}${Capitalize<CamelCase<Tail>>}`
  : Name

type FlagsOf<Spec extends ArgsSpec> = Spec['booleans'] extends readonly (infer Name extends
  string)[]
  ? { [Key in Name as CamelCase<Key>]: boolean }
  : object

type ListsOf<Spec extends ArgsSpec> = Spec['lists'] extends readonly (infer Name extends string)[]
  ? { [Key in Name as CamelCase<Key>]: string[] }
  : object

type ValuesOf<Spec extends ArgsSpec> = Spec['values'] extends readonly (infer Name extends string)[]
  ? { [Key in Name as CamelCase<Key>]: string | undefined }
  : object

/** 解析结果：按 `spec` 声明的名字得到对应的布尔 / 字符串数组 / 可选字符串。 */
export type ParsedArgs<Spec extends ArgsSpec> = FlagsOf<Spec> & ListsOf<Spec> & ValuesOf<Spec>

export function parseArgs<const Spec extends ArgsSpec>(
  argv: readonly string[],
  spec: Spec,
): ParsedArgs<Spec> {
  const result: Record<string, boolean | string[] | string | undefined> = {}
  const booleans = spec.booleans ?? []
  const lists = spec.lists ?? []
  const values = spec.values ?? []
  for (const name of booleans) result[camelCase(name)] = false
  for (const name of lists) result[camelCase(name)] = []
  for (const name of values) result[camelCase(name)] = undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined || !arg.startsWith('--')) throw new Error(`不支持的参数：${String(arg)}`)
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    const key = camelCase(name)
    const kind = booleans.includes(name)
      ? 'boolean'
      : lists.includes(name)
        ? 'list'
        : values.includes(name)
          ? 'value'
          : null
    if (kind === null) throw new Error(`未知参数：--${name}`)

    if (kind === 'boolean') {
      if (inline !== undefined) throw new Error(`--${name} 不接受取值`)
      result[key] = true
      continue
    }

    let value = inline
    if (value === undefined) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`--${name} 缺少取值`)
      value = next
      i += 1
    }

    if (kind === 'list') {
      const items = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
      if (items.length === 0) throw new Error(`--${name} 缺少取值`)
      const bucket = result[key]
      if (!Array.isArray(bucket)) throw new Error(`内部错误：--${name} 不是列表`)
      bucket.push(...items)
      continue
    }
    if (value.length === 0) throw new Error(`--${name} 缺少取值`)
    result[key] = value
  }
  return result as unknown as ParsedArgs<Spec>
}

function camelCase(name: string): string {
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
}
