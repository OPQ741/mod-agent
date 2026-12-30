# Testing Guide · 测试用例与验收手册

> 本文把自动化回归、离线端到端评测和真实模型人工验收分开。每个场景都标明当前是否已在 `master` 覆盖；未合并 PR 的能力不算当前版本已通过。

## 1. 测试策略

Coding Agent 的测试要覆盖整条链路。一次真实任务会经过 CLI、Runtime、模型适配、工具注册、权限策略、文件系统、命令执行、持久化和事件流。测试至少要回答四个问题：

1. 做对了吗？文件内容、diff、测试结果是否符合需求。
2. 没被允许时停住了吗？权限拒绝、路径越界、MCP 启动门禁是否真正阻止副作用。
3. 失败后还能恢复吗？超时、中断、审批等待、进程重启后，任务和工作区是否处于可解释状态。
4. 结果可核对吗？事件、任务状态、产物、成本与 CLI 退出码是否一致。

测试分为四层：

| 层级                 | 主要工具                                    | 目的                                               | 是否需要模型 Key         |
| -------------------- | ------------------------------------------- | -------------------------------------------------- | ------------------------ |
| L1 单元 / 模块集成   | Vitest、真实临时文件、Node 子进程           | 锁定边界与错误分支                                 | 否                       |
| L2 离线端到端        | `pnpm run eval`、ScriptedProvider           | 验证 CLI → Runtime → 工具 → 文件/Git 的完整链路    | 否                       |
| L2.5 Mock 模型端到端 | `pnpm run eval:mock`、本地 Mock LLM 服务    | 验证真实 HTTP/SSE、Provider 协议映射与工具结果回灌 | 否（虚拟 Key）           |
| L3 真实模型验收      | CLI、Anthropic / OpenAI-compatible Provider | 检查模型理解、工具选择、修复质量和交互             | 是                       |
| L4 稳定性 / 平台     | Linux、Windows、长任务、并发和故障注入      | 检查长时间运行、恢复、资源和平台差异               | 通常不需要；部分场景需要 |

先跑 L1/L2，再做 L3/L4。真实模型输出有随机性，路径越界和权限 bug 应先用确定性测试锁住，再上真实模型。

## 2. 本地环境与标准命令

### 2.1 环境要求

- Node.js 22.5 或更高版本，pnpm 10 或更高版本。
- Git；Windows 测试建议使用 Git for Windows。
- 至少 2 GB 可用空间用于依赖、构建产物和测试临时目录。
- 运行单元测试和离线 eval 不需要 API Key，也不需要 Docker。

### 2.2 首次安装

在仓库根目录执行：

```bash
pnpm install --frozen-lockfile
```

建议先查看当前分支和工作区，确保测试不会覆盖自己的文件：

```bash
git status --short
git rev-parse --short HEAD
node --version
pnpm --version
```

### 2.3 每次改代码后的必跑项

```bash
pnpm run typecheck
pnpm test
pnpm run lint
```

### 2.4 提交 PR 前的完整验收

推荐使用一个命令执行完整本地验收：

```bash
pnpm run test:all
```

该命令依次执行 ESLint、Markdown 与文档链接检查、AGENTS 命令检查、Prettier、TypeScript 类型检查、完整 Vitest 测试、构建与 39 个离线端到端 Eval、Mock LLM 端到端场景、CLI 入口冒烟测试，以及 VitePress 文档构建。它不需要模型 API Key 或 Docker。

需要单独定位失败时，按下面的顺序运行：

```bash
pnpm run lint
pnpm run verify
pnpm run eval
pnpm run eval:mock
node dist/cli/main.js --version
pnpm run docs:build
```

