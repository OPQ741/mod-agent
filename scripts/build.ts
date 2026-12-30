#!/usr/bin/env node
/**
 * 打包脚本：把 TypeScript 源码打成**自包含的 ESM 单文件**。
 *
 * 四种模式：
 * - `node scripts/build.ts`——只打 JS（三个入口，约 20–40s），日常改代码用这条；
 * - `node scripts/build.ts --types`——只生成 `dist/index.d.ts`；
 * - `node scripts/build.ts --all`——JS + 类型，CI 与 `prepack` 用这条；
 * - `node scripts/build.ts --watch`——监听 JS 源码并自动重打三个入口，
 *   末尾自检同样会重跑；类型声明不监听（api-extractor 展平太慢），需要时手动跑 `--types`。
 *
 * 为什么把类型拆出去：`.d.ts` 由 api-extractor 展平成单文件，是整个构建里最慢的
 * 一步（20s 上下，占三分之二），而它只在发布和 CI 时才需要完整。日常 `pnpm run build`
 * 不该为它付这个时间。
 *
 * 为什么是三个 JS 入口而不是一个：
 * - `dist/cli/main.js` 是可执行入口（`bin`），必须能被 `node` 直接跑；
 * - `dist/index.js` 是包入口（`main` + `exports`），供 SDK 调用方 import；
 * - `dist/cli/tui.js` 只被 `scripts/bench/bench-tui.ts` 单独引用（TUI 渲染基准）。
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
 * - 构建末尾的自检不是装饰：shebang 丢了 `mod` 命令直接无法执行；相对导入没打平
 *   说明产物不是单文件；`.d.ts` 里留了无后缀相对导入，用 `node16`/`nodenext`
 *   解析的下游用户会报 TS2835；`.d.ts` 里出现重复声明，下游开
 *   `skipLibCheck: false` 会报 TS2300。
 */
import { promises as fs, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import dts from 'vite-plugin-dts'
import { heading, ok, paint, rule, step } from './lib/term.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  version: string
  dependencies?: Record<string, string>
}

const args = new Set(process.argv.slice(2))
const watchMode = args.has('--watch')
const wantTypes = args.has('--types') || args.has('--all')
const wantJs = !args.has('--types')
const fullBuild = args.has('--all')

if (watchMode && (args.has('--types') || args.has('--all'))) {
  console.error(`${paint.red('✗')} --watch 只能监听 JS 构建，不能和 --types / --all 一起用`)
  process.exit(1)
}

/**
 * 依赖默认一律 external：产物只装自己的代码，依赖由 node_modules 提供。
 *
 * 例外：`ink` 及其 React 运行时一起打进产物。ink 在运行时经
 * `es-toolkit/compat` 的桶文件导入 `throttle`，Node ESM 会逐个加载数百个模块，
 * Windows 冷启动实测 15–30s；交给打包器后启动只加载产物本身。react 必须和
 * ink 一起打包，否则 bundler 会把 react-reconciler 按生产模式裁剪、却去加载
 * external 的 react 开发版（包内按 NODE_ENV 分支），两套运行时混用会让 Ink 渲染空树。
 * chalk、commander、zod、typescript 等其余直接依赖仍 external。
 */
