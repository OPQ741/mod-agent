# Codebase Map · 代码库地图与结构体检

> 基线：`master` @ `7e7b49b` + 2026-12-11 的扩展面收敛。目录、行数、依赖边由 `scripts/repo/scan-repository.mjs` 扫描仓库生成（行数计非空行，`pnpm run repo:sync` 写入），请勿手改。
>
> <!-- repo-stats:begin name="counts" -->
>
> `src/` 共 132 个 TS 文件、30,067 行；`tests/` 71 个测试文件（另有 2 个 fixture）、25,304 行。
> <!-- repo-stats:end -->
>
> 测试运行快照（不进自动校验，2026-12-12）：`pnpm run test:coverage` 记录 1,167 通过 / 5 跳过 / 0 失败（共 1,172 条），行覆盖 91.04%。§1–§5 是"地图"，随代码更新；§6 的结构债带日期，属于快照，读结论前先看基线。历史评审见 [audit/CURRENT_REVIEW_2026-12-01.md](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/CURRENT_REVIEW_2026-12-01.md)。

## 1. 一句话形状

一个单进程 CLI：`cli/` 解析命令并渲染事件，`runtime/` 是唯一的动力源（一个异步生成器的 ReAct 循环），工具调用依次穿过 `tools/executor` → `policy` → `sandbox`，每一步都写进 `store/`（SQLite 或内存）的追加式事件表。`shared/` 是唯一叶子层，所有模块都只向下依赖它。

## 2. 本档的范围

仓库层的顶层目录（根配置、`scripts/`、`.github/`、`.husky/`、文档集等）的职责与数量归 [repo-map.md](./repo-map.md) §2 管，这里不重复；本档只看 `src/` 与 `tests/` 的规模，以及 `src/` 内部结构。

<!-- repo-stats:begin name="top-level" -->

| 路径     | 文件数 |
| -------- | ------ |
| `src/`   | 132    |
| `tests/` | 74     |

<!-- repo-stats:end -->

| 路径     | 作用     | 说明                                                   |
| -------- | -------- | ------------------------------------------------------ |
| `src/`   | 全部实现 | 见 §3 逐个目录                                         |
| `tests/` | 离线测试 | 模型侧用 `ScriptedProvider` 回放，命令侧只跑跨平台命令 |

## 3. `src/` 逐个目录

按"改动会牵动谁"分组。各目录规模由脚本生成（TS 文件数、非空行、最大的文件）；职责为人工维护。下面文字里提到的行数属于历史描述，当前数字以生成块为准。

<!-- repo-stats:begin name="src-modules" -->

| 目录                 | TS 文件 | 非空行 | 最大的文件（行）                      |
| -------------------- | ------- | ------ | ------------------------------------- |
| `src/cli/`           | 30      | 5,607  | `cli/models-command.ts`（761）        |
| `src/config/`        | 2       | 1,157  | `config/settings.ts`（849）           |
| `src/context/`       | 4       | 1,452  | `context/repo-map.ts`（556）          |
| `src/mcp/`           | 4       | 1,559  | `mcp/client.ts`（1,063）              |
| `src/model/`         | 14      | 2,618  | `model/providers/anthropic.ts`（549） |
| `src/observability/` | 1       | 157    | `observability/logger.ts`（157）      |
| `src/patch/`         | 2       | 593    | `patch/edit.ts`（356）                |
| `src/plugins/`       | 2       | 208    | `plugins/discovery.ts`（182）         |
| `src/policy/`        | 5       | 1,653  | `policy/engine.ts`（546）             |
| `src/runtime/`       | 23      | 5,428  | `runtime/runtime.ts`（954）           |
| `src/sandbox/`       | 9       | 1,557  | `sandbox/docker.ts`（451）            |
| `src/sdk/`           | 1       | 112    | `sdk/index.ts`（112）                 |
| `src/shared/`        | 16      | 1,887  | `shared/contracts.ts`（728）          |
| `src/skills/`        | 1       | 297    | `skills/loader.ts`（297）             |
| `src/store/`         | 4       | 1,547  | `store/sqlite.ts`（1,028）            |
| `src/tools/`         | 11      | 3,451  | `tools/builtin/repo.ts`（1,012）      |
| `src/validation/`    | 1       | 201    | `validation/runner.ts`（201）         |
| `src/worktree/`      | 1       | 466    | `worktree/index.ts`（466）            |
| `src/*.ts`           | 1       | 117    | `index.ts`（117）                     |

<!-- repo-stats:end -->

### 3.1 入口与前端

| 目录 / 文件 | 职责                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `cli/`      | 命令注册（`commands/`）、执行体（`execute/`）、REPL、TUI、审批交互、凭证与首启引导、输出渲染、终端调色与 diff 展示 |
| `sdk/`      | `query()`：与 CLI 同一内核，只换入参与出参形状（ADR-10）                                                           |
| `index.ts`  | 包的公共导出面，分层 re-export                                                                                     |

`cli/` 的分工：`index.ts` 只做装配与解析（122 行）；`commands/` 按根命令 / doctor / trust / config / worktree 分五个注册模块，`execute/` 放对应的执行体（`main.ts` 355 行、`diagnostics.ts` 294 行、`worktree.ts` 226 行），`args.ts` 收全局选项、参数解析与错误分流；`session.ts` 把 runtime 与 `driveTask` 组装成一次会话；`repl.ts` 是交互壳；`tui.ts` 是滚动历史 / 备用屏两套渲染（颜色走 `color.ts`、diff 块走 `diff.ts`、宽度与裁剪在 `text.ts`，三处都不依赖事件结构）；`approval.ts`、`io.ts`、`render.ts` 分别是审批、I/O 抽象、输出格式；`provider.ts`、`credentials.ts`、`setup.ts`、`set-key.ts` 是"第一次怎么跑起来"这条链；`doctor.ts`、`worktree-review.ts`、`models-command.ts` 是三个独立子命令。`main.ts` 只有 9 行，`process` 相关都收在这一层。