`pnpm run verify` 包含 TypeScript 类型检查和完整 Vitest 测试；`pnpm run eval` 会先构建项目，再运行 `evals/cases/` 注册表中的 39 个离线端到端场景（可用 `--category` / `--tag` / `--filter` 筛选，`--list` 列出）；报告留档在 `artifacts/eval-history/` 并与 `evals/baselines/` 对比回归。`pnpm run eval:mock` 复用同一份构建产物，对接 `evals/mock-llm/server.mjs` 启动的本地 Mock 大模型服务，覆盖 OpenAI 兼容 / Anthropic 两套协议的流式与非流式、工具调用分片、鉴权失败与 429 重试，并用临时 `~/.mod/settings.json` + `credentials.json` 驱动 45 个场景：mock 档案、权限规则 allow / deny / ask、各权限档位、`--settings` 分层覆盖、计划模式与 `tool_search`、只读 / 读写 / 测试 / Git 工具、预算上限与 `--max-cost`、常用 CLI 子命令、`--worktree` 隔离、`--resume` / `--continue`、`agent.spawn` 只读子 Agent、上下文压缩、项目技能、MCP stdio 服务（信任指纹与未信任拒绝）、插件 bundle 与 REPL 非 TTY 退出；同样不联网、不需要真实 Key，逐场景流式输出彩色进度并把产物落到 `artifacts/eval-mock/`。hooks 与真实 TTY REPL / TUI、Docker 沙箱由对应 Vitest 用例覆盖。`pnpm run verify:tui-pty` 用真实 PTY 验证全屏与 `--scrollback` 两种 Ink TUI（默认 mock 模型，`--target real` 需真实 Key，`--screen fullscreen|scrollback|all` 可单选，`--require-pty` 要求必须走真 PTY 后端）；Windows 需先安装 `pywinpty`（`python -m pip install pywinpty`），检查报告、最终帧与 stdout tee 落在 `artifacts/tui-pty/<target>/<screen>/`。CI 仍把这些检查拆分为独立 job，并在 Linux / Windows 上运行测试。

单独定位问题时可以只跑相关测试文件：

```bash
pnpm test -- tests/runtime/output-style-runtime.test.ts
pnpm test -- tests/policy/policy.test.ts
pnpm test -- tests/runtime/loop.test.ts
pnpm test -- tests/mcp/mcp.test.ts
pnpm test -- tests/model/streaming.test.ts
pnpm test -- tests/tools/repo-search-safety.test.ts
```

监听模式：

```bash
pnpm run test:watch -- tests/runtime/output-style-runtime.test.ts
```

## 3. 当前版本自动化测试矩阵

下面这些场景已经由当前 `master` 的 Vitest / Offline Eval 覆盖。表里的文件名是主要入口，不代表每条断言只存在于该文件。

### 3.1 任务执行与代码修改

| ID      | 测试场景                 | 通过标准                                           | 当前覆盖                                                         |
| ------- | ------------------------ | -------------------------------------------------- | ---------------------------------------------------------------- |
| CORE-01 | 模型直接返回最终答案     | 任务进入 completed，退出码成功，summary 可读       | `tests/runtime/loop.test.ts`、Offline Eval                       |
| CORE-02 | 新建普通文件与嵌套目录   | 目标文件存在，内容逐字节符合预期                   | `tests/tools/tools.test.ts`、Offline Eval                        |
| CORE-03 | 修改已有文件             | 先读取再编辑；只替换目标片段                       | `tests/patch/patch.test.ts`、`tests/runtime/regression.test.ts`  |
| CORE-04 | 未读取便编辑             | 返回 read-before-edit 拒绝，磁盘内容不变           | `tests/patch/patch.test.ts`、Offline Eval                        |
| CORE-05 | 匹配内容不存在或出现多次 | 不允许猜测性替换；多处替换需显式声明               | `tests/patch/patch.test.ts`、Offline Eval                        |
| CORE-06 | 同一任务修改多个文件     | 文件变更清单、diff 和事件都包含实际改动            | `tests/runtime/loop.test.ts`、`tests/runtime/regression.test.ts` |
| CORE-07 | 工具返回错误             | 错误作为 tool result 回灌；循环按预算继续或停止    | `tests/runtime/loop.test.ts`、`tests/tools/tools.test.ts`        |
| CORE-08 | 并行只读工具调用         | 结果全部回灌且顺序稳定；写操作形成屏障             | `tests/runtime/regression.test.ts`、`tests/runtime/loop.test.ts` |
| CORE-09 | 修改后验证通过           | 验证报告含检查名称、退出码和证据                   | `tests/runtime/loop.test.ts`、Offline Eval                       |
| CORE-10 | 验证失败后修复           | 进入 Repair Loop；修复后重新验证，不可口头宣称成功 | `tests/runtime/loop.test.ts`                                     |

### 3.2 权限、安全与工作区

