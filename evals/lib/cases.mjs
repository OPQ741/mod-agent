/**
 * 评测用例注册表：`evals/cases/<name>.json` 一个文件一条用例。
 *
 * 每条用例必须有 `name`（与文件名一致）、`category`、`tags`、`prompt`、`steps`。
 * 读取时全量校验（重名 / 字段缺失 / JSON 语法），筛选只做内存过滤，不改变用例内容。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

export async function loadCases(repoRoot) {
  const dir = path.join(repoRoot, 'evals', 'cases')
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`读不到用例目录 evals/cases：${error.message}`, { cause: error })
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort()
  if (files.length === 0) throw new Error('evals/cases 下没有用例')

  const cases = []
  const seen = new Map()
  for (const file of files) {
    const rel = `evals/cases/${file}`
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))
    } catch (error) {
      throw new Error(`${rel} 不是合法 JSON：${error.message}`, { cause: error })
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

function validateCase(value, rel) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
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
    value.tags.some((tag) => typeof tag !== 'string' || tag.length === 0)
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
export function filterCases(cases, { categories = [], tags = [], text } = {}) {
  const needle = text?.trim().toLowerCase()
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

export function hasFilter(options) {
  return options.categories.length > 0 || options.tags.length > 0 || Boolean(options.text?.trim())
}

export function describeSelection(options) {
  const parts = []
  if (options.categories.length > 0) parts.push(`category=${options.categories.join(',')}`)
  if (options.tags.length > 0) parts.push(`tag=${options.tags.join(',')}`)
  if (options.text?.trim()) parts.push(`filter=${options.text.trim()}`)
  return parts.length > 0 ? parts.join(' · ') : '全部'
}