### 3.2 内核

| 目录          | 职责                                                                     |
| ------------- | ------------------------------------------------------------------------ |
| `runtime/`    | 主循环（`loop/` 一个目录）、任务生命周期、状态机、驱动器、预算、进度守卫 |
| `tools/`      | 工具注册与装配、执行器、Hook、7 组内置工具                               |
| `policy/`     | 权限判定引擎、规则匹配、命令拆段、路径守卫、自动分类器                   |
| `sandbox/`    | 受限子进程 / Docker 后端、分层路由、命令生命周期、可执行文件解析         |
| `patch/`      | 统一 diff 生成、编辑引擎（read-before-edit、精确替换、结构化文件校验）   |
| `validation/` | typecheck / lint / test / build 的统一执行与报告归一化                   |
| `worktree/`   | Git worktree 创建/清理/状态、结构化 diff、按 hunk 撤销                   |

`runtime/` 是整个仓库的重心。主循环收在 `loop/` 一个目录里，两阶段拆完：`index.ts`（719 行，`runTask` 剩 551 行）只做编排与状态迁移，其余按职责分文件——无状态辅助是 `events.ts`、`stream.ts`（77）、`messages.ts`（183）、`delivery.ts`（107）、`plumbing.ts`（119）、`artifacts.ts`（38）；带状态的阶段是 `state.ts`（107，`LoopState` / `LoopRuntime` / `StageResult`）、`context.ts`（117，上下文装配）、`model-call.ts`（198，模型调用与流式恢复）、`verify.ts`（167，验证与交付）、`tools.ts`（795，工具批处理与审批）。另一个重心是门面 `runtime.ts`，2026-12 按职责拆成四个文件：`runtime.ts`（1,126 行，构造装配、`appendEvent` 归口、跨类转发）、`lifecycle.ts`（374，任务状态迁移）、`turn.ts`（444，`run()` / `runInternal`）、`capabilities.ts`（471，内置工具 / 插件 / 技能 / MCP 装配）。三块都靠构造注入共享同一份 `store` / `runningTasks` / `taskStates`，没有状态副本。其余是"小而专"的：`state-machine.ts`（97 行）是 14 个状态的转换表，`budget.ts` 是四维预算，`progress.ts` 是"NoProgressRounds"守卫，`task-write.ts` 是带乐观锁重试的事务写入，`driver.ts` 是"跑到终态"的续跑器。

`tools/builtin/` 的 7 组工具：`repo.ts`（list/read/search/git status/diff/commit，6 个工具 730 行）、`edit.ts`、`command.ts`（run + test_run + 检查发现）、`plan.ts`（enter/exit plan mode + tool_search）、`symbols.ts`、`impact.ts`（反向导入图 + 调用检测，`invoked` 标记）、`subagent.ts`。

### 3.3 上下文与模型

| 目录       | 职责                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| `context/` | 系统提示词分层、规则文件（AGENTS.md 等）收集与 import 展开、repo map、压缩              |
| `model/`   | 网关（超时/重试/记账/流式）、两个 provider 适配器、共用 HTTP 与消息工具、模型档案、回放 |
| `mcp/`     | 自研 MCP 客户端（stdio + Streamable HTTP）、HTTP 安全、服务器信任指纹                   |
| `skills/`  | 项目级 `SKILL.md` 发现与转成工具                                                        |

`model/gateway.ts` 是可靠性的唯一收口（默认 300 s 超时、2 次重试、遵守 `Retry-After`），provider 只管协议差异。`mcp/client.ts`（1,062 行）是最大的非 runtime 文件，因为 stdio 与 HTTP 两套传输、payload 解析、schema 校验都在里面。

### 3.4 基础设施

| 目录             | 职责                                                                       |
| ---------------- | -------------------------------------------------------------------------- |
| `store/`         | `Store` 接口、SQLite 实现（含内建 schema migration）、驱动隔离层、内存实现 |
| `config/`        | 分层配置合并（数组并集 / 标量取最 specific）、Zod schema、读写             |
| `shared/`        | 契约与 Zod schema、错误码、哈希、ID、token 估算、脱敏与注入检测            |
| `observability/` | 结构化日志、指标快照                                                       |

`store/types.ts` 定义 30 余个方法（任务、事件、消息、检查点、审批、工具调用、产物、租约），SQLite 实现 928 行靠内建的 `MIGRATIONS` 数组演进，不需要外部迁移工具。`store/driver.ts`（56 行）是唯一 `import("node:sqlite")` 的地方，换驱动只改它。

## 4. 一次任务怎么流动

```mermaid
flowchart TD
    A["cli/main.ts"] --> B["cli/index.ts · runCli<br/>commands/* 注册 → parseAsync"]
    B --> C["AgentRuntime.create<br/>settings / store / sandbox / pathGuard / 过期审批"]
    C --> D["createTask<br/>写任务 + 种子消息"]
    D --> E["driveTask<br/>跑到终态或审批点"]
    E --> F["runTask（异步生成器）<br/>唯一动力源"]
    F --> G["事件流 → render / TUI / SDK 回调"]
    E -.审批后 resume.-> F
```

