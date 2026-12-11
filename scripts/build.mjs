#!/usr/bin/env node
/**
 * 打包脚本：把 TypeScript 源码打成**三个自包含的 ESM 单文件**。
 *
 * 为什么是三个而不是一个：
 * - `dist/cli/main.js` 是可执行入口（`bin`），必须能被 `node` 直接跑；
 * - `dist/index.js` 是包入口（`main` + `exports`），供 SDK 调用方 import；
 * - `dist/cli/tui.js` 只被 `scripts/bench-tui.mjs` 单独引用（TUI 渲染基准）。
 *
 * 为什么分三次构建而不是一次多入口：Vite/Rollup 的多入口默认会把共享代码抽成
 * chunk，那样 `dist/cli/main.js` 就不再是单文件了。每个入口独立构建，
 * 代价是入口之间有一份重复代码（CLI 与 SDK 都内含内核），换来的是：
 * 任何入口都可以被单独复制、单独 node 执行，不依赖同目录的 chunk。
 *
 * 关键约束（改这个文件前先读）：
 * - `external` 从 `package.json` 的 `dependencies` 推导，不手写清单：漏一个依赖
 *   就会把 `typescript`（约 10MB）打进产物，体积直接翻十倍；
 * - `__MOD_AGENT_VERSION__` 必须注入，`src/cli/index.ts` 的 `readVersion()` 依赖它；
 *   打包后按 `import.meta.url` 找 package.json 的写法会静默失效；
 * - 构建末尾的三条自检不是装饰：shebang 丢了 `mod` 命令直接无法执行；
 *   相对导入没打平说明产物不是单文件；`.d.ts` 里留了无后缀相对导入，
 *   用 `node16`/`nodenext` 解析的下游用户会报 TS2835。
 */
import { promises as fs, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import dts from 'vite-plugin-dts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

/** 依赖一律 external：产物只装自己的代码，依赖由 node_modules 提供。 */
const external = [
  ...Object.keys(pkg.dependencies ?? {}),
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  /^node:/,
]

const targets = [
  { entry: 'src/cli/main.ts', output: 'cli/main.js' },
  // 只有 SDK 入口产出类型声明：单文件 `.d.ts` 由 api-extractor 展平，
  // 内部再多的相对导入也不会漏到对外类型里。
  { entry: 'src/index.ts', output: 'index.js', declarations: true },
  { entry: 'src/cli/tui.ts', output: 'cli/tui.js' },
]

async function buildTarget(target) {
  await build({
    configFile: false,
    root,
    logLevel: 'warn',
    define: { __MOD_AGENT_VERSION__: JSON.stringify(pkg.version) },
    plugins: target.declarations
      ? [
          dts({
            include: ['src/**/*.ts'],
            entryRoot: 'src',
            // v5 的选项名：`outDirs` / `bundleTypes`（v4 叫 outDir / rollupTypes）
            outDirs: 'dist',
            tsconfigPath: path.join(root, 'tsconfig.json'),
            bundleTypes: true,
          }),
        ]
      : [],
    build: {
      outDir: 'dist',
      // 三次构建写同一个 outDir，只在第一次清空
      emptyOutDir: false,
      target: 'node22.12',
      // Vite 8 走 rolldown + oxc，esbuild 已是可选依赖（不装就用不了），
      // 所以压缩器指定 oxc 而不是 'esbuild'。
      minify: 'oxc',
      sourcemap: true,
      copyPublicDir: false,
      reportCompressedSize: false,
      lib: {
        entry: path.join(root, target.entry),
        formats: ['es'],
        fileName: () => target.output,
      },
      rollupOptions: {
        external,
        output: {
          // 内核里有 `await import('./system-prompt')` 这类内部动态导入。
          // 不显式关掉代码分割，rolldown 会把它拆成 chunk，产物就不再是单文件了。
          codeSplitting: false,
        },
      },
    },
  })
}

async function check(condition, message) {
  if (!condition) throw new Error(`构建自检失败：${message}`)
  console.log(`  ✓ ${message}`)
}

async function main() {
  await fs.rm(dist, { recursive: true, force: true })

  for (const target of targets) {
    console.log(`[build] ${target.entry} → dist/${target.output}`)
    await buildTarget(target)
  }

  console.log('[build] 自检')
  const cli = await fs.readFile(path.join(dist, 'cli/main.js'), 'utf8')
  await check(cli.startsWith('#!/usr/bin/env node'), 'dist/cli/main.js 首行是 shebang')
  await check(
    !/(?:from|import)\s*\(?\s*["']\.{1,2}\//.test(cli),
    'dist/cli/main.js 不含相对导入（单文件自包含）',
  )

  const types = await fs.readFile(path.join(dist, 'index.d.ts'), 'utf8')
  await check(!/from\s+["']\.{1,2}\//.test(types), 'dist/index.d.ts 无相对导入（已展平）')

  // api-extractor 对"同名 const + type"会重复展开成两条 declare，产出的 d.ts
  // 在下游开 skipLibCheck: false 时报 TS2300。工具模块的 schema 常量统一叫 `XxxSchema`，
  // 这条自检是那个约定的守门人。
  const declared = [...types.matchAll(/^declare (?:type|interface|const|class|function) (\w+)/gm)]
  const seen = new Map()
  for (const [, name] of declared) seen.set(name, (seen.get(name) ?? 0) + 1)
  const duplicated = [...seen].filter(([, count]) => count > 1).map(([name]) => name)
  await check(
    duplicated.length === 0,
    duplicated.length === 0
      ? 'dist/index.d.ts 无重复声明'
      : `dist/index.d.ts 存在重复声明：${duplicated.join(', ')}`,
  )

  const files = [
    'cli/main.js',
    'cli/main.js.map',
    'index.js',
    'index.js.map',
    'cli/tui.js',
    'index.d.ts',
  ]
  let total = 0
  for (const file of files) {
    const { size } = await fs.stat(path.join(dist, file))
    total += size
    console.log(`  ${file.padEnd(20)} ${(size / 1024).toFixed(1).padStart(8)} KB`)
  }
  console.log(`  ${'合计'.padEnd(18)} ${(total / 1024).toFixed(1).padStart(8)} KB`)
}

await main()