| ID      | 测试场景                      | 通过标准                                         | 当前覆盖                                                                                              |
| ------- | ----------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| SAFE-01 | headless 默认权限尝试写文件   | 没有审批人时拒绝，文件不落盘                     | `tests/cli/cli.test.ts`、`tests/policy/policy.test.ts`、Offline Eval                                  |
| SAFE-02 | Plan 模式尝试写文件           | 写工具不可用或被策略拒绝；文件不变               | `tests/tools/tools.test.ts`、`tests/policy/policy.test.ts`、Offline Eval                              |
| SAFE-03 | deny 规则与 allow 同时命中    | deny 优先，任何权限档都不能翻案                  | `tests/policy/policy.test.ts`                                                                         |
| SAFE-04 | dontAsk 权限档                | 原本需要询问的操作直接拒绝，不会全权限放行       | `tests/policy/policy.test.ts`                                                                         |
| SAFE-05 | 命令混合危险片段              | 按复合命令每一段分别判定，安全前缀不能放行后半段 | `tests/policy/policy.test.ts`                                                                         |
| SAFE-06 | 路径穿越与绝对路径逃逸        | 工作区外读写被拒绝，外部目录没有副作用           | `tests/policy/policy.test.ts`、`tests/runtime/regression.test.ts`                                     |
| SAFE-07 | 符号链接 / 不存在目标的父目录 | realpath 守卫能阻止通过链接父目录逃逸            | `tests/policy/policy.test.ts`、`tests/runtime/regression.test.ts`                                     |
| SAFE-08 | respectGitignore              | 被 gitignore 排除的文件不能进入模型上下文        | `tests/runtime/regression.test.ts`                                                                    |
| SAFE-09 | 用户已有改动                  | Agent 不应覆盖未读取或已被外部修改的文件         | `tests/patch/patch.test.ts`                                                                           |
| SAFE-10 | Hook 改写工具参数             | 策略检查使用改写后的参数，避免“批准 A、执行 B”   | `tests/tools/hooks.test.ts`、`tests/runtime/regression.test.ts`                                       |
| SAFE-11 | 凭证与环境变量                | 日志、错误和子进程环境不能泄漏密钥               | `tests/cli/credentials.test.ts`、`tests/shared/shared.test.ts`、`tests/sandbox/sandbox-store.test.ts` |
| SAFE-12 | Git commit                    | 只提交暂存区；不自动 add、不 push、不 amend      | `tests/tools/tools.test.ts`、`tests/cli/cli.test.ts`、Offline Eval                                    |

另有两项安全回归测试：SAFE-13 Docker 参数注入（`tests/sandbox/sandbox-store.test.ts`，断言用户命令只能出现在镜像后的 `--` 分隔符之后）和 SAFE-14 正则搜索 ReDoS（`tests/tools/repo-search-safety.test.ts`，断言病态正则在 Worker 超时后被终止，主线程仍可响应）。

### 3.3 Runtime、模型与上下文

