import { defineConfig } from "vitest/config"

/**
 * 测试全部跑在 node 环境、离线、不联网：
 * 模型侧一律用 `ScriptedProvider` 回放固定决策，命令侧只跑能在任何机器上成功的命令。
 * 这样"测试失败"永远意味着代码有问题，不会是网络或环境抖动。
 */
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "evals/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 子进程/沙箱测试会 fork，用进程池隔离避免互相干扰
    pool: "forks",
    restoreMocks: true,
    /**
     * 覆盖率只统计 `src/`，且**暂时不设阈值**。
     *
     * 先有基线，再谈门槛：一上来定 80% 只会逼出"为了数字而写"的断言，反而稀释
     * 真正的回归用例。基线数字记在 `docs/codebase-map.md` §6；要设门槛时用
     * `thresholds.autoUpdate` 或手工 ratchet，只允许往上抬。
     */
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**/*.ts"],
      // 纯 re-export 的门面文件没有可执行逻辑，计入分母只会让数字好看
      exclude: ["src/index.ts"],
    },
  },
})
