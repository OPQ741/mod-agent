import type { UserConfig } from '@commitlint/types'

/**
 * commitlint 配置：Conventional Commits（规则与 @commitlint/config-conventional 一致，放宽中文提交限制）。
 */
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // 中文提交信息不做大小写限制
    'subject-case': [0],
    // header 放宽到 120 字符
    'header-max-length': [2, 'always', 120],
    // body 每行放宽到 200 字符（中文）
    'body-max-line-length': [2, 'always', 200],
    'footer-max-line-length': [2, 'always', 200],
  },
} satisfies UserConfig
