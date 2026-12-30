/**
 * 评测用例注册表：`evals/cases/<name>.json` 一个文件一条用例。
 *
 * 每条用例必须有 `name`（与文件名一致）、`category`、`tags`、`prompt`、`steps`。
 * 读取时全量校验（重名 / 字段缺失 / JSON 语法），筛选只做内存过滤，不改变用例内容。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

/** 用例的可选断言（`expect` 字段）。未写的项不做检查。 */
export interface EvalCaseExpect {
  exit?: number
  resultContains?: string
  permissionDenials?: string[]
  validationStatus?: string
  validationSkipped?: boolean
  files?: Record<string, string>
  absent?: string[]
  lastCommit?: string
  gitStatusContains?: string[]
  gitLogEmpty?: boolean
}

/** 一条评测用例（`evals/cases/<name>.json` 解析并校验后的形态）。 */
export interface EvalCase {
  name: string
  category: string
  tags: string[]
  prompt: string
  steps: unknown[]
  files?: Record<string, string>
  git?: boolean
  stage?: string[]
  mode?: string
  permissionMode?: string
  bare?: boolean
  expect?: EvalCaseExpect
}

/** 筛选条件：`category` 命中任意一个即可，`tag` 必须全部具备，`text` 做子串匹配。 */
export interface CaseFilter {
  categories?: string[]
  tags?: string[]
  text?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function loadCases(repoRoot: string): Promise<EvalCase[]> {
  const dir = path.join(repoRoot, 'evals', 'cases')
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`读不到用例目录 evals/cases：${errorText(error)}`, { cause: error })
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort()
  if (files.length === 0) throw new Error('evals/cases 下没有用例')

  const cases: EvalCase[] = []
  const seen = new Map<string, string>()
  for (const file of files) {
    const rel = `evals/cases/${file}`
    let parsed: unknown
    try {
      parsed = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))
    } catch (error) {
      throw new Error(`${rel} 不是合法 JSON：${errorText(error)}`, { cause: error })
    }
    validateCase(parsed, rel)
    const stem = file.slice(0, -'.json'.length)
    if (parsed.name !== stem) {
      throw new Error(`${rel} 的 name 应为「${stem}」，实际是「${parsed.name}」`)
    }
    const previous = seen.get(parsed.name)
    if (previous) throw new Error(`用例名重复「${parsed.name}」：${previous} 与 ${rel}`)
    seen.set(parsed.name, rel)
    cases.push(parsed)
  }
  return cases
}

function validateCase(value: unknown, rel: string): asserts value is EvalCase {
  if (!isRecord(value)) {
    throw new Error(`${rel} 必须是一个 JSON 对象`)
  }
  if (typeof value.name !== 'string' || value.name.length === 0) {
    throw new Error(`${rel} 缺少字符串字段 name`)
  }
  if (typeof value.category !== 'string' || value.category.length === 0) {
    throw new Error(`${rel} 缺少字符串字段 category`)
  }
  if (
    !Array.isArray(value.tags) ||
    value.tags.some((tag: unknown) => typeof tag !== 'string' || tag.length === 0)
  ) {
    throw new Error(`${rel} 的 tags 必须是非空字符串数组`)
  }
  if (typeof value.prompt !== 'string' || value.prompt.length === 0) {
    throw new Error(`${rel} 缺少字符串字段 prompt`)
  }
  if (!Array.isArray(value.steps) || value.steps.length === 0) {
    throw new Error(`${rel} 缺少非空数组 steps`)
  }
}

/**
 * 筛选语义：
 * - `category`：命中任意一个即可（OR）；
 * - `tag`：必须同时具备列出的全部 tag（AND）；
 * - `text`：对 name / category / tags / prompt 做不区分大小写的子串匹配。
 */
export function filterCases(cases: readonly EvalCase[], filter: CaseFilter = {}): EvalCase[] {
  const categories = filter.categories ?? []
  const tags = filter.tags ?? []
  const needle = filter.text?.trim().toLowerCase()
  return cases.filter((testCase) => {
    if (categories.length > 0 && !categories.includes(testCase.category)) return false
    if (tags.length > 0 && !tags.every((tag) => testCase.tags.includes(tag))) return false
    if (needle) {
      const haystack = [testCase.name, testCase.category, ...testCase.tags, testCase.prompt]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    return true
  })
}

export function hasFilter(filter: CaseFilter): boolean {
  const categories = filter.categories ?? []
  const tags = filter.tags ?? []
  return categories.length > 0 || tags.length > 0 || Boolean(filter.text?.trim())
}

export function describeSelection(filter: CaseFilter): string {
  const categories = filter.categories ?? []
  const tags = filter.tags ?? []
  const parts: string[] = []
  if (categories.length > 0) parts.push(`category=${categories.join(',')}`)
  if (tags.length > 0) parts.push(`tag=${tags.join(',')}`)
  if (filter.text?.trim()) parts.push(`filter=${filter.text.trim()}`)
  return parts.length > 0 ? parts.join(' · ') : '全部'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
