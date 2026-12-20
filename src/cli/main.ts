#!/usr/bin/env node
/**
 * CLI 进程入口。
 *
 * 单独成文件，避免 `import { runCli }`（测试、SDK 复用）时顺带启动真实 CLI 会话。
 *
 * 这里开启 source map 还原：`dist/cli/main.js` 是压缩后的单文件，不开的话栈只有压缩后的
 * 行列号。用 `process.setSourceMapsEnabled()` 而不是 `NODE_OPTIONS=--enable-source-maps`，
 * 因为后者会传给本 CLI 派生的所有子进程（命令执行、沙箱、测试）。
 * 不放在 `index.ts`：SDK 调用方 import 内核时不应改动宿主进程的全局设置。
 */
import { main } from './index'

process.setSourceMapsEnabled(true)

/**
 * `node:sqlite` 首次加载会向 stderr 打 ExperimentalWarning，污染 json / stream-json
 * 默认要求的“静默 stderr”（OUT-CHANNEL-3）。只过滤这一条，其它告警照常输出。
 */
const originalEmitWarning = process.emitWarning.bind(process)
process.emitWarning = ((warning: string | Error, ...rest: unknown[]): void => {
  const text = typeof warning === 'string' ? warning : warning.message
  if (text.includes('SQLite is an experimental feature')) return
  ;(originalEmitWarning as (...args: unknown[]) => void)(warning, ...rest)
}) as typeof process.emitWarning

await main()