`runTask` 的循环体用注释划了 10 段，骨架如下：① 取消与预算 → ② 上下文装配（含压缩与锚点块）→ ③ 模型决策（流式或整段）→ ④ 解析决策 → ⑤ `final` 时验证并交付 / ⑥ `ask` 时暂停等人 / ⑦ 工具执行（只读可并行、写操作串行）→ ⑦-a 需要审批就落库并退出 → ⑧ 结果回灌 → ⑨ 进度守卫 → ⑩ 检查点。

工具调用内部按固定顺序执行，该顺序是安全不变式：

```text
查表 → Zod 校验 → 工具自校验 → PreToolUse Hook → 策略判定 → 审批（必要时）
     → 执行（sandbox）→ PostToolUse Hook → 结果裁剪/脱敏 → 大结果落盘 → 记账与事件
```

Hook 必须在策略判定之前：钩子能改写入参，先判定后执行会变成"批准 A、执行 B"。这条在 `tools/executor.ts` 里有注释和回归用例守着。

## 5. 依赖关系实测

由 `scripts/repo/scan-repository.mjs` 解析 `src/` 下的 import 语句按层聚合生成（左列 import 右列；「目标模块数」为去重后的被引入文件数，「被依赖层数」为有多少层依赖它）：

<!-- repo-stats:begin name="layer-deps" -->

| 层              | 依赖的层                                                                                                                                                      | 目标模块数 | 被依赖层数 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------- |
| `(root)`        | `cli`, `config`, `context`, `model`, `observability`, `patch`, `policy`, `runtime`, `sandbox`, `sdk`, `shared`, `store`, `tools`, `validation`                | 45         | 0          |
| `cli`           | `config`, `mcp`, `model`, `observability`, `runtime`, `sandbox`, `shared`, `store`, `worktree`                                                                | 22         | 1          |
| `config`        | `shared`                                                                                                                                                      | 5          | 7          |
| `context`       | `model`, `observability`, `shared`                                                                                                                            | 7          | 3          |
| `mcp`           | `sandbox`, `shared`                                                                                                                                           | 6          | 3          |
| `model`         | `shared`                                                                                                                                                      | 10         | 5          |
| `observability` | `shared`                                                                                                                                                      | 3          | 6          |
| `patch`         | `shared`                                                                                                                                                      | 3          | 3          |
| `plugins`       | `config`, `mcp`                                                                                                                                               | 2          | 1          |
| `policy`        | `config`, `shared`                                                                                                                                            | 5          | 4          |
| `runtime`       | `config`, `context`, `mcp`, `model`, `observability`, `patch`, `plugins`, `policy`, `sandbox`, `shared`, `skills`, `store`, `tools`, `validation`, `worktree` | 42         | 3          |
| `sandbox`       | `config`, `policy`, `shared`                                                                                                                                  | 5          | 4          |
| `sdk`           | `config`, `model`, `observability`, `runtime`, `shared`, `validation`                                                                                         | 8          | 1          |
| `shared`        | 仅自身                                                                                                                                                        | 0          | 17         |
| `skills`        | `shared`                                                                                                                                                      | 2          | 1          |
| `store`         | `shared`                                                                                                                                                      | 4          | 3          |
| `tools`         | `context`, `observability`, `patch`, `policy`, `shared`                                                                                                       | 17         | 2          |
| `validation`    | `shared`                                                                                                                                                      | 3          | 3          |
| `worktree`      | `shared`                                                                                                                                                      | 4          | 2          |

环检测：未发现层间循环依赖。
<!-- repo-stats:end -->

结论：无环，方向基本正确。`shared` 是叶子层，`runtime` 不碰 `node:child_process`（0 处）、也不直连厂商适配器，provider 差异只在 `model/` 内。唯一越界的是 `node:fs`：`loop/artifacts.ts`（落产物）与 `runtime.ts`（写计划文件、`realpath` 工作区、读 `package.json`）；这两处应走注入的 workspace I/O，目前由边界规则列为显式例外。原有 4 条"借道"已于 2026-12-15 全部消除：

| 原边                                 | 实际引用                                             | 归宿                                                                    |
| ------------------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------- |
| `store → model`                      | `ModelMessage` / `ModelMessageSchema`（3 个文件）    | `shared/message.ts`，store 改指 shared                                  |
| `tools → model`                      | `ToolSpec`（`registry.ts`）                          | `shared/tool-spec.ts`                                                   |
| `validation → tools/builtin/command` | `extractFailureSummary`                              | `shared/failure-summary.ts`（含 `shared/output-notice.ts`）             |
| `model → config`                     | `profiles.ts` 引 `HttpUrlSchema`、`saveUserSettings` | schema 与解析辅助进 `shared/model-profiles.ts`；读取/投影/落盘归 config |

边界规则已同步收紧：`store` 只许 `shared`，`model` 只许 `shared` / `model`，`tools` 不再许 `model`，`validation` 不再许 `tools`。

<!-- repo-stats:historical-start -->

## 6. 优化空间

按"改动收益 / 风险"排序。每条给了证据位置，便于复核。

### P1 · 结构债，越晚越贵

**1. ✅ `runTask` 从 1,731 行降到 551 行（两阶段拆分完成，2026-12-10）。**

第一阶段（纯搬移）把文件底部的无状态辅助搬进同目录模块：`events.ts`（`EventSink`、`nextEventSeq`、失败事件脱敏）、`stream.ts`（增量/进度合并阈值与 `takeProgress`）、`messages.ts`（种子消息、悬空 `tool_use` 补齐、断流工具调用提取、工具结果渲染与硬化）、`delivery.ts`（失败锚点、交付报告、变更范围守卫、`computeDiff`）、`plumbing.ts`（工具上下文、检查点）、`artifacts.ts`（产物落盘，runtime 里唯一碰 `node:fs` 的文件）。`index.ts` 2,400 → 1,965 行。

