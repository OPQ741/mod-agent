/**
 * 根命令 `mod [prompt...]` 的注册。
 *
 * 这里只声明参数并转交 action，执行在 `../execute/main.ts`。
 * `--worktree` 是否显式传入靠 `program.getOptionValueSource()` 判断，只能在注册层读。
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
      '指定模型端点（代理 / 自建 / 兼容服务）；API Key 仍只走环境变量或 ~/.mod/credentials.json',
    )
    .option('--settings <file|json>', '额外一层配置（文件或内联 JSON）')
    .option('--script <file>', '离线回放：按文件里的决策序列跑，不联网')
    .option('--bare', '无人值守最小面：不加载项目规则、不自动发现验证命令')
    .option('--trust-workspace', '信任当前工作区并加载团队/项目设置')
    .option('-C, --cwd <dir>', '工作区目录')
    .option('--resume <id>', '从检查点恢复指定任务')
    .option('--continue', '接着本工作区最近一个任务跑')
    /**
     * 正反两个开关分开注册：合写成 `--worktree / --no-worktree` 时 commander
     * 只认前者，`--no-worktree` 报 unknown option（commander 14/15 均如此）。
     * 分开后未传参时 `worktree` 保持 undefined，才能区分"显式指定"与"交给配置"。
     */
    .option('--worktree', '在独立 git worktree 中执行任务，改动不落在主检出')
    .option('--no-worktree', '不建 worktree，改动直接落在当前工作区')
    .option('--no-validation', '交付前不跑验证命令')
    /**
     * 只注册否定形式。commander 会把 `stream` 字段默认设为 `true`，
     * 再注册 `--stream` 会与它冲突。默认就是流式，不需要开启开关。
     */
    .option('--no-stream', '关闭流式：等完整响应再输出（回放、排查不认 SSE 的兼容端点时用）')
    .option('--no-tui', '关闭交互式终端增强，退回普通行式 REPL')
    .option('--fullscreen', '使用全屏 TUI（默认即全屏；保留该参数以兼容旧脚本）')
    .option('--scrollback', '退回保留终端滚动历史的滚动式交互界面')
    .option('--theme <name>', '终端配色主题：default | high-contrast | mono')
    .option('--ascii', '强制 ASCII 符号与纯文本链接（老控制台 / cmd.exe 回退）')
    .option('--max-rounds <n>', '覆盖预算：最大轮次')
    .option('--max-cost <usd>', '覆盖预算：最大花费')
    .option('-v, --verbose', '输出调试日志')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => deps.io.out(text),
      writeErr: (text) => deps.io.err(text),
    })
    .action(async (promptArgs: string[], options: GlobalOptions) => {
      // 只有显式写了 `--worktree` / `--no-worktree` 才算用户意图，其余交给配置里的 `worktree`。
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
