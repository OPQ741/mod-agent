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
 * 按模块的覆盖率门槛（2026-12-17 加入）。
 *
 * 全局四项只保证"总账好看"，挡不住某个关键模块出现测试缺口，所以按 src 一级模块再设一道：
 * - glob key 在 Vitest 5 里是**聚合**语义：同一 glob 匹配到的文件合成一份覆盖率再比阈值
 *   （不是逐文件比），正好对应"模块级门禁"；单文件门槛见下面的安全关键表。
 * - 只卡 `lines` 与 `branches`：v8 下 statements 与 lines 高度相关、functions 样本太小，
 *   多维护两列数字不划算；分支是最容易"有代码但没测到分支"的指标。
 * - 数值 = 最近一次本机全量 `test:coverage` 实测基线向下留余量：
 *   `clamp(3 条可执行行折算的百分点, 1pp, 3pp)` —— 至少 1pp；小文件按行数比例放大，
 *   但封顶 3pp，避免门槛形同虚设。2026-12-17 P1/P2 补测后已按新实测值上调一轮
 *   （policy 98.79/89.89、sandbox 95.21/90.19、store 95.20/76.43、runtime 90.58/76.40）。
 *   2026-12-31 补齐 `src/tools` 分支用例后再次上调 tools 模块门槛（实测 95.49/90.92）。
 *   门禁在 ubuntu CI 上跑，首轮合入后按 CI 上传的 lcov 复核。
 * - 与全局门槛同规则：只升不降，不开 `autoUpdate`。
 * - glob 必须至少匹配到一个文件：空匹配在 Vitest 里按 100% 通过，等于门槛静默失效；
 *   `tests/config/coverage-baselines.test.ts` 会守住这一条。
 */
const MODULE_THRESHOLDS: Record<string, { lines: number; branches: number }> = {
  'src/runtime/**/*.ts': { lines: 89.5, branches: 75.4 },
  'src/model/**/*.ts': { lines: 92.6, branches: 77.8 },
  'src/tools/**/*.ts': { lines: 94.4, branches: 89.9 },
  'src/policy/**/*.ts': { lines: 97.7, branches: 88.8 },
  'src/sandbox/**/*.ts': { lines: 94.2, branches: 89.1 },
  'src/store/**/*.ts': { lines: 94.2, branches: 75.4 },
  'src/cli/**/*.{ts,tsx}': { lines: 90.0, branches: 76.9 },
  'src/context/**/*.ts': { lines: 92.4, branches: 79.0 },
}

/**
 * 安全关键模块的逐文件门槛（2026-12-17 加入，同日 P1/P2 补测后上调）。
 * 全局和模块均值都好看，也可能恰好漏掉这几个文件里的未测分支，所以按职责点名到文件：
 * - 权限判断：`policy/engine.ts`、`rules.ts`、`classifier.ts`、`command.ts`
 * - 路径保护：`policy/pathguard.ts`
 * - 沙箱隔离：`sandbox/docker.ts`、`restricted.ts`、`process-runner.ts`、`executable-resolver.ts`、`select.ts`、`tiered.ts`
 * - 命令执行：`tools/executor.ts`、`tools/builtin/command.ts`、`tools/hooks.ts`
 * - 任务恢复：`store/sqlite.ts`、`store/driver.ts`、`runtime/lifecycle.ts`、`runtime/turn.ts`
 * - 工具取消：`runtime/loop/tools.ts`、`runtime/loop/index.ts`
 * 数值口径与模块表相同（实测基线减 clamp(3 行, 1pp, 3pp)）。补完对应测试后把数字往上抬。
 */
const SECURITY_CRITICAL_THRESHOLDS: Record<string, { lines: number; branches: number }> = {
  // 权限判断
  'src/policy/engine.ts': { lines: 97.5, branches: 90.6 },
  'src/policy/rules.ts': { lines: 96.2, branches: 94.1 },
  'src/policy/classifier.ts': { lines: 92.0, branches: 80.3 },
  'src/policy/command.ts': { lines: 96.7, branches: 82.1 },
  // 路径保护
  'src/policy/pathguard.ts': { lines: 96.2, branches: 83.1 },
  // 沙箱隔离
  'src/sandbox/docker.ts': { lines: 92.1, branches: 92.9 },
  'src/sandbox/restricted.ts': { lines: 97.0, branches: 90.7 },
  'src/sandbox/process-runner.ts': { lines: 89.9, branches: 88.8 },
  'src/sandbox/executable-resolver.ts': { lines: 91.9, branches: 73.0 },
  'src/sandbox/select.ts': { lines: 94.0, branches: 88.2 },
  'src/sandbox/tiered.ts': { lines: 93.4, branches: 81.3 },
  // 命令执行
  'src/tools/executor.ts': { lines: 91.7, branches: 95.0 },
  'src/tools/builtin/command.ts': { lines: 91.5, branches: 89.9 },
  'src/tools/hooks.ts': { lines: 97.0, branches: 91.7 },
  // 任务恢复
  'src/store/sqlite.ts': { lines: 96.3, branches: 78.7 },
  'src/store/driver.ts': { lines: 87.9, branches: 47.0 },
  'src/runtime/lifecycle.ts': { lines: 97.0, branches: 85.2 },
  'src/runtime/turn.ts': { lines: 91.4, branches: 76.8 },
  // 工具取消
  'src/runtime/loop/tools.ts': { lines: 83.6, branches: 71.0 },
  'src/runtime/loop/index.ts': { lines: 87.4, branches: 74.3 },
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
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx', 'evals/**/*.test.ts'],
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
      include: ['src/**/*.{ts,tsx}'],
      // 纯 re-export 的门面文件没有可执行逻辑，计入分母只会让数字好看
      exclude: ['src/index.ts'],
      thresholds: {
        // 2026-12-31 补测 src/tools 后实测：语句 90.55% / 分支 80.67% / 函数 92.89% / 行 93.49%
        statements: 90.1,
        branches: 80.2,
        functions: 92.4,
        lines: 93.0,
        // 按模块 + 安全关键文件的第二道门禁（见文件顶部两张表）
        ...MODULE_THRESHOLDS,
        ...SECURITY_CRITICAL_THRESHOLDS,
      },
    },
  },
})