第二阶段把闭包里那十几个可变状态收进显式对象，再把 ①–⑩ 里的四段抽成阶段函数：

- `state.ts` —— `LoopState`（`usage` / `messages` / `changedFiles` / `permissionDenials` / `turns` / `truncationRecoveries` / `streamRecoveries` / `activePlan` / `lastFailure` / `currentStatus` / `progressGuard` …）与 `LoopRuntime`（`deps` / `options` / `store` / `sink` / `task` / `s` / `now` / `flushMessages` / `moveTo` / `finish`）。原先散落的 12 个 `let` 全部变成 `s.` 上的字段，`flushMessages`、`finish`、`moveTo` 都读写同一个 `s`。
- `context.ts` —— `assembleTurn(rt, summarizeMiddle)`，返回 `TurnContext { assembled, availableToolNames, sentMessages }`；工具白名单跟着本轮上下文一起产出，不再靠外层变量传。
- `model-call.ts` —— `callModel(rt, turn)`，内部含流式增量、`retry.api` 事件、取消、断流恢复，返回 `{ kind: "response" } | StageResult`。
- `tools.ts` —— `runToolBatch(rt, batch, availableToolNames)`：批处理、审批挂起与恢复、进度合并、变更范围守卫都在这里；`PreparedCall` 也搬来了。
- `verify.ts` —— `validateAndDeliver(rt, decided)`：跑验证、回喂修复提示、交付报告、以 `completed` 收尾。

阶段函数统一是 `AsyncGenerator<TaskEvent, StageResult, void>`，`runTask` 用 `yield*` 串起来，只留 ①预算/取消、④解析决策、⑥`ask`、⑩检查点。好处是可测性：每个阶段都能拿一个构造好的 `s` 单独跑，不必驱动整条循环。

校验：`npm run typecheck` ✓、`npm test`（783 通过 / 4 跳过 / 0 失败）✓、`npm run eval`（39/39）✓、`npm run lint`（含 36 篇文档链接、17 个命令引用）✓。

遗留：`tools.ts` 795 行仍是最大的阶段模块（批处理 + 审批 + 进度 + 范围守卫四件事），是下一轮的候选切口。

**2. ✅ 门面拆成四块（2026-12）。** `runtime.ts` 2,013 → 1,126 行：状态迁移进 `lifecycle.ts`、`run()` / `runInternal` 进 `turn.ts`、工具与 MCP 装配进 `capabilities.ts`，门面只留构造、`appendEvent` 与方法转发。原建议的"`registerBuiltinTools` 移到 `tools/assembly.ts`"没有采纳：它依赖插件 / 技能 / MCP 三套加载器，放进 `tools/` 会形成 `tools → runtime` 的反向依赖，所以留在 `capabilities.ts`。`createTask` 内部尚未拆分：预算归一、模式校验、MCP 启动审批、worktree 决策、种子消息写入仍在一个函数里，可按"校验 / 审批 / 落库"切三段。

**3. ✅ `cli/index.ts` 的命令注册与执行已分离（2026-12-12 落地）。** 原文件 1,402 行同时做注册与业务执行；现在 `index.ts` 只剩 122 行的装配、`parseAsync` 与退出码分流，注册按根命令 / doctor / trust / config / worktree 拆到 `cli/commands/*`，执行体按 `main` / `diagnostics` / `worktree` 拆到 `cli/execute/*`，`resolveCwd`、`applyModelOverrides`、`reportFailure` 等参数与错误分流集中到 `cli/args.ts`。`CliContext` 挪到 `cli/context.ts`，避免注册模块反向 import 入口。对外仍只导出 `runCli` / `CliContext`，`tests/cli/cli.test.ts` 76 条与 `tests/sdk/sdk.test.ts` 11 条未改一行。校验：`npm run typecheck`、`npm run lint:eslint`、`npm test`（815 通过 / 4 跳过）、`npm run build` + `node dist/cli/main.js --version` 全绿。

**4. ✅ 分层约束已进 CI（2026-12-10 落地）。** 规则表在 `scripts/eslint/boundaries.mjs`，`eslint.config.mjs` 只做 `...boundaryConfigs()` 展开（否则根配置要从 67 行涨到 430 行）。表里按目录声明"不能依赖谁"：`shared` 禁一切跨层 + 禁 fs/child_process/http/net（它是纯函数层）；`store`、`model`、`policy`、`context`、`tools`、`sandbox`、`validation`、`mcp`、`sdk` 各自禁掉不该依赖的上层；`runtime` 禁 `node:child_process`、禁直连厂商适配器、禁反向依赖 `cli`/`sdk`。规则只覆盖当时成立的边，留白的是 §5 表里那 4 条借道，消除后再收紧。`runtime` 的 `node:fs` 单列成一条针对 `loop/artifacts.ts`、`runtime.ts` 的例外记录，其他 runtime 文件新增读盘会直接红（产物落盘原来散在 `loop.ts`，现在只在这一个文件里）。
最新一次全量 `npm run lint:eslint` 零告警；用临时违规文件验证过三类规则（跨层、`node:child_process`、`node:fs/promises`）都会拦，且同一行只报一次（探针已删）。

