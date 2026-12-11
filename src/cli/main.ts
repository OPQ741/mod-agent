#!/usr/bin/env node
/**
 * CLI 进程入口。
 *
 * 单独拆一个文件而不是在 `index.ts` 底部直接自执行：否则任何 `import { runCli }`
 * （测试、SDK 复用）都会顺带把一个真实 CLI 会话跑起来。
 *
 * 顶部开启 source map 还原：`dist/cli/main.js` 是压缩后的单文件产物，不开的话
 * 未捕获异常与 `[崩溃]` 日志里的栈只剩压缩后的行列号。这里用
 * `process.setSourceMapsEnabled()` 而不是 `NODE_OPTIONS=--enable-source-maps`：
 * NODE_OPTIONS 会随环境变量传给本 CLI 派生的每一个子进程（命令执行、沙箱、
 * 测试运行），把别人的运行时行为一起改掉，而这个开关只该影响 CLI 自己。
 * 不放在 `index.ts` 里：SDK 调用方 import 内核时不应该被改掉宿主进程的全局设置。
 */
import { main } from './index'

process.setSourceMapsEnabled(true)

await main()