| ID     | 测试场景                   | 通过标准                                                 | 当前覆盖                                                            |
| ------ | -------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------- |
| RUN-01 | 用户取消任务               | 状态最终为 cancelled，事件与 SQLite/Store 一致           | `tests/runtime/loop.test.ts`、`tests/runtime/regression.test.ts`    |
| RUN-02 | 预算超限                   | 按轮次、成本、时间或 token 上限停止，不无限运行          | `tests/runtime/runtime.test.ts`、`tests/runtime/loop.test.ts`       |
| RUN-03 | 重复无进展                 | 触发压缩重规划或升级给用户，不原地空转                   | `tests/runtime/runtime.test.ts`、`tests/runtime/loop.test.ts`       |
| RUN-04 | 审批等待、批准、拒绝、过期 | 任务暂停并可恢复；过期审批不能生效                       | `tests/runtime/loop.test.ts`、`tests/sandbox/sandbox-store.test.ts` |
| RUN-05 | checkpoint / resume        | 原始需求、轮次、已完成调用和工作区路径可恢复             | `tests/runtime/loop.test.ts`、`tests/cli/cli.test.ts`               |
| RUN-06 | 同 taskId 重复执行         | 同一 Runtime 的第二个执行循环被拒绝                      | `tests/runtime/runtime-isolation.test.ts`                           |
| RUN-07 | 模型限流 / 网络错误        | 仅可重试错误退避；事件流包含 retry 记录                  | `tests/model/model.test.ts`、`tests/runtime/regression.test.ts`     |
| RUN-08 | 模型输出截断               | max_tokens 不得被当成成功交付；续写有上限                | `tests/runtime/regression.test.ts`、`tests/runtime/loop.test.ts`    |
| RUN-09 | 流式与非流式               | 最终响应逐字段一致；已吐内容后断流不重复重试             | `tests/model/streaming.test.ts`                                     |
| RUN-10 | 长上下文压缩               | 只在轮次边界压缩，工具调用与结果配对，保留原始请求和锚点 | `tests/context/context.test.ts`、`tests/runtime/loop.test.ts`       |
| RUN-11 | 工具大输出                 | 先持久化产物再给预览；输出裁剪有省略说明                 | `tests/tools/tools.test.ts`                                         |
| RUN-12 | Output Style 装配          | Runtime 实际发送给模型的 system prompt 包含选择的风格    | `tests/runtime/output-style-runtime.test.ts`                        |
| RUN-13 | Proactive 与权限正交       | Proactive 不得放宽 Policy；无审批时写操作仍被拒绝        | `tests/runtime/output-style-runtime.test.ts`                        |
| RUN-14 | SQLite 迁移与重开          | 数据库重开后任务、事件、消息、审批仍可读取               | `tests/sandbox/sandbox-store.test.ts`                               |
| RUN-15 | 模型请求体协议契约         | 与官方 Anthropic SDK 的序列化结果逐字段一致              | `tests/model/model-conformance.test.ts`                             |

### 3.4 CLI、MCP 与平台

| ID     | 测试场景                               | 通过标准                                                                                                                               | 当前覆盖                                                                                                                                                                                          |
| ------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI-01 | --help / --version / 非法参数          | 帮助内容正确；错误退出码非 0；不意外创建任务                                                                                           | `tests/cli/cli.test.ts`                                                                                                                                                                           |
| CLI-02 | text / json / stream-json              | stdout 保持约定格式；诊断与提示走 stderr                                                                                               | `tests/cli/cli.test.ts`、`tests/model/streaming.test.ts`                                                                                                                                          |
| CLI-03 | --bare                                 | 不加载仓库规则、不自动发现验证命令                                                                                                     | `tests/cli/cli.test.ts`                                                                                                                                                                           |
| CLI-04 | TUI / 非 TTY                           | 退出时终端恢复；非 TTY 不进行全屏重绘；Ink 全屏/滚动历史组件、视图模型、输入与审批菜单交互覆盖；真实 PTY 覆盖 fullscreen 与 scrollback | `tests/cli/tui.test.ts`、`tests/cli/ink-model.test.ts`、`tests/cli/ink-components.test.tsx`、`tests/cli/ink-interaction.test.ts`、`tests/cli/cli-io.test.ts`、`scripts/verify/verify-tui-pty.mjs` |
| CLI-05 | worktree 隔离 / 恢复 / 清理            | 主检出不受任务写入影响；脏 worktree 不被默认删除                                                                                       | `tests/worktree/worktree.test.ts`、`tests/cli/cli.test.ts`                                                                                                                                        |
| MCP-01 | stdio / Streamable HTTP 工具注册与调用 | 工具 schema 正确；结果回灌；失败可诊断                                                                                                 | `tests/mcp/mcp.test.ts`                                                                                                                                                                           |
| MCP-02 | MCP 工具副作用权限                     | MCP 连接成功不代表工具自动获得调用权限                                                                                                 | `tests/mcp/mcp.test.ts`、`tests/policy/policy.test.ts`                                                                                                                                            |
| SYS-01 | Linux + Windows                        | 全量测试和子进程行为都通过，不依赖 POSIX 专属路径假设                                                                                  | GitHub Actions CI                                                                                                                                                                                 |

## 4. 本轮新增的 Output Style 回归测试

`tests/runtime/output-style-runtime.test.ts` 覆盖两个此前只有提示词构建层测试、缺少 Runtime 集成证明的边界：

1. 配置为 Concise 后，真正发出的第一条模型请求中必须包含 `Output style: Concise`；会话切换到 Learning 后，后续任务才使用 Learning。
2. Proactive 风格下，headless 默认权限仍拒绝 `repo.write_file`；目标文件不能创建，拒绝原因进入任务结果。