const bundledDependencies = new Set(['ink', 'react'])
const dependencyNames = Object.keys(pkg.dependencies ?? {}).filter(
  (name) => !bundledDependencies.has(name),
)
const external = [
  ...dependencyNames,
  // 子路径导入（如 `react/jsx-runtime`）也必须 external，否则会打进第二份 React 运行时。
  ...dependencyNames.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`)),
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
  /^node:/,
]

/** 一个构建入口：`entry` 是源码入口（相对仓库根），`output` 是 `dist/` 下的产物路径。 */
interface BuildTarget {
  entry: string
  output: string
}

interface BundleOptions {
  declarations?: boolean
  watch?: boolean
}

/** Vite/Rollup watcher 在本脚本里用到的最小形状。 */
interface WatchEvent {
  code?: string
  result?: { close?: () => unknown } | null
  error?: unknown
}

interface WatchHandle {
  on(event: 'event', listener: (event: WatchEvent) => void): unknown
  close?: () => unknown
}

/** 不产出类型声明的入口，只有 SDK 入口需要 `.d.ts`。 */
const cliTarget: BuildTarget = { entry: 'src/cli/main.ts', output: 'cli/main.js' }
const tuiTarget: BuildTarget = { entry: 'src/cli/ui/tui/index.ts', output: 'cli/tui.js' }
const sdkTarget: BuildTarget = { entry: 'src/index.ts', output: 'index.js' }

function viteConfig(
  target: BuildTarget,
  { declarations = false, watch = false }: BundleOptions = {},
): Record<string, unknown> {
  return {
    configFile: false,
    root,
    logLevel: 'warn',
    define: {
      __MOD_AGENT_VERSION__: JSON.stringify(pkg.version),
      // 与打包进来的 react / react-reconciler 配套；两者必须采用同一档位。
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    plugins: declarations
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
      // 多次构建写同一个 outDir，清理由 cleanOutputs() 统一负责
      emptyOutDir: false,
      target: 'node22.12',
      // Vite 8 走 rolldown + oxc，esbuild 已是可选依赖（不装就用不了），
      // 所以压缩器指定 oxc 而不是 'esbuild'。
      minify: 'oxc',
      sourcemap: true,
      copyPublicDir: false,
      reportCompressedSize: false,
      ...(watch ? { watch: {} } : {}),
      lib: {
        entry: path.join(root, target.entry),
        formats: ['es'],
        fileName: () => target.output,
      },
      rollupOptions: {
        external,
        output: {
          // 打包进来的 CJS 依赖（signal-exit 等）内部会 require 内置模块；
          // ESM 产物没有全局 require，这里注入一个基于当前文件的 createRequire。
          intro:
            'import { createRequire as __modCreateRequire } from "node:module"; const require = __modCreateRequire(import.meta.url);',
          // 内核里有 `await import('./system-prompt')` 这类内部动态导入。
          // 不显式关掉代码分割，rolldown 会把它拆成 chunk，产物就不再是单文件了。
          codeSplitting: false,
          // Vite 8 的库模式（ES 格式）把压缩固化成 `{ compress: true, mangle: true, codegen: false }`：
          // 只做压缩与改名，不跑 codegen，换行和缩进全部保留（产物仍有上万行）。
          // 这里显式打开 codegen（默认 removeWhitespace: true），产出的才是真正的单行压缩文件。
          minify: { compress: true, mangle: true, codegen: true },
          // sourcemap 不带 sourcesContent：只保留"压缩后行列 → 源码文件:行列"的映射，
          // 两份 map 从各 ~1.7MB 降到 ~0.5MB（原本占 dist 体积的大头）。栈依然能还原到
          // src/*.ts 的具体行；本地有源码时 Node 会直接读磁盘显示该行代码，
          // 发布后只是少了代码片段，诊断能力不受影响。
          sourcemapExcludeSources: true,
        },
      },
    },
  }
}

async function bundle(target: BuildTarget, options: BundleOptions = {}): Promise<unknown> {
  return build(viteConfig(target, options))
}

/**
 * 监听模式：三个入口各自挂一个 Vite/Rollup watcher（输出文件互不重叠），
 * 全部首次构建完成后每次重建再跑一遍 JS 自检。
 */
async function watchAll(): Promise<void> {
  console.log(heading('mod-agent', 'watch'))
  console.log(`${paint.dim('  监听 3 个 JS 入口；类型声明需手动跑 pnpm run build:types')}`)
  const built = new Set<string>()
  const watchers: WatchHandle[] = []
  let checkTimer: ReturnType<typeof setTimeout> | undefined

  const scheduleCheck = () => {
    if (built.size < 3) return
    clearTimeout(checkTimer)
    checkTimer = setTimeout(() => {
      void (async () => {
        try {
          await checkJs()
          console.log(`  ${ok(`自检通过 ${paint.dim(new Date().toLocaleTimeString())}`)}`)
        } catch (err) {
          console.error(
            `  ${paint.red('✗')} 自检失败：${err instanceof Error ? err.message : String(err)}`,
          )
        }
      })()
    }, 300)
  }

  for (const target of [cliTarget, sdkTarget, tuiTarget]) {
    const watcher = (await bundle(target, { watch: true })) as WatchHandle
    watchers.push(watcher)
    watcher.on('event', (event: WatchEvent) => {
      if (event.code === 'START') {
        console.log(`  ${step(`打包 ${paint.dim(target.entry)}`)}`)
      } else if (event.code === 'BUNDLE_END') {
        // Rollup watcher 要求显式关闭每次构建的产物句柄
        event.result?.close?.()
      } else if (event.code === 'END') {
        built.add(target.entry)
        console.log(`  ${ok(`${paint.path(`dist/${target.output}`)} ${paint.dim('已更新')}`)}`)
        scheduleCheck()
      } else if (event.code === 'ERROR') {
        console.error(
          `  ${paint.red('✗')} ${target.entry} 打包失败：${event.error instanceof Error ? event.error.message : String(event.error)}`,
        )
        event.result?.close?.()
      }
    })
  }

  const stop = () => {
    clearTimeout(checkTimer)
    for (const watcher of watchers) watcher.close?.()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

let checksPassed = 0

async function check(condition: unknown, message: string): Promise<void> {
  if (!condition) throw new Error(`构建自检失败：${message}`)
  checksPassed += 1
}

/**
 * 只删自己会重写的东西：JS 构建不动 `dist/index.d.ts`，否则日常跑一次
 * `pnpm run build` 就把已经生成好的类型删掉，`pnpm link` 之后 TS 调用方会拿到隐式 any。
 */
async function cleanOutputs() {
  if (fullBuild) {
    await fs.rm(dist, { recursive: true, force: true })
    return
  }
  if (wantJs) {
    await fs.rm(path.join(dist, 'cli'), { recursive: true, force: true })
    await fs.rm(path.join(dist, 'index.js'), { force: true })
    await fs.rm(path.join(dist, 'index.js.map'), { force: true })
  }
}

async function checkJs() {
  const cli = await fs.readFile(path.join(dist, 'cli/main.js'), 'utf8')
  await check(cli.startsWith('#!/usr/bin/env node'), 'dist/cli/main.js 首行是 shebang')
  await check(
    !/(?:from|import)\s*\(?\s*["']\.{1,2}\//.test(cli),
    'dist/cli/main.js 不含相对导入（单文件自包含）',
  )
  await check(
    cli.includes('setSourceMapsEnabled'),
    'dist/cli/main.js 打开了 source map 还原（压缩后栈才有源码行号）',
  )
  // 源码缩进用制表符，模板字符串里只有空格缩进：出现 `\n\t` 说明 codegen 压缩被关掉了
  // （Vite 库模式的默认行为），产物又会退回上万行的半压缩形态。
  await check(!cli.includes('\n\t'), 'dist/cli/main.js 已移除空白（codegen 压缩生效）')
}

async function checkTypes() {
  const types = await fs.readFile(path.join(dist, 'index.d.ts'), 'utf8')
  await check(!/from\s+["']\.{1,2}\//.test(types), 'dist/index.d.ts 无相对导入（已展平）')

  // api-extractor 对"同名 const + type"会重复展开成两条 declare，产出的 d.ts
  // 在下游开 skipLibCheck: false 时报 TS2300。工具模块的 schema 常量统一叫 `XxxSchema`，
  // 这条自检是那个约定的守门人。
  const declared = [...types.matchAll(/^declare (?:type|interface|const|class|function) (\w+)/gm)]
  const seen = new Map<string, number>()
  for (const match of declared) {
    const name = match[1]
    if (!name) continue
    seen.set(name, (seen.get(name) ?? 0) + 1)
  }
  const duplicated = [...seen].filter(([, count]) => count > 1).map(([name]) => name)
  await check(
    duplicated.length === 0,
    duplicated.length === 0
      ? 'dist/index.d.ts 无重复声明'
      : `dist/index.d.ts 存在重复声明：${duplicated.join(', ')}`,
  )
}

async function reportSizes() {
  const artifacts = ['cli/main.js', 'index.js', 'cli/tui.js', 'index.d.ts']
  let total = 0
  const fileWidth = Math.max(...artifacts.map((file) => `dist/${file}`.length))
  for (const file of artifacts) {
    let size
    try {
      ;({ size } = await fs.stat(path.join(dist, file)))
    } catch {
      continue
    }
    total += size
    console.log(
      `  ${paint.path(`dist/${file}`.padEnd(fileWidth))}  ${paint.bold(`${(size / 1024).toFixed(1).padStart(7)} KB`)}`,
    )
  }
  if (total > 0) {
    console.log(`  ${rule(fileWidth + 14)}`)
    console.log(
      `  ${paint.dim('合计'.padEnd(fileWidth + 2 - 4))}  ${paint.bold(`${(total / 1024).toFixed(1).padStart(7)} KB`)}`,
    )
  }
  if (wantJs && !wantTypes) {
    const hasTypes = await fs
      .stat(path.join(dist, 'index.d.ts'))
      .then(() => true)
      .catch(() => false)
    return hasTypes
      ? '类型声明沿用上次结果；改过对外 API 再跑 pnpm run build:types'
      : '还没生成类型声明；需要时跑 pnpm run build:types'
  }
  return undefined
}

async function main() {
  const startedAt = Date.now()
  console.log(heading('mod-agent', `v${pkg.version} · build`))
  console.log('')
  await cleanOutputs()

  if (watchMode) {
    await watchAll()
    return
  }

  if (wantJs) {
    console.log(paint.dim('  打包 JS 入口…'))
    await bundle(cliTarget)
    // `--all` 时顺带产出类型：一次构建同时拿 JS 与 d.ts，省掉重复跑 SDK 入口
    await bundle(sdkTarget, { declarations: wantTypes })
    await bundle(tuiTarget)
    await checkJs()
  }

  if (wantTypes && !wantJs) {
    console.log(paint.dim('  生成类型声明…'))
    await bundle(sdkTarget, { declarations: true })
  }

  if (wantTypes) {
    await checkTypes()
  }

  console.log('')
  const hint = await reportSizes()
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(`  ${ok(`自检 ${checksPassed} 项通过 ${paint.dim(`· ${seconds}s`)}`)}`)
  if (hint) console.log(paint.dim(`  · ${hint}`))
}

await main()
