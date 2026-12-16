/**
 * 根命令 `mod [prompt...]` 的注册。
 *
 * 这里只声明参数与 action 的转接；真正的执行在 `../execute/main.ts`。
 * `--worktree` 的显式性靠 `program.getOptionValueSource()` 区分，逻辑必须留在
 * 注册层：它读的是 commander 自己记录的值来源。
 */

import type { Command } from 'commander'

import type { GlobalOptions } from '../args'
import { executeMain } from '../execute/main'
import type { CommandDeps } from './deps'

export function registerMainCommand(program: Command, deps: CommandDeps, version: string): void {
  program
    .name('mod')
    .description('mod-agent：一个简单易用的 AI Coding Agent CLI')
    .version(version, '-V, --version', '输出版本号')
    .argument('[prompt...]', '需求；不给则进入交互模式')
    .option('-p, --print <prompt>', 'headless：单次跑到底，结果打到 stdout')
    .option('-o, --output-format <fmt>', 'text | json | stream-json（默认 text）', 'text')
    .option('-m, --mode <mode>', '任务模式：ask | plan | edit | autopilot')
    .option(
      '--output-style <style>',
      '输出风格：default | proactive | concise | explanatory | learning',
    )
    .option(
      '--permission-mode <mode>',
      '权限档位：default | acceptEdits | plan | auto | dontAsk | bypassPermissions',
    )
    .option('--model <id>', '指定模型（不写则用配置 / 后端默认模型）')
    .option('--provider <id>', '指定后端：anthropic | openai-compat（含所有 OpenAI 兼容端点）')
    .option(
      '--base-url <url>',
      '指定模型端点（代理 / 自建 / 兼容服务）；API Key 仍只走环境变量或 ~/.mod/credentials',
    )
    .option('--settings <file|json>', '额外一层配置（文件或内联 JSON）')
    .option('--script <file>', '离线回放：按文件里的决策序列跑，不联网')
    .option('--bare', '无人值守最小面：不加载项目规则、不自动发现验证命令')
    .option('--trust-workspace', '信任当前工作区并加载团队/项目设置')
    .option('-C, --cwd <dir>', '工作区目录')
    .option('--resume <id>', '从检查点恢复指定任务')
    .option('--continue', '接着本工作区最近一个任务跑')
    /**
     * 正负两条必须分开注册。写成 `--worktree / --no-worktree` 时 commander 只认前者，
     * `--no-worktree` 会直接报 unknown option（14/15 都如此）。分开注册后，未传参时
     * `worktree` 保持 undefined，`getOptionValueSource()` 才能区分"用户显式写了"与
     * "没写、交给配置"。
     */
    .option('--worktree', '在独立 git worktree 中执行任务，改动不落在主检出')
    .option('--no-worktree', '不建 worktree，改动直接落在当前工作区')
    .option('--no-validation', '交付前不跑验证命令')
    /**
     * 只注册否定形式。commander 里 `--no-stream` 会自动把 `stream` 字段声明为
     * 默认 `true` 的布尔值；再额外注册一个 `--stream` 会与它争同一个字段，
     * 得不偿失。"能流就流"本来就是默认，不需要一个显式开启的开关。
     */
    .option('--no-stream', '关闭流式：等完整响应再输出（回放、排查不认 SSE 的兼容端点时用）')
    .option('--no-tui', '关闭交互式终端增强，退回普通行式 REPL')
    .option('--fullscreen', '使用全屏 TUI（实验性；默认使用保留终端滚动历史的交互界面）')
    .option('--max-rounds <n>', '覆盖预算：最大轮次')
    .option('--max-cost <usd>', '覆盖预算：最大花费')
    .option('-v, --verbose', '输出调试日志')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => deps.io.out(text),
      writeErr: (text) => deps.io.err(text),
    })
    .action(async (promptArgs: string[], options: GlobalOptions) => {
      /**
       * 只有用户**显式**写了 `--worktree` / `--no-worktree` 才把它当作用户意图；
       * 没写时交给配置里的 `worktree` 决定。用 `getOptionValueSource` 区分两者，
       * 否则"默认值 false"会覆盖项目配置里打开的 worktree。
       */
      const worktreeExplicit =
        program.getOptionValueSource('worktree') === 'cli' ? options.worktree === true : undefined
      deps.setExitCode(
        await executeMain({
          promptArgs,
          options,
          io: deps.io,
          env: deps.env,
          cwd: deps.cwd,
          ...(worktreeExplicit !== undefined ? { worktreeExplicit } : {}),
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          ...(deps.now !== undefined ? { now: deps.now } : {}),
          ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
          isOutputTty: deps.isOutputTty,
        }),
      )
    })
}