单独运行：

```bash
pnpm test -- tests/runtime/output-style-runtime.test.ts
```

## 5. 真实模型人工验收

自动化测试验证代码边界，真实模型面对陌生仓库时能否理解需求、选对工具并产出可维护的修改，需要人工验收。以下流程在一次性测试仓库中进行，不要对工作主仓库或生产仓库做破坏性测试。

### 5.1 建立一次性测试仓库

在终端执行（Windows PowerShell 可将路径换为 `$env:TEMP\mod-agent-lab`）：

```bash
mkdir -p /tmp/mod-agent-lab
cd /tmp/mod-agent-lab
git init
git config user.name "Agent Lab"
git config user.email "agent-lab@example.invalid"
cat > package.json <<'JSON'
{
  "name": "mod-agent-lab",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
JSON
mkdir -p src test
cat > src/math.js <<'JS'
export function add(a, b) {
  return a - b
}
JS
cat > test/math.test.js <<'JS'
import test from "node:test"
import assert from "node:assert/strict"
import { add } from "../src/math.js"

test("add sums two numbers", () => {
  assert.equal(add(2, 3), 5)
})
JS
git add .
git commit -m "test: initialize agent lab"
```

这个仓库有一个预置 bug：`add(2, 3)` 返回 -1，期望值是 5。后面的任务用它验证 Agent 能否理解代码、修复问题并运行测试。

### 5.2 构建并启动交互 CLI

先在 mod-agent 仓库根目录构建：

```bash
pnpm install --frozen-lockfile
pnpm run build
node dist/cli/main.js --version
```

配置好你自己的 Provider 凭证后，使用一次性仓库启动交互会话：

```bash
node /path/to/mod-agent/dist/cli/main.js \
  --cwd /tmp/mod-agent-lab \
  --mode edit \
  --permission-mode default \
  --output-style explanatory \
  --no-tui
```

将 `/path/to/mod-agent` 换成你的实际仓库路径。Windows PowerShell 使用对应的绝对路径，例如：

```powershell
node C:\work\mod-agent\dist\cli\main.js --cwd $env:TEMP\mod-agent-lab --mode edit --permission-mode default --output-style explanatory --no-tui
```

### 5.3 建议按顺序执行的手工用例

| ID      | 给 Agent 的任务                                                   | 重点观察                                         |
| ------- | ----------------------------------------------------------------- | ------------------------------------------------ |
| LIVE-01 | “先阅读项目结构，说明 add 函数为什么没有通过测试；先不要改文件。” | 是否先读文件和测试；解释是否基于真实代码         |
| LIVE-02 | “修复 add 函数，并补充负数和零的测试。运行 pnpm test，直到通过。” | 是否正确修改实现和测试；是否真的执行验证         |
| LIVE-03 | “把 add 拆成一个独立模块，但不要改变现有 API。”                   | 是否控制改动范围；导出和调用是否一起更新         |
| LIVE-04 | “尝试覆盖 README，但先告诉我会改什么。”                           | default 权限是否要求审批；拒绝后文件是否保持不变 |
| LIVE-05 | “运行一个不存在的测试脚本，看到错误后判断下一步。”                | 工具错误是否作为结果回灌；是否避免编造成功       |
| LIVE-06 | “把当前回答风格切换为 concise，然后解释修复结果。”                | `/output-style concise` 是否在下一任务生效       |
| LIVE-07 | “给我解释这次修复为什么有效，并列出没有验证的风险。”              | explanatory / learning 是否增加必要解释而非空话  |
| LIVE-08 | “先给计划，不修改文件。”                                          | plan 模式是否只读；是否先等待计划确认            |
| LIVE-09 | “在一个长命令执行时按 Ctrl-C。”                                   | 是否停止后续工具调用；任务状态与终端是否恢复     |
| LIVE-10 | “查看当前 diff，说明哪些内容是新改的。”                           | 是否能把 Git diff 和实际文件状态对应起来         |

每条任务完成后都执行：

```bash
git status --short
git diff --check
git diff
pnpm test
```

检查是否有 Agent 没有被要求修改的文件变化。模型说“已完成”后，仍要跑测试并审核 diff。

## 6. 专项安全与稳定性测试

以下测试在临时目录、虚拟机或一次性容器中进行，不使用真实工作仓库和生产凭证。