**5. ✅ 覆盖率基线已建立（2026-12-10 落地），并已升级为门禁（2026-12-12 落地，P0；同日 P1、P2 连续 ratchet）。** 接 `@vitest/coverage-v8`，新增 `npm run test:coverage`；`coverage.thresholds` 已按实测基线 ratchet 为语句 87.7 / 分支 77.15 / 函数 89.3 / 行 90.55（比最新实测值低约 0.5pp 以吸收平台差异，四项都高于上一轮门槛，回退到补测试之前会直接红）。阈值只允许往上抬，不开 `autoUpdate`（它会改写配置文件、把门槛变化混进业务 diff）。CI 自 2026-12-12 起只在 ubuntu 腿采集并上传 `coverage-lcov`（门槛失败也上传，便于定位），windows 腿保持普通测试（§7 第 10 条）。

**2026-12-17 P0 补了第二道门禁：按模块 + 安全关键文件。** `coverage.thresholds` 增加 8 个一级模块的 glob 条目（`runtime` / `model` / `tools` / `policy` / `sandbox` / `store` / `cli` / `context`，Vitest 5 的 glob 阈值是聚合语义，只卡 lines 与 branches）和 20 个安全关键文件的逐文件条目（权限判断、路径保护、沙箱隔离、命令执行、任务恢复、工具取消六类）。数值 = 2026-12-16 本机实测基线减 `clamp(3 条可执行行折算的百分点, 1pp, 3pp)`，与全局门槛同规则只升不降；两张表都在 `vitest.config.ts` 顶部。`tests/config/coverage-baselines.test.ts` 守住每条 glob 至少命中一个真实文件——空匹配在 Vitest 里按 100% 通过，会让门槛静默失效。首轮合入后按 ubuntu CI 上传的 lcov 复核一遍余量。

**2026-12-17 P1/P2 补强并 ratchet。** 新增/扩展 6 个测试文件共 58 条：`tests/policy/pathguard-hardening.test.ts`（9，符号链接 / junction 逃逸、悬空链接、realpath 失败 fail-closed）、`tests/tools/hooks.test.ts`（+8，PostToolUse 合并 / fail-open、`onError: open/closed`、非 Error 抛出兜底）、`tests/store/sqlite-hardening.test.ts`（8，迁移失败回滚、JSON 列损坏、租约与触发器回滚）、`tests/sandbox/sandbox-hardening.test.ts`（7，受限后端 spawn 失败与敏感 env 拒绝、stderr 总预算、Docker 资源上限 / env 白名单 / Windows 挂载源探测 fail-closed）、`tests/policy/rules-hardening.test.ts`（19，规则解析 / 域名 / 参数 / 通配工具名 / JSON 兜底与 auto 分类器 deny/ask）、`tests/runtime/runtime-facade.test.ts`（7，pause 幂等、resume 收口 `cancelling`、自动发现验证命令、doctor、计划文件完整渲染）。实测模块行覆盖：policy 98.79%、sandbox 95.21%、store 95.20%、tools 92.02%、runtime 90.58%（已达成 P2 的 policy 95 / sandbox 94 / store 93 / runtime 90 目标）；全量四项 89.71% / 79.70% / 91.88% / 92.52%（1,332 通过 / 6 跳过）。`vitest.config.ts` 两张表已按同一公式上调（如 policy 97.7/88.8、sandbox 94.2/89.1、store 94.2/75.4、runtime 89.5/75.4；hooks 97.0/91.7、sqlite 96.3/78.7、lifecycle 97.0/85.2），全局门槛同步抬到 89.0 / 79.0 / 91.2 / 91.9。剩余未覆盖主要是平台专属行：`pathguard.ts` 的 POSIX-only 分支、`process-runner.ts` 的 POSIX 进程组 `killTree`、`docker.ts` 的 POSIX workspace owner 在本机 Windows 不可达（Ubuntu CI 覆盖），反之 `docker.ts` 的 Windows 挂载源探测在本机覆盖、Ubuntu CI 覆盖不到；`pathguard.ts` 原先的 `symlinkEscape` 分支因 `!insideWorkspace` 先抛而不可达，已清理（逃逸判定统一由 `insideWorkspace` 承担，实测 99.06/86.02）；`SqliteStore.open` 在构造期迁移失败时现在会先关闭数据库句柄（此前句柄泄漏导致 Windows 上清理重试、单条迁移用例耗时约 9s，修复后约 0.3s）。

当前基线（2026-12-12 P2 复测，本机 `--testTimeout=120000`）：语句 88.19%、分支 77.65%、函数 89.78%、行 91.04%（1,167 通过 / 5 跳过 / 0 失败，共 1,172 条）。P0 时为 85.89% / 75.06% / 88.97% / 88.87%（999 通过 / 4 跳过）；P1 时为 87.66% / 77.1% / 89.44% / 90.52%（1,138 通过 / 5 跳过）。P1 增量来自 6 个新测试文件共 130 条（`tools-builtin-edges` 46 含 1 条 POSIX 跳过、`mcp-trust` 25、`worktree-execute` 16、`settings` 20、`sandbox-selection` 13、`set-key` 10），另在 `tests/runtime/loop.test.ts` 补 10 条批处理边界：repo / command 的失败与预算分支、MCP 信任存储的损坏/超限/脱敏、worktree 执行体的 0/多匹配与 clean 跳过、分层配置合并与写入失败、沙箱选择的 fail-closed、`set-key` 的拒绝与写盘失败、并行只读组封顶与累计拒绝收口。同一轮还修了 `runtime/loop/index.ts` 的一个真实缺陷：执行器抛异常时会穿出生成器、把任务留在 `executing`；现在统一收口成 `failed` / `cancelled` 终态。P2 继续补低收益区共 27 条：`message-blocks` 3 条（块拼接与空行占位）、`cli/setup.ts` 16 条（首次引导的取消、非法输入、写盘失败与后端不一致）、`tests/model/model.test.ts` 8 条（两个适配器的消息块映射、无 Key、流式无 body）；没有为数字造浅用例，`main()` 这类进程入口仍未硬测。

