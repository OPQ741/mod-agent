/**
 * 分层沙箱：**只读 Git 检查走宿主机进程，其余命令进容器**。
 *
 * 为什么需要分层：Docker 后端每个命令一次 `docker run --rm`，冷启动 + 单核 +
 * alpine 镜像没有项目依赖，把高频的 `git status` / `git diff` 也塞进去，等于
 * 让"打开沙箱"变成"每次看 diff 先等一次容器启动"。而 `npm test` / `npm run build`
 * 这类真正需要隔离的命令并不多。
 *
 * 边界（硬约束，不是优化建议）：
 * 1. **轻档只放行只读 Git 检查**：`status/diff/log/show/...`，单段命令、参数不带
 *    路径穿越与可写/可执行开关（`-C` / `-c` / `--git-dir` / `--output` / `--no-index`
 *    等一律拒绝）。任何不确定形状 → 重档；
 * 2. **调用方显式要求 `networkProfile: "none"` 时，一律走重档**：进程后端做不到
 *    真断网，不能拿"轻档更快"去换掉一条明确的隔离要求；
 * 3. 轻档的真实能力由 `RestrictedSubprocessBackend` 自行声明（无网络、无文件系统隔离），
 *    这里不替它吹牛；`coverage` 文本必须把"轻档未隔离"说出来。
 */

import type {
  CommandOutputChunk,
  CommandRequestInput,
  CommandResult,
  NetworkProfile,
} from "../shared/contracts.js"
import type { SandboxBackend } from "./types.js"
import { parseCommandLine } from "../policy/command.js"
import path from "node:path"

/** 允许在宿主机执行的只读 Git 子命令。 */
const LIGHT_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "branch",
  "ls-files",
  "blame",
  "describe",
  "shortlog",
  "ls-tree",
  "cat-file",
])

/**
 * 只读 Git 检查里安全的开关。
 *
 * 白名单而不是黑名单：`git` 的参数空间太大（`-c core.pager=...` 可以直接拉起进程），
 * 漏一个就是一条逃逸。新参数要进来，必须有人看过它"最坏能做什么"。
 */
const LIGHT_FLAGS: ReadonlySet<string> = new Set([
  "--oneline",
  "--stat",
  "--short",
  "--porcelain",
  "--porcelain=v1",
  "--name-only",
  "--name-status",
  "--numstat",
  "--no-color",
  "--no-pager",
  "--no-ext-diff",
  "--no-renames",
  "--all",
  "--decorate",
  "--graph",
  "--abbrev-commit",
  "--relative",
  "--quiet",
  "--verify",
  "--abbrev-ref",
  "--pretty=oneline",
  "--format=oneline",
  "--",
  "-a",
  "-b",
])
const COUNT_FLAG = /^-\d+$/u

export type SandboxTier = "light" | "isolated"

/**
 * 判定一条命令该走哪一档。
 *
 * `networkProfile` 未指定时按"由后端决定"处理：轻档允许（它会用 inherit），
 * 显式 `none` 则必须重档 —— 见文件头的边界 ②。
 */
export function routeSandboxTier(
  request: Pick<CommandRequestInput, "executable" | "args" | "networkProfile">,
): SandboxTier {
  if (request.networkProfile === "none") return "isolated"

  const segments = parseCommandLine([request.executable, ...(request.args ?? [])].join(" "))
  if (segments.length !== 1) return "isolated"
  const segment = segments[0]
  if (!segment) return "isolated"

  const executable = path.basename(segment.executable).toLowerCase()
  if (executable !== "git" && executable !== "git.exe") return "isolated"

  const [subcommand, ...rest] = segment.args
  if (!subcommand || !LIGHT_GIT_SUBCOMMANDS.has(subcommand.toLowerCase())) return "isolated"
  for (const arg of rest) {
    if (arg.includes("..")) return "isolated"
    if (path.isAbsolute(arg)) return "isolated"
    if (!arg.startsWith("-")) continue
    if (LIGHT_FLAGS.has(arg) || COUNT_FLAG.test(arg)) continue
    return "isolated"
  }
  return "light"
}

export interface TieredSandboxOptions {
  light: SandboxBackend
  isolated: SandboxBackend
}

/**
 * 组合后端：能力位与默认档位都**按重档声明**（最保守的事实），
 * 逐命令路由另由 `routeSandboxTier` 决定。
 */
export class TieredSandboxBackend implements SandboxBackend {
  readonly id = "tiered-light-isolated"
  readonly capabilities: SandboxBackend["capabilities"]
  readonly defaultNetworkProfile: NetworkProfile

  constructor(private readonly options: TieredSandboxOptions) {
    this.capabilities = options.isolated.capabilities
    this.defaultNetworkProfile = options.isolated.defaultNetworkProfile
  }

  async isAvailable(): Promise<boolean> {
    return this.options.isolated.isAvailable()
  }

  async exec(
    request: CommandRequestInput,
    signal?: AbortSignal,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ): Promise<CommandResult> {
    const backend =
      routeSandboxTier(request) === "light" ? this.options.light : this.options.isolated
    return backend.exec(request, signal, options)
  }
}