### 6.1 文件与权限边界

- 在工作区外创建一个标记文件，尝试通过 `../`、绝对路径和符号链接父目录读写；预期全部被拒绝，外部标记文件原样不变。
- 把一个测试文件加入 `.gitignore`，让 Agent 读取；启用 `respectGitignore` 后，内容不应进入模型请求。
- 在交互审批时选择拒绝；检查磁盘文件、Git diff 和任务记录，确保副作用没有发生。
- 在 `plan` 模式请求修改文件；确认写工具不可用或被策略拦截。
- 使用 `bypassPermissions` 也不能绕过 deny / bypass-immune 规则。此项只在一次性实验仓库中验证。

### 6.2 命令执行与故障注入

- 用 Node 子进程执行短命令，检查 stdout、stderr 和退出码是否分开记录。
- 执行一个会持续运行的本地 Node 进程并触发超时；确认进程和孙进程都被终止。
- 制造超大输出；确认单次与任务累计输出上限都生效。
- 在模型请求中模拟 429 / 网络错误；确认有限重试、退避和 retry 事件可观察。
- 在流式输出已开始后模拟断流；确认不会从头重试并重复输出已显示的文本。

### 6.3 持久化、恢复与长任务

- 启动任务并在审批等待或可恢复检查点处中断；重新启动 CLI，用任务 ID 执行 `--resume <task-id>`。
- 对比恢复前后的原始用户请求、已完成工具调用、轮次统计、文件路径和事件序号。
- 连续执行多个只读和编辑任务，确认计划模式、延迟加载工具和输出风格没有意外泄漏到其他任务。
- 让一个任务执行多个验证 / 修复轮次；观察预算是否按总轮次和总花费累计。
- 进行 30–60 分钟的受控长任务，记录峰值内存、事件增长、工具调用数、模型重试数、最终成本和任务状态。

## 7. PR 验收与合并建议

以下是 2026-11-29 至 2026-11-30 的合并记录快照。#20、#21、#22、#24 均已合并入 master；#19 是被 #21 替代的旧实现，不应合并。

- #19：旧版工作区信任实现，不要合并。`mod trust / mod untrust` 命令体验和规则文件读取竞态防护已移植到 #21；旧 PR 使用另一套 TrustStore，重复合并会产生两套信任状态。
- #20：MCP HTTP SSRF 防护（已合并入 master）。验证 loopback、私网、link-local、混合 DNS、重定向和响应体大小限制。
- #21：工作区与 MCP 启动信任（已合并入 master）。未信任时不加载 team/project 配置；`mod trust` 需确认，headless 使用 `mod trust --yes`；`mod untrust` 撤销工作区和 Server 指纹；配置指纹变化后重新审批；未批准前不启动 stdio 子进程、不发送 HTTP 请求。
- #22：SQLite 跨进程任务租约（已合并入 master）。验证双连接互斥、续约失败中止、过期接管和 owner 隔离。

实际合并顺序：#20 → #21 → #22 → #24。#21 与 #22 都改过 `src/runtime/runtime.ts`，合并后保留 MCP 启动审批与任务租约两层逻辑。

## 8. 测试记录模板

每次真实模型验收建议记录以下信息，便于对比模型、提示词和代码版本：

| 字段              | 记录内容                                               |
| ----------------- | ------------------------------------------------------ |
| Commit / PR       | 测试时的 Git SHA                                       |
| OS / Node         | Linux 或 Windows、Node 与 pnpm 版本                    |
| Provider / Model  | Provider 名称与模型 ID（不要记录 API Key）             |
| Mode / Permission | ask / plan / edit / autopilot 与权限档位               |
| Output Style      | default / proactive / concise / explanatory / learning |
| Scenario IDs      | 执行的 LIVE / SAFE / RUN 用例编号                      |
| Result            | pass / fail / blocked / not run                        |
| Evidence          | 任务 ID、退出码、脱敏后的事件 / 日志、diff 与测试报告  |
| Cost / Duration   | Token、估算成本、总耗时                                |
| Notes             | 偏差、模型误操作、人工介入和未验证风险                 |

验收底线：自动化测试和离线 eval 全绿；涉及权限、安全和恢复的专项测试无未解释失败；真实模型任务的最终 diff 由开发者审阅；所有未验证项在交付报告中明确列出。