| 层              | 行覆盖 | 层        | 行覆盖 |
| --------------- | ------ | --------- | ------ |
| `observability` | 100%   | `runtime` | 88.8%  |
| `config`        | 95.2%  | `tools`   | 90.8%  |
| `cli`           | 91.1%  | `mcp`     | 88.4%  |
| `skills`        | 87.6%  | `model`   | 92.9%  |
| `sandbox`       | 87.9%  | `store`   | 90.1%  |

`policy` 91.8%、`context` 93.7%、`patch` 96.1%、`validation` 98.2%、`worktree` 90.7%，安全与上下文这两块覆盖最高。最薄的是入口装配与少数重型模块：`cli/main.ts` 0%（1 行入口，不可测）、`cli/index.ts` 47.5%（剩下的主要是 `main()` 的进程级逻辑）、`cli/ui/tui.ts` 84.1%、`policy/pathguard.ts` 84.5%；`model/anthropic.ts` 已从 83.7% 抬到 87.8%，`model/openai-compat.ts` 从 85.0% 抬到 92.8%，`message-blocks.ts` 与 `cli/setup.ts` 已到 100%。

分支覆盖 77.65% 比行覆盖更能反映缺口，剩下的大头在防御性分支（超时、断流、并发冲突的 `catch` 路径）与重型模块：`runtime/loop/tools.ts`（54 个未命中分支，72.7%）、`tools/builtin/repo.ts`（36 / 78.8%）、`mcp/trust.ts`（28 / 77.8%）、`mcp/http-security.ts`（25.2% 未命中）与 `policy/pathguard.ts`。P1 已把 `tools/builtin/command.ts` 抬到 93.8%、`cli/execute/worktree.ts` 86.3%、`cli/set-key.ts` 94.4%；P2 补了模型适配器的消息映射与构造期错误分支。下一轮优先补 `loop/tools.ts` 的并行审批与 `policyDomains` 分支。

**6. ✅ 类型检查强度已收口（2026-12-11 落地）。** 三件事一起做，缺一件类型检查都不完整：

- 类型感知 lint：`eslint.config.mjs` 从 `recommended` 换成 `recommendedTypeChecked`，TS 文件经 `projectService` 接入 tsconfig，`.mjs` 脚本明确走 `disableTypeChecked`（否则会以"文件不在 project 里"报错，把真问题埋掉）。
- 严格档位写入契约：`tsconfig.json` 增补 `noUnusedLocals` / `noUnusedParameters` / `noImplicitReturns` / `allowUnreachableCode: false` / `allowUnusedLabels: false` / `noUncheckedSideEffectImports` / `moduleDetection: force`，并把 `evals/` 纳入 include。`scripts/verify/verify-tsconfig-guard.mjs` 校验这 14 项档位仍开着、且四个源目录的每个 `.ts` 都在编译列表里。
- 载荷类型有唯一来源：`shared/contracts.ts` 新增 `TaskEventPayloads`，`EventSink.emit` / `Runtime.appendEvent` 按事件类型约束载荷；`cli/ui/render.ts` 与 `runtime/driver.ts` 只在读库边界收窄一次。顺带修掉三处真 bug：`retry.api` 读的是不存在的 `delayMs`/`reason`、计划文件里 `[object Object]` 的验证项、以及发了却没声明的 `approval.expired`（`tests/shared/event-contract.test.ts` 现在双向校验）。

`npm run lint` 里新增 `lint:tsconfig` / `lint:types` / `lint:package` 三道守卫，CI 的 lint job 同步执行。

**6b. ✅ 第二轮：`exactOptionalPropertyTypes` + 断言收敛（2026-12-11 落地）。** 上一轮的 `strict` 仍允许"把 `undefined` 显式赋给可选属性"，而那正是配置合并、DB 读回、MCP wire 数据里最常见的失真来源。

- 开关与写法：`tsconfig.json` 打开 `exactOptionalPropertyTypes`（`verify-tsconfig-guard.mjs` 的档位清单增至 15 项）。接口一律写 `?: T`，禁止为了通过检查而写成 `?: T | undefined`；"可能没有值"在赋值处用 `...(x !== undefined ? { x } : {})` 折叠成"没有这个键"。唯一例外是 `McpStdioConfig.transport`——它直接来自 Zod `.optional()` 的推断，用 `type StdioTransport = 'stdio' | undefined` 别名收口。
- 判别式联合代替裸 `undefined`：`OpenDatabaseResult` / `OpenResult` 改成 `{ db: X; reason?: undefined } | { db?: undefined; reason: string }`，`if (!opened.db)` 之后 `reason` 必为字符串；`TaskEvent.parentCallId` 改为必填 `string | null`。
- 修出一个真 bug：`{ ...DEFAULT_BUDGET, ...settings.budget }` 会被配置里显式的 `undefined` 抹掉默认预算。改为 `runtime/budget.ts` 的 `mergeBudget(base, ...layers)`（`BudgetLayer` 映射类型允许 `undefined`，逐字段 `??`），`tests/runtime/runtime.test.ts` 有对应回归用例。
- 断言收敛：新增 `shared/guards.ts`（`isRecord` / `errnoCode` / `stringField` / `numberField` / `parseEnum`），删掉 `cli/ui/tui.ts`、`mcp/trust.ts`、`config/settings.ts`、`shared/casts.ts` 四份重复的 `isPlainObject`；`(err as NodeJS.ErrnoException).code` 全部换成 `errnoCode()`；DB 枚举列改 `parseEnum`（失败即 `INTERNAL_ERROR`，不再把脏值当枚举用）；`sqlite.ts` 的 `getTask(...) as TaskState` 改 `requireTask()`（读不回来就是内部错误，不让 `undefined` 流下去）；MCP wire 数据、SSE 载荷、Worker 消息、TS AST 字段全部改运行时判形状。新增 `ModelMessageSchema`，`session_messages.content_json` 读回时校验。
- 保留的 `as`（有意为之）：`cli/ui/render.ts` 的 `payloadOf`（19 种载荷的编译期唯一来源，集中在一处）、`mcp/client.ts` 的子 schema 递归入口、`shared/json-schema.ts` 的 Zod 返回值、`tools/registry.ts` 的逆变规则、`store/driver.ts` 的动态 import、以及 `sqlite.ts` 里"自己 schema、自己 SELECT"的行类型。前四处都在注释里写了为什么不能用守卫替代。

