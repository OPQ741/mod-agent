# Architecture Layers · 8 层契约

> 这份文档回答：改代码时，这一层能依赖谁、出错该返回什么、该不该发事件。
>
> 分工：[architecture.md](./architecture.md) 讲为什么这样分层和 ADR 的依据；[codebase-map.md](./codebase-map.md) 讲每个目录放什么、多少行、结构债在哪；本文只讲层与层之间的契约，也是 [scripts/eslint/boundaries.mjs](https://github.com/OPQ741/mod-agent/blob/master/scripts/eslint/boundaries.mjs) 那张规则表的人读版本。层次编号（L1–L8）以本文 §1.1 为准，architecture.md 与 codebase-map.md 不引入第二套编号。
>
> 写作纪律：只写今天成立的契约。还没落地的能力进 §5，不混进正文冒充现状；规则表里故意留白的借道进 §4，不写成理想态，否则 lint 永远是红的。

## 1. 8 层与目录映射

### 1.1 映射

“层”指职责，“目录”指物理位置，两者不一一对应：L4 有五个目录，L6 有三个。`src/` 现有 18 个目录——16 个落在下面这 8 层里，`config/` 与 `shared/` 横切在所有层之外（每个目录放什么见 [codebase-map.md](./codebase-map.md) §3）。改代码时先判断改动属于哪一层，再确认它落在哪个目录。**层次编号以本节为唯一口径**：其他文档提到 L1–L8，指的都是这张表。

| 层            | 目录                                          | 这一层管什么                               | 规则表状态                         |
| ------------- | --------------------------------------------- | ------------------------------------------ | ---------------------------------- |
| L1 交互       | `cli/` `sdk/`                                 | 解析输入、渲染输出、审批交互               | `sdk` 只许经 runtime；`cli` 无规则 |
| L2 编排       | `runtime/`                                    | 任务生命周期、主循环、状态机、预算、子代理 | 有                                 |
| L3 模型       | `model/`                                      | 协议适配、流式、重试、记账                 | 有                                 |
| L4 工具与扩展 | `tools/` `mcp/` `skills/` `plugins/` `patch/` | 能力表面、外部工具、技能、插件、编辑算法   | 有（`plugins` 未纳入）             |
| L5 上下文     | `context/`                                    | 决定模型看到什么：提示词、规则、检索、压缩 | 有                                 |
| L6 执行与安全 | `policy/` `sandbox/` `worktree/`              | 判定能不能做、隔离执行、工作区隔离         | 有                                 |
| L7 持久化     | `store/`                                      | 任务、事件、会话、检查点、审批、产物       | 有（含 1 条借道）                  |
| L8 质量与观测 | `observability/` `validation/`                | 日志、指标、验证执行与报告归一化           | 有（`validation` 含 1 条借道）     |

`config/` 与 `shared/` 不在这 8 层里。`shared/` 是唯一叶子层：所有层都能 import 它，它只 import 自己。`config/` 是横切的装配输入（分层合并语义见 [security.md §4.1](../security.md)），由 `cli`、`runtime`、`policy`、`model` 各自读取；规则表把它和 `observability`、`patch`、`skills`、`worktree` 归进"只许依赖 shared"一组。

### 1.2 依赖方向

```mermaid
flowchart TD
    L1["L1 交互 · cli / sdk"] --> L2["L2 编排 · runtime"]
    L2 --> L3["L3 模型 · model"]
    L2 --> L4["L4 工具 · tools / mcp / skills / plugins / patch"]
    L2 --> L5["L5 上下文 · context"]
    L2 --> L6["L6 执行与安全 · policy / sandbox / worktree"]
    L2 --> L7["L7 持久化 · store"]
    L2 --> L8["L8 质量 · observability / validation"]
    L4 --> L6
    L5 --> L3
    L6 --> L7
    L8 --> L4
    L3 --> S["shared · 唯一叶子层"]
    L4 --> S
    L5 --> S
    L6 --> S
    L7 --> S
    L8 --> S
```

图里只画允许的边，不含全部真实数据流。两条容易记错：

- `L4 → L6`：工具执行器要拿策略判定，但工具本身不碰 `sandbox`（规则表明确禁 `tools` import `sandbox`）——命令类工具把 `CommandRequest` 交给 runtime，由 runtime 转给 sandbox。
- `L8 → L4`：`validation/runner` 复用 `tools/builtin/command` 的失败摘要函数，这是 §4 记的借道，并非设计意图。

## 2. 逐层契约

每层四个字段：对外接口、禁止依赖、失败语义、可观测事件。"对外接口"只列跨层可见的符号——层内私有实现不进契约。

### 2.1 L1 · 交互（`cli/` `sdk/`）

- **对外接口**：`runCli()`、`CliSession`、`createProcessIo` / `createMemoryIo`、`renderEventText`、`buildJsonResult`、`parseOutputFormat`；SDK 侧只有 `query()` 与 `QueryOptions` / `QueryResult`。
- **禁止依赖**：`sdk` 只能经 `runtime` 拿能力（ADR-10，lint 强制）。`cli` 没有反向依赖约束——它要装配 provider、探测 sandbox、读 store，必须能到各层。代价是 CLI 侧绕过 runtime 的写法 lint 拦不住，只能靠 review 和 ADR-10 的自觉。
- **失败语义**：退出码只有三档——`EXIT_OK` / `EXIT_ERROR` / `EXIT_BLOCKED`，由 `exitCodeFor()` 从终态映射。渲染层不判断业务成败，只格式化事件。
- **可观测事件**：不 emit，只消费。`--output-format stream-json` 把事件流原样输出，不做二次加工。

### 2.2 L2 · 编排（`runtime/`）

- **对外接口**：`AgentRuntime`（create / createTask / run / resume / pause / cancel / decideApproval / diff / doctor / close）、`runTask()`（异步生成器）、`driveTask()`、`ProgressGuard`、`checkBudget` / `assertWithinBudget` / `budgetPressure`、`canTransition` / `assertTransition`。
- **内部分工**：`AgentRuntime` 仍是唯一门面，实现拆成三个私有子系统，全部在构造函数里注入、共享同一份 `store` / `runningTasks` / `taskStates`，没有各自的状态副本。可变项（`ModelGateway`、`OutputStyle`、技能索引）一律传 getter——`/model` 切了 provider，执行层必须立刻看到新网关，传快照就会拿着旧网关跑。
  - `lifecycle.ts`（`TaskLifecycle`）：状态迁移，createTask / pause / cancel / resume / decideApproval / isApproved。`appendEvent` 故意留在门面，生命周期只拿回调写事件——"事件只能由 runtime 发"这条不变量必须有唯一落点。`TASK_LEASE_TTL_MS` 以 `leaseTtlMs` 注入，`run()` 与 `resume()` 必须同值，否则续跑会提前丢租约。
  - `turn.ts`（`TaskRunner`）：单次执行，`run()` 与 `runInternal()`。对外签名 `AsyncGenerator<TaskEvent, LoopOutcome, void>` 不变，门面只做 `return yield*` 委托——裸 `yield*` 会丢 `LoopOutcome`，消费端拿不到终止结果。
  - `capabilities.ts`（`CapabilityAssembler`）：能力装配，内置工具注册、插件包、项目技能、MCP server 探测。`isActive` / `hasPlan` 走 `peekTaskState` 而不是 `taskState`——查询不得顺手创建空状态。
- **禁止依赖**：`cli`、`sdk`；不得 import `node:fs` / `node:child_process`（白名单两处：`loop/artifacts.ts` 落产物、`runtime.ts` 写计划文件与解析工作区路径）；不得直接引用 `model/providers/anthropic`、`model/providers/openai-compat`，只能经 `ModelGateway`。
- **失败语义**：业务错误一律 `AppError` + `ErrorCode`；非法状态转换抛 `IllegalTransitionError`，不吞。拒绝次数达上限返回 `DENIAL_LIMIT_REACHED` 并让任务进 `failed`——这属于控制流，不做异常穿透。预算、无进展、取消、超时分别映射 `BUDGET_EXCEEDED` / `NO_PROGRESS` / `CANCELLED` / `TASK_EXPIRED`。终态只有四种：`completed` / `failed` / `cancelled` / `expired`。
- **可观测事件**：`TASK_EVENT_TYPES` 的全部 emit 点都在 `runtime/loop/`（`events.ts` 提供 `emit` 与 seq 分配）。其他层只返回结果或回调，由 runtime 转成事件——包括模型层的 `retry.api`（gateway 通过 `onRetry` 回调交上来）和沙箱的输出增量。

### 2.3 L3 · 模型（`model/`）

- **对外接口**：`ModelGateway`、`ModelProvider` 契约（`capabilities` / `generate` / `generateStream`）、`AnthropicProvider`、`OpenAICompatProvider`、`ScriptedProvider`、`resolveModelProfile`、`resolveContextWindowTokens`、`estimateCost`、`DEFAULT_PRICING`。
- **禁止依赖**：只许 `shared` 与 `config`（`profiles.ts` 读 `HttpUrlSchema`、写用户设置，见 §4）。
- **失败语义**：`MODEL_TIMEOUT` / `MODEL_RATE_LIMIT` / `MODEL_NETWORK` / `MODEL_AUTH_FAILED` / `MODEL_BAD_REQUEST` / `MODEL_INVALID_OUTPUT` / `MODEL_EXHAUSTED` 走统一重试与分类；`MODEL_STREAM_INTERRUPTED` 不可重试——增量已经吐出去了，重放会让用户看到重复的半段文本，它唯一的价值是携带 `details.toolCalls` 交给主循环补配对后继续，且每任务最多恢复一次。
- **可观测事件**：不 emit。`retry.api` 的载荷由 `RetryEvent` 定义，gateway 只回调，由 runtime 落成事件。

### 2.4 L4 · 工具与扩展（`tools/` `mcp/` `skills/` `plugins/` `patch/`）

- **对外接口**：`ToolRegistry`（`register` / `registerWithLengthCheck` / `assemble`）、`ToolExecutor`、`AgentTool` 契约（`name` / `description` / `inputSchema` / `risk` / `idempotency` / `streamsOutput` / `execute`）、内置工具工厂（`repo.*`、`command.run`、`test.run`、`plan.*`、`tool_search`、`agent.spawn`）、`EditEngine`、`diffText`、`formatUnifiedDiff`。
- **禁止依赖**：`tools` 不得 import `runtime` / `sandbox` / `store`；`patch` 与 `skills` 只许 `shared`。`plugins` 见 §4——它今天没有规则兜住。
- **失败语义**：`TOOL_TIMEOUT` / `TOOL_PERMISSION_DENIED` / `TOOL_SCHEMA_INVALID` / `TOOL_NOT_FOUND` / `TOOL_CANCELLED` / `TOOL_FAILED`；编辑类另有 `PATCH_CONFLICT` / `EDIT_NOT_FOUND` / `EDIT_NOT_UNIQUE` / `READ_BEFORE_EDIT` / `MTIME_CHANGED` / `FILE_TOO_LARGE`。工具错误一律转成 `is_error: true` 的 `tool_result` 回喂模型，不向上抛穿循环。
- **可观测事件**：不 emit。`tool.started` / `tool.progress` / `tool.completed` 由 loop 按执行结果发；`tool.progress` 只对声明 `streamsOutput` 的工具开，且节流后落库。
- **外部工具的默认值**：MCP server 没声明风险时，一律 `risk: "external_side_effect"` + `idempotency: "non_idempotent"`，即最严档。这是 fail-closed：协议本身不 enforce 安全，consent 必须由实现方做。

### 2.5 L5 · 上下文（`context/`）

- **对外接口**：`buildStaticSystemPrompt`、`buildDynamicContext`、`buildUserRequest`、`bundleRules`、`collectRuleFiles`、`RULE_FILE_NAMES`、`compact`、`dedupeMessages`、`shouldCompact`，以及 `repo-map` 的索引能力。
- **禁止依赖**：只许 `shared` / `context` / `model` / `observability`。不驱动执行、不判权限。
- **失败语义**：不抛业务错误。压缩是"降级事实"，必须发 `task.warning`（`reason: "context_compacted"`，带压缩前后 token 数与折叠条数）；输出被截断发 `reason: "output_truncated"`。超预算由 L2 判，不在这里判。
- **可观测事件**：不 emit。

### 2.6 L6 · 执行与安全（`policy/` `sandbox/` `worktree/`）

- **对外接口**：`PolicyEngine`、`PathGuard`、`parseCommandLine` / `splitCommandLine` / `stripWrappers`、`selectSandbox` / `RestrictedSubprocessBackend` / `DockerBackend`、`runProcess` / `killTree`、worktree 的创建 / 清理 / diff。
- **禁止依赖**：`policy` 只许 `shared` / `config`；`sandbox` 只许 `shared` / `policy` / `config`；`worktree` 只许 `shared`。三者都不得 import `runtime` / `tools` / `model`——判定必须能脱离编排独立测试。
- **失败语义**：`TOOL_PERMISSION_DENIED` / `APPROVAL_REQUIRED` / `APPROVAL_EXPIRED` / `APPROVAL_DENIED` / `PATH_POLICY_VIOLATION` / `COMMAND_DENIED` / `SANDBOX_FAILURE` / `SANDBOX_UNAVAILABLE` / `WORKSPACE_CONFLICT`。网络类必须区分 `NETWORK_BLOCKED`（内核级真断网）与 `NETWORK_INTENT_BLOCKED`（只是猜它要联网，`node build.js` 照样能出去）；两者混用等于用错误码假装有隔离。
- **可观测事件**：不 emit。`approval.required` / `approval.decided` / `approval.expired` 由 loop 在判定前后发。
- **顺序不可调换**：`preToolUse` hook → policy 判定 → sandbox 执行。钩子能改写入参，先判定后执行就是"批准 A、执行 B"。

### 2.7 L7 · 持久化（`store/`）

- **对外接口**：`Store`（任务、租约、事件、会话消息、检查点、审批、工具调用、产物八组方法）、`createStore`、`SqliteStore`、`MemoryStore`、`VersionConflictError`。
- **禁止依赖**：只许 `shared`（以及待消除的 `model` 类型借道，见 §4）。上层逻辑不得下沉进持久化层——store 不判断"该不该存"，只保证"存了就一致"。
- **失败语义**：`VersionConflictError` 表示乐观锁冲突，本次转换作废、由调用方重读重试；SQLite 打不开时进 degraded 模式并记原因，任务仍能跑，但交付报告必须写明持久化降级。
- **可观测事件**：不 emit，只持久化。`checkpoint.created` 由 loop 发。硬约束：`append` 与 `transition` 同事务、`(task_id, seq)` 唯一、审批与 `parameter_hash` 绑定且只生效一次。

### 2.8 L8 · 质量与观测（`observability/` `validation/`）

- **对外接口**：`Logger`、`Metrics`、`noopLogger`、`buildTaskTrace`（事件流 → Agent Trace 投影，纯函数）、`buildTaskEnvironment`（运行指纹，纯函数）、`detectAnomalies`（trace 上的离线异常检测，纯函数）、`diffTaskTraces`（两次运行的行为对比，纯函数）；`runChecks`、`mapAcceptance`、`summarizeReport`。
- **禁止依赖**：`observability` 只许 `shared`；`validation` 许 `shared` + `tools`（借道，见 §4）。
- **失败语义**：检查失败映射为 `TYPECHECK_FAILED` / `LINT_FAILED` / `TEST_FAILED` / `BUILD_FAILED`；被策略拦下的检查记 `blocked` 并把整体判为 `partial`——"没跑"不算"通过"，这条在交付报告里必须显式写出。
- **可观测事件**：不 emit。`validation.started` / `validation.completed` 由 loop 发。

## 3. 跨层不变量

以下八条不针对某一层，任何改动都不能破：

1. `shared` 是唯一叶子：可被任何层 import，自己只 import 自己。往 `shared` 里加东西前先确认它真的被两层以上需要。
2. 只有 runtime 同时看得见 model / tools / policy / sandbox / store 五者，其余层两两互不知道。想让 A 层直接调 B 层时，先问"能不能变成 runtime 转发"。
3. 模型看到的工具入参必过 schema；外部数据（DB 读回、MCP wire、JSON 列、`package.json`）必过 `shared/guards` 或 Zod，不允许 `as` 直接断言。
4. 写操作顺序固定：hook → 判定 → 执行。
5. 事件只有 runtime 发，其他层用返回值或回调表达事实。
6. 错误必须带 `ErrorCode`，禁止匹配报错文案决定分支。
7. 有副作用的工具必须声明 `risk` 与 `idempotency`；外部工具未声明时按最严档处理。
8. 非幂等动作结果未知时不重试，记 `outcome_unknown`，由恢复流程查证。

## 4. 已知借道与未覆盖目录

四条借道已于 2026-12-15 全部消除（T3）：跨层类型各自找到了归宿，边界规则随之收紧，`eslint` 不再需要为它们留白。剩下一个没被纳入 `ALL_LAYERS` 的目录。

| 原借道               | 归宿                                                                                | 现状                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `store → model`      | 消息形状 → `shared/message.ts`                                                      | 已消除：store 三个文件改指 shared，`model/types` 只 re-export                             |
| `tools → model`      | 工具声明 → `shared/tool-spec.ts`                                                    | 已消除：`tools/registry` 改指 shared                                                      |
| `validation → tools` | 失败摘要 → `shared/failure-summary.ts`（依赖 `shared/output-notice.ts`）            | 已消除：`validation/runner` 改指 shared                                                   |
| `model → config`     | 端点校验 → `shared/url.ts`；档案模型 → `shared/model-profiles.ts`；落盘副作用归 cli | 已消除：`profiles.ts` 只 re-export 纯 schema / 解析辅助，写盘由 cli 调 `saveUserSettings` |

`model → config` 这一条没法靠搬文件消灭：`HttpUrlSchema` 搬走只解决了"读规则"，真正的问题是配置落盘与投影都在 config 层。配置文件路径、合并语义、写失败的报错是 config 的职责，让它反向依赖 model 是明确的层间错误，搬到 shared 也无法改善。所以拆成两半：model 只保留 shared 里的档案 schema 与纯解析辅助，config 负责读取、投影与落盘。

| 位置                  | 现状                                                            | 消除动作                                                             | 验收                         |
| --------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------- |
| `plugins/` 未纳入规则 | 不在 `ALL_LAYERS` 里，今天 import 不受限；实际依赖 config + mcp | 加 `'plugins'` 到 `ALL_LAYERS`，规则允许 `shared` / `config` / `mcp` | 新增反向 import 时 lint 报错 |

`cli` 没有反向依赖规则是刻意的，不进这张表：它是装配器，必须能触达各层。需要守住的是"不在这里写业务逻辑"：判断、执行、持久化都要在对应层里。

## 5. 未落地的契约（2026-12-15 快照）

这些能力在 8 层里都有位置，但今天没有实现。落的时候按"落到哪层、动什么、什么信号算完成"来验收，不要跨层临时拼。

| 能力          | 缺在哪层 | 落地时动什么                                                                     | 判定完成的信号                            |
| ------------- | -------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| Scheduler     | L2       | `TaskLease` 与 `runningTasks` 单飞锁已就位，补同进程排队器；跨会话定时属 Phase 7 | 两个任务并发提交，租约互斥、事件 seq 不撞 |
| 长期记忆      | L5       | `context/` 新增记忆装配，召回走独立 sideQuery；存储沿用 store 的产物表或新表     | 跨会话能命中，且召回不增加首 token 等待   |
| span 级 trace | L8       | `Metrics` 从计数扩成 span 树，`traceId` 贯通 loop → model → tool → sandbox       | 一次任务能还原父子耗时，导出 OTLP         |
| LSP 适配      | L4       | 新增 `tools/builtin/lsp` 与适配器；符号能力今天走 TypeScript Compiler API        | 非 TS 仓库也能 definition / references    |

两条判定原则：先有事件语义、再上存储（否则新表会变成第二个事实源）；先有失败语义、再上能力（否则一个可选后端会让整条链路在最坏情况下变慢而不是降级）。

## 6. 变更清单

四类最常见改动的固定动作，漏一步就会在 CI 或 review 里被打回。

| 改动            | 必须动的层                                                               | 验收                                                            |
| --------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| 加一个内置工具  | L4（`tools/builtin` + registry）+ 声明 `risk` / `idempotency`            | `tests/tools/tools.test.ts`；新风险标签要同步 L6 策略           |
| 加一个事件      | L3/L7 无感；`shared/contracts.ts` 的 `TASK_EVENT_TYPES` + 载荷 + emit 点 | `tests/shared/event-contract.test.ts` 双向校验（类型 ⇄ 发送点） |
| 加一个 provider | L3（`adapter-registry` + `capabilities`）                                | 流式与非流式结果逐字段相等；`ScriptedProvider` 回放             |
| 加一个前端      | L1（`sdk/` 或 `cli/`），只许 import `runtime`                            | `sdk` 由 lint 强制；`cli` 靠 review                             |

## 7. 与既有文档的关系

| 文档                                                 | 回答什么                                                   | 什么时候读                 |
| ---------------------------------------------------- | ---------------------------------------------------------- | -------------------------- |
| 本文                                                 | 每层能依赖谁、出错返回什么、发不发事件                     | 动手前确认边界             |
| [architecture.md](./architecture.md)                 | 为什么这样分层、ADR 与业界依据                             | 质疑某个决策时             |
| [codebase-map.md](./codebase-map.md)                 | 每个目录放什么、多少行、结构债                             | 找代码、判断该拆哪个文件时 |
| [agent-loop.md](../concepts/agent-loop.md)           | 14 状态怎么迁移、循环怎么停                                | 改 `runtime/` 时           |
| [data-and-events.md](../concepts/data-and-events.md) | 事件模型、检查点、一致性规则                               | 改 `store/` 或事件载荷时   |
| [security.md](../security.md)                        | 威胁模型、权限判定、沙箱基线                               | 改 `policy/` `sandbox/` 时 |
| [development-guide.md](./development-guide.md)       | 改一个工具 / Provider / 事件要动哪儿、怎么调试、改完跑什么 | 动手改代码时               |

一处不一致时的处理：以本文与 `scripts/eslint/boundaries.mjs` 为准；两者冲突说明本文过期，改文档并同步规则表，不要迁就 lint。
