// ESLint v10 flat config
// 文档：https://eslint.org/docs/latest/use/configure/configuration-files
import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

import { boundaryConfigs } from './scripts/eslint/boundaries.ts'

export default tseslint.config(
  // 全局忽略（与 .gitignore / .prettierignore 保持一致）
  {
    ignores: [
      'node_modules/',
      'dist/',
      'build/',
      'out/',
      'artifacts/',
      'docs/.vitepress/cache/',
      'docs/.vitepress/dist/',
      '.research/',
      '.mod/',
      '**/.tmp/',
    ],
  },

  js.configs.recommended,
  /**
   * 打开**类型感知**规则集（`recommended-type-checked`）。
   *
   * 之前的配置只跑 `recommended`（纯语法规则），像 `no-floating-promises` 这类
   * 需要类型信息的规则一条都没生效。代价是 lint 必须能读到 tsconfig：
   * `src/`、`scripts/`、`evals/`、`tests/` 与根 TS 配置（`eslint.config.ts` 等）
   * 都在 tsconfig 的 include 里，剩下的 `.mjs` 根配置（`.markdownlint-cli2.mjs`）
   * 不在，仍按纯语法规则检查。
   */
  ...tseslint.configs.recommendedTypeChecked,

  // 不在 tsconfig 里的 JS/MJS/CJS 文件（如 `.markdownlint-cli2.mjs`）：关掉所有类型规则，避免解析报错
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },

  // 所有 JS/TS 源文件：Node 环境
  {
    files: ['**/*.{js,mjs,cjs,ts,mts,cts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
  },

  // TypeScript 源文件：接入类型信息
  {
    files: ['**/*.{ts,mts,cts,tsx}'],
    languageOptions: {
      parserOptions: {
        /**
         * `projectService` 按文件就近找 tsconfig，不需要手工维护 project 列表；
         * 文件不在任何 project 里会直接报错，而不是静默降级成非类型规则 ——
         * 后者会让"以为开了类型检查"变成假的。
         */
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // CLI 工具允许使用 console
      'no-console': 'off',
      // 允许未使用的函数参数以 _ 开头（常见于占位参数）
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],

      // ——— 类型安全 ———
      // 漏掉 await 的 Promise 是最难靠测试发现的一类 bug：命令没跑完就往下走，
      // 错误变成 unhandled rejection。
      '@typescript-eslint/no-floating-promises': 'error',
      // `if (promise)` / `new Promise(async …)` / 把 async 函数当同步回调传
      '@typescript-eslint/no-misused-promises': 'error',
      // await 一个非 Promise 值，通常意味着函数签名记错了
      '@typescript-eslint/await-thenable': 'error',
      // 联合类型在 switch 里漏分支，靠编译器兜住
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      // `String(obj)` / 模板字符串里塞对象会得到 [object Object]
      '@typescript-eslint/no-base-to-string': 'error',
      // 显式 any 一律不允许；收窄不了时用 unknown + 守卫
      '@typescript-eslint/no-explicit-any': 'error',
      // 数组类型统一用简写：`T[]` / `readonly T[]`，不写 `Array<T>` / `ReadonlyArray<T>`
      // （`new Array<T>(n)` 是构造调用，不受此规则约束）
      '@typescript-eslint/array-type': ['error', { default: 'array', readonly: 'array' }],

      /**
       * `require-await` 关掉：本项目的 `Store` / `ModelAdapter` / 工具接口普遍用
       * `async` 签名表达"可能异步"，实现里直接返回值是合法的接口实现。
       * 真正要防的"忘了 await"由上面的 `no-floating-promises` 覆盖。
       */
      '@typescript-eslint/require-await': 'off',

      // ——— 导入纪律 ———
      // 项目开了 verbatimModuleSyntax：类型必须 `import type` 进来，
      // 否则打包器会把纯类型当值保留（或反过来在运行时找不到导出）。
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports' },
      ],
    },
  },

  /**
   * 非空断言：`src/` 里只留三处有不变式背书的用法，逐步收紧；
   * 测试里大量用于构造 fixture（`rows[0]!`），不在这里制造噪音。
   */
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'error',
    },
  },
  {
    files: ['tests/**/*.{ts,tsx}', 'docs/.vitepress/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },

  // CommonJS 文件
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
    },
  },

  /**
   * 分层边界：谁不能依赖谁。
   *
   * 规则表在 `scripts/eslint/boundaries.ts` —— 13 个目录各一组 `no-restricted-imports`，
   * 平铺在 config 里会让这个文件涨到 400 行，反而看不出规则本身。
   * 方向依据见 `docs/codebase-map.md` §5；改规则先改那张表，再跑 `pnpm run lint:eslint`。
   */
  ...boundaryConfigs(),
)