验证：`npx tsc --noEmit` 0 错误、`npm run lint`（含 15 项档位守卫）、`npm test` 815 通过 / 4 跳过、`npm run build:all`、`npm run eval` 全绿。

### P2 · 局部重复与体验问题

**6. ✅ 两个 provider 适配器的重复已消除（2026-12-10 落地）。** 抽了三个纯搬移模块，行为零变化：

- `model/providers/provider-http.ts`（103 行）——`classifyHttpError`、`parseRetryAfter`、`postJson()`，私有 `safeReadBody` / `isAbortError`。两个适配器的 `post()` 现在都是一次 `postJson({ url, headers, body, fetchImpl, signal })`：取消 → `MODEL_TIMEOUT`、网络 → `MODEL_NETWORK`、非 2xx → `classifyHttpError`，只有一份实现。文件头写明"不设超时，超时归网关"，避免和 `gateway.ts` 的 300 s 重复。
- `model/providers/message-blocks.ts`（27 行）——`stringifyBlocks(blocks: readonly TextualBlock[])`，用结构最小契约代替两套 `ContentBlock` 类型；`thinking` / `tool_use` 一律返回空串，和原实现一致。
- `shared/casts.ts`（18 行）——`asRecord`、`numberOr`，同时收掉 `tools/executor.ts` 里的第三份 `asRecord`。

顺带解开一处协议耦合：`anthropic.ts` 原本反过来从 `openai-compat.ts` 借 5 个 helper。结果两个适配器从 525 / 575 行降到 495 / 505 行，`model/` 净增 30 行但重复逻辑归零；`tests/model/model.test.ts` 的 `classifyHttpError` / `parseRetryAfter` 改从 `provider-http.js` 导入。校验：`npm run typecheck`、`npm test`（783 通过 / 4 跳过）、`npm run eval`（39/39，53.6 s）、`npm run lint` 全绿。纯搬移不改变任何可观测行为，上述校验即回归证据。

**尚未做**：SSE 迭代没并进 `provider-http.ts`。两个适配器的事件形状、`content_block_*` 与 `choices[].delta` 的语义差异太大，强行合并会得到带分支的"万能解析器"，所以各自保留 `parseAnthropicStream` / `parseOpenAIStream`，共用底下的 `streaming.ts`。

**7. 测试时长集中在少数几个重型文件。** 全量 114 s，但 `cli.test.ts` 76 条占 97 s、`worktree.test.ts` 8 条占 58 s：它们每个用例都真起 `git` 与 CLI 子进程。建议把 git fixture 改成"一份模板目录 + 复制"，每条用例不再重新 `git init` 加重建历史；CI 双 OS 跑全量，这一项会放大成两倍成本。

> 环境教训：早期在旧 `node_modules`（vitest 3.2.7，而 lockfile 是 5.1.2）上跑全量时，`worktree-review.test.ts` 有一条会撞 30 s 超时；`npm install` 把依赖对齐 lockfile 后，同一套用例在 vitest 5.1.2 下 0 失败。遇到数字异常，先确认 `npm ls vitest` 与 lockfile 一致，再排查用例。

**8. ✅ 文档与代码的漂移（2026-12-10 已修）。** `docs/architecture.md` §5 原列 `planner/`、`tui/`、`plugins/`、`infra/`、`.agent/`，`src/` 下都不存在。现在 §5 是实际结构 + 单列"设计稿里有、代码里没有"（TUI 在 `cli/ui/tui.ts`，计划逻辑在 `tools/builtin/plan.ts` + plan 模式，Skills 在 `.mod/skills`），§4 技术选型逐行改成代码里真在用的值；`docs/index.md` 的审计链接从 11-29 更新到 [12-01](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/CURRENT_REVIEW_2026-12-01.md)。取舍过程记在 [ADR_2026-12-10_TECH_SELECTION.md](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-10_TECH_SELECTION.md)。

**10. ✅ 词法检索加探测式 ripgrep（2026-12-10 落地，ADR 决策 2）。** 内置 `walk()` 只按目录名过滤、不读 `.gitignore`、有 10,000 文件上限，大仓库会把预算花在产物目录上。现在 `repo.search_text` 先探 `rg --version`：可用就走 rg（`-c` 取精确计数 + `-n` 取正文，两轮），不可用或输出不可解析就回退内置实现，两条路结果形状一致，响应里用 `engine` 标注走的哪条。逃生阀是 `MOD_AGENT_DISABLE_RIPGREP=1`。回归证据：`tests/tools/repo-search-ripgrep.test.ts` 11 条（fake runner 回放 rg 输出，不依赖机器装没装 rg）。

