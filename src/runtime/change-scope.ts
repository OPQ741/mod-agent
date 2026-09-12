/**
 * 变更范围守卫。
 *
 * 目的不是限制正常的重构，而是把"计划改一个组件，结果动了半个仓库"这种
 * 失控在交付前拦下来。两项阈值都只在用户显式配置时启用：
 * - `maxChangedFiles`：本次任务改过的文件数；
 * - `maxChangedLines`：`git diff --numstat` 的增删行总和（二进制文件按 0 计）。
 */

export interface ChangeScopeLimits {
  maxChangedFiles?: number
  maxChangedLines?: number
}

export interface ChangeScopeInput {
  fileCount: number
  limits: ChangeScopeLimits
}

/** 从 `git diff --numstat` 统计增删行；无法解析的行（二进制）忽略。 */
export function parseNumstatChangedLines(output: string): number {
  let total = 0
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 2) continue
    const added = Number(parts[0])
    const removed = Number(parts[1])
    if (Number.isFinite(added)) total += added
    if (Number.isFinite(removed)) total += removed
  }
  return total
}

/** 返回第一条命中的诊断；没有越界返回 undefined。 */
export function evaluateChangeScope(
  input: ChangeScopeInput,
  changedLines?: number,
): string | undefined {
  const { fileCount, limits } = input
  if (limits.maxChangedFiles !== undefined && fileCount > limits.maxChangedFiles) {
    return `Changed ${fileCount} files, exceeding limits.maxChangedFiles=${limits.maxChangedFiles}.`
  }
  if (
    changedLines !== undefined &&
    limits.maxChangedLines !== undefined &&
    changedLines > limits.maxChangedLines
  ) {
    return `Changed ${changedLines} lines, exceeding limits.maxChangedLines=${limits.maxChangedLines}.`
  }
  return undefined
}
