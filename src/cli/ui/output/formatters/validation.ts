/**
 * 验证状态与检查项的人读标签。
 *
 * 纯函数，从 `render.ts` 拆出；事件与 JSON 输出仍保留原始枚举。
 */

import type { ValidationReport } from '../../../../shared/contracts'

/** 验证状态的中文标签；未知值不会走到这里（枚举由契约约束）。 */
export function validationStatusLabel(status: ValidationReport['status']): string {
  switch (status) {
    case 'passed':
      return '通过'
    case 'failed':
      return '未通过'
    case 'partial':
      return '部分完成'
    case 'not_run':
      return '未执行'
  }
}

/** 验证检查 id 的人读名称；未知 id 原样返回。 */
export function validationCheckLabel(id: string): string {
  const normalized = id.trim().toLowerCase()
  if (normalized === 'typecheck' || normalized === 'type-check' || normalized === 'types') {
    return '类型检查'
  }
  if (normalized === 'lint' || normalized === 'eslint') return 'Lint'
  if (
    normalized === 'test' ||
    normalized === 'tests' ||
    normalized === 'unit-test' ||
    normalized === 'unit-tests' ||
    normalized === 'unit'
  ) {
    return '单元测试'
  }
  if (normalized === 'build') return '构建'
  if (normalized === 'format' || normalized === 'prettier') return '格式检查'
  return id
}