**11. ✅ 扩展面收敛（2026-12-11 落地，[ADR](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md) 决策 1–4）。** 四件事一起做，因为它们是同一类问题：设计稿里的东西要么换个位置存在、要么不该做，但一直只写在文档里。现在：`ExecutionPlan` 的步骤带 `status`，`exit_plan_mode` 在已有计划时即修订并发 `task.plan_updated`（修订号随检查点持久化）；`src/plugins/` 用声明式 bundle 扩展 skills 与 mcpServers（settings 同名 server 优先，bundle 不能覆盖）；`infra/docker/Dockerfile` 与 `docker-image.yml` 补上沙箱镜像的构建与发布（**本机无 Docker，未做真实构建**）；`skills/loader.ts` 支持四根优先级与 sha256 指纹，`.mod/` 继续 gitignore。回归证据：`tests/skills/skills.test.ts`、`tests/plugins/plugins.test.ts`，以及 `tests/runtime/loop.test.ts` / `tests/tools/tools.test.ts` 里的计划修订与 bundle 集成用例。

**9. 可选：三个偏胖的模块。** `tools/builtin/repo.ts` 730 行 6 个工具、`policy/engine.ts` 的 `evaluateValidation` 369 行、`tools/executor.ts` 的 `execute` 273 行。都属于"读得下去但再长就难受"，建议按改动频率决定，不必强拆。

### 不建议做的事

不引入 monorepo、向量库、图编排框架，也不把 SQLite 换成 Postgres。这与 ADR-1（单主循环）、ADR-4（混合检索而非纯向量）、ADR-7（CLI-first）一致；在 26k 行、单进程 CLI 的规模下，这些改造只增加心智负担，没有可观测收益。

## 7. 如果要动手，按这个顺序

1. ✅ 边界 lint（已完成，见 §6.4）→ `npm run lint`。
2. ✅ 覆盖率基线（已完成，见 §6.5）→ `npm run test:coverage`。
3. ✅ 抽 `provider-http.ts` + `shared/casts.ts`（已完成，见 §6.6；纯搬移、行为不变）→ `npm run typecheck && npm run test`。
4. ✅ 拆 `loop.ts`：第一阶段（无状态辅助进 `runtime/loop/`）与第二阶段（从 `runTask` 抽带状态阶段，`runTask` 1,731 → 551 行）都已完成，见 §6.1；每步都跑了 `npm test` 与 `npm run eval`。
5. ✅ 同步 `architecture.md` §5 与 `docs/index.md`（已完成）：§5 改成实际结构并列出「设计稿里有、代码里没有」的 `planner/` / `tui/` / `plugins/` / `infra/` / `.agent/`，§4 技术选型改回代码里真实在用的（`node:sqlite`、自研 MCP、自研日志、无向量库）；`docs/index.md` 的审计链接从 11-29 更新到 [12-01](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/CURRENT_REVIEW_2026-12-01.md)，并修掉「monorepo 结构」这句过时描述。→ `npm run lint:links && npm run lint`。
6. ✅ 词法检索加探测式 ripgrep（已完成，见 §6.10 / [ADR](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-10_TECH_SELECTION.md) 决策 2）→ `npm test`（`tests/tools/repo-search-ripgrep.test.ts`）。
7. ✅ `store/driver.ts` 把 `node:sqlite` 收在一层后面（已完成，见 [ADR](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-10_TECH_SELECTION.md) 决策 1）：`sqlite.ts` 不再 `import("node:sqlite")`，只调 `openDatabase()`；驱动不可用仍返回可读原因并降级到内存 Store。→ `npm test`（`tests/store/store-driver.test.ts`）。
8. ✅ MCP 对端契约测试（已完成，见 [ADR](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-10_TECH_SELECTION.md) 决策 4）：`tests/fixtures/mcp-sdk-server.mjs` / `mcp-sdk-http-server.mjs` 用官方 SDK 起 stdio 与 Streamable HTTP 两个对端，tap 传输把两个方向的 JSON-RPC 记进探针文件；`tests/mcp/mcp-conformance.test.ts` 4 条锁握手参数、请求形状、工具级错误语义 → `npm test`。
9. ✅ 扩展面收敛四项（已完成，见 [ADR 2026-12-11](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md)）：
   - 计划变成可执行状态：步骤带 `status`、`exit_plan_mode` 支持修订（`task.plan_updated`）、修订号随检查点走 → `npm test`（`tests/runtime/loop.test.ts`、`tests/tools/tools.test.ts`）；
   - 插件 bundle：`src/plugins/manifest.ts` + `discovery.ts`，只扩展 skills 与 mcpServers，MCP 冲突只补空 → `tests/plugins/plugins.test.ts`；
   - 沙箱镜像与发布：`infra/docker/Dockerfile` + `.github/workflows/docker-image.yml`，**本机无 Docker，未做真实构建**；
   - 技能多根 + 指纹：`skills/loader.ts` 四根优先级与 sha256 指纹，`.mod/` 继续 gitignore → `tests/skills/skills.test.ts`。
10. ✅ `test:coverage` 接进 CI 的 ubuntu 腿（2026-12-12 落地）：windows 腿仍跑 `npm test`，ubuntu 腿跑 `npm run test:coverage`、按 `coverage.thresholds` 卡门禁并上传 `coverage-lcov`（门槛失败也上传，便于定位）。→ 推送后看 Actions。

第 3 步之后才动 `loop.ts`：先收掉重复的 HTTP 层，拆主循环时两边不会同时改。第 4 步工作量大但机械，建议单独开 PR，写清改动动机与影响面，不和功能改动混在一起。第一阶段的模块边界已经换了位置（`runtime/loop/*`），外部只经 `loop/index.ts` 的导出面访问，深路径导入一律改成了 `loop/index.js`。
