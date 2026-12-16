import { availableParallelism } from 'node:os'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

/**
 * 测试里 `--version` 必须看到真实的 package.json 版本（`tests/cli/cli.test.ts` 有断言），
 * 而生产构建的版本号是构建期注入的常量。这里注入同一个值，让两条路径行为一致。
 */
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string
}

/**
 * 测试全部跑在 node 环境、离线、不联网：
 * 模型侧一律用 `ScriptedProvider` 回放固定决策，命令侧只跑能在任何机器上成功的命令。
 * 这样"测试失败"永远意味着代码有问题，不会是网络或环境抖动。
 *
 * `define` 只为对齐一件事：`--version` 在生产构建里读的是构建期注入的常量
 * （`tests/cli/cli.test.ts` 断言它等于 package.json 的版本），这里注入同一个值。
 */
export default defineConfig({
  define: {
    __MOD_AGENT_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    include: ['tests/**/*.test.ts', 'evals/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 子进程/沙箱测试会 fork，用进程池隔离避免互相干扰
    pool: 'forks',
    /**
     * 并发上限：按核心数的一半，最少 2。
     *
     * vitest 默认会在 CPU 数上再放大（这台 16 逻辑核机器起过 64 个 fork，每个 worker
     * 光启动就 ~3.5s），4 倍超卖会让"拉子进程"的用例撞硬超时，而不是代码出错：
     * `mcp-conformance` 的 HTTP fixture 15s 内没写出端口、`cli.test.ts` 的
     * `repo.git_commit` 30s 没跑完。压到一半核心后同样 64 个文件全绿，总时长还从
     * ~200s 降到 ~94s，说明原先多出来的并发只是在互相抢 CPU。
     */
    maxWorkers: Math.max(2, Math.floor(availableParallelism() / 2)),
    restoreMocks: true,
    /**
     * 覆盖率只统计 `src/`，阈值自 2026-12-12 起生效（P0：把基线变成门禁）。
     *
     * 门槛按**实测基线**向下留约 0.5pp 余量，而不是拍一个 80%：
     * - 2026-12-12 P2 后基线：语句 88.19% / 分支 77.65% / 函数 89.78% / 行 91.04%；
     * - 余量用来吸收平台差异（符号链接类用例只在 Linux 跑，`win32` 分支只在 Windows 命中）；
     * - 但门槛必须高于 P1 基线（语句 87.66% / 分支 77.1% / 函数 89.44% / 行 90.52%），
     *   否则"覆盖率回退到补测试之前"也能通过。
     *
     * 只允许往上抬：补完一批用例后，把四个数字抬到新的实测值下方 0.5pp 以内。
     * 不要开 `autoUpdate`——它会在每次跑测试时改写本文件，让门槛变化混进业务 diff。
     */
    coverage: {
      provider: 'v8',
      // 生成的覆盖率报告不属于源码，统一落到 gitignore 的 artifacts/ 下
      reportsDirectory: 'artifacts/coverage',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      // 纯 re-export 的门面文件没有可执行逻辑，计入分母只会让数字好看
      exclude: ['src/index.ts'],
      thresholds: {
        statements: 87.7,
        branches: 77.15,
        functions: 89.3,
        lines: 90.55,
      },
    },
  },
})
