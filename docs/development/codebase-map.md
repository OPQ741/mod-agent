# Codebase Map · 代码库地图与结构体检

> 基线口径：目录、行数、依赖边由 `scripts/repo/scan-repository.ts` 扫描仓库生成（行数计非空行，`pnpm run repo:sync` 按需手动写入），正文不写死提交号与扫描日期，生成块请勿手改。
>
> <!-- repo-stats:begin name="counts" -->
>
> `src/` 共 179 个 TS 文件、39,260 行；`tests/` 99 个测试文件（另有 2 个 fixture）、34,728 行。
> <!-- repo-stats:end -->
>
> 测试运行快照（人工维护、不进自动校验，2026-12-12 实测）：`pnpm run test:coverage` 记录 1,167 通过 / 5 跳过 / 0 失败（共 1,172 条），行覆盖 91.04%。§1–§5 是"地图"，随代码更新；§6–§7 是带日期的快照，读结论前先看基线。历史评审见 [audit/CURRENT_REVIEW_2026-12-01.md](https://github.com/OPQ741/mod-agent/blob/51071b0/docs/audit/CURRENT_REVIEW_2026-12-01.md)。

## 1. 一句话形状

一个单进程 CLI：`cli/` 解析命令并渲染事件，`runtime/` 是唯一的动力源（一个异步生成器的 ReAct 循环），工具调用依次穿过 `tools/executor` → `policy` → `sandbox`，每一步都写进 `store/`（SQLite 或内存）的追加式事件表。`shared/` 是唯一叶子层，所有模块都只向下依赖它。

## 2. 本档的范围

仓库层的顶层目录（根配置、`scripts/`、`.github/`、`.husky/`、文档集等）的职责与数量归 [repo-map.md](./repo-map.md) §2 管，这里不重复；本档只看 `src/` 与 `tests/` 的规模，以及 `src/` 内部结构。

<!-- repo-stats:begin name="top-level" -->

| 路径     | 文件数 |
| -------- | ------ |
| `src/`   | 187    |
| `tests/` | 104    |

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
| `src/cli/`           | 69      | 11,057 | `cli/ui/tui/fullscreen/io.ts`（923）  |
| `src/config/`        | 2       | 1,164  | `config/settings.ts`（856）           |
| `src/context/`       | 4       | 1,477  | `context/repo-map.ts`（556）          |
| `src/mcp/`           | 4       | 1,559  | `mcp/client.ts`（1,063）              |
| `src/model/`         | 14      | 2,603  | `model/providers/anthropic.ts`（549） |
| `src/observability/` | 5       | 1,736  | `observability/trace.ts`（938）       |
| `src/patch/`         | 3       | 1,017  | `patch/apply.ts`（424）               |
| `src/plugins/`       | 2       | 208    | `plugins/discovery.ts`（182）         |
| `src/policy/`        | 5       | 1,656  | `policy/engine.ts`（546）             |
| `src/runtime/`       | 23      | 5,951  | `runtime/loop/tools.ts`（1,049）      |
| `src/sandbox/`       | 9       | 1,557  | `sandbox/docker.ts`（451）            |
| `src/sdk/`           | 1       | 112    | `sdk/index.ts`（112）                 |
| `src/shared/`        | 17      | 2,276  | `shared/contracts.ts`（872）          |
| `src/skills/`        | 1       | 297    | `skills/loader.ts`（297）             |
| `src/store/`         | 4       | 1,571  | `store/sqlite.ts`（1,029）            |
| `src/tools/`         | 13      | 4,227  | `tools/builtin/repo.ts`（1,012）      |
| `src/validation/`    | 1       | 201    | `validation/runner.ts`（201）         |
| `src/worktree/`      | 1       | 466    | `worktree/index.ts`（466）            |
| `src/*.ts`           | 1       | 125    | `index.ts`（125）                     |

<!-- repo-stats:end -->

### 3.1 入口与前端

| 目录 / 文件 | 职责                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `cli/`      | 命令注册（`commands/`）、执行体（`execute/`）、REPL、TUI、审批交互、凭证与首启引导、输出渲染、终端调色与 diff 展示 |
| `sdk/`      | `query()`：与 CLI 同一内核，只换入参与出参形状（ADR-10）                                                           |
| `index.ts`  | 包的公共导出面，分层 re-export                                                                                     |

`cli/` 的分工：`index.ts` 只做装配与解析（122 行）；`commands/` 按根命令 / doctor / trust / config / worktree 分五个注册模块，`execute/` 放对应的执行体（`main.ts` 355 行、`diagnostics.ts` 294 行、`worktree.ts` 226 行），`args.ts` 收全局选项、参数解析与错误分流；`session.ts` 把 runtime 与 `driveTask` 组装成一次会话；`repl.ts` 是交互壳；`ui/` 按职责分三层：`shared/` 放通用终端基础（`color.ts`、`theme.ts`、`symbols.ts`、`text.ts`、`capabilities.ts`、`diff.ts`），`output/` 放行式输出与投影（`controller.ts`、`render.ts`、`event-view.ts`、`formatters/`、`presenters/`、`renderers/`），`tui/` 放全部 TUI（`index.ts` 只保留稳定导出面，`shared.ts` 放共享类型与摘要格式，`logo.ts` / `markdown.ts` / `task-board.ts` / `system-load.ts` / `terminal.ts` 为 TUI 共用能力；`input/` 放 `keys.ts` / `line-editor.ts`；`fullscreen/` 放 `io.ts`、`model.ts` 与 7 个 React Ink 组件；`scrollback/` 放 `index.tsx`，用 `<Static>` + 动态区实现滚动历史与 `useInput` 输入）；`approval.ts`、`io.ts` 分别是审批与 I/O 抽象；`provider.ts`、`credentials.ts`、`setup.ts`、`set-key.ts` 是"第一次怎么跑起来"这条链；`doctor.ts`、`worktree-review.ts`、`models-command.ts` 是三个独立子命令。`main.ts` 只有 9 行，`process` 相关都收在这一层。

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

| 目录             | 职责                                                                          |
| ---------------- | ----------------------------------------------------------------------------- |
| `store/`         | `Store` 接口、SQLite 实现（含内建 schema migration）、驱动隔离层、内存实现    |
| `config/`        | 分层配置合并（数组并集 / 标量取最 specific）、Zod schema、读写                |
| `shared/`        | 契约与 Zod schema、错误码、哈希、ID、token 估算、脱敏与注入检测               |
| `observability/` | 结构化日志、指标快照、事件流 → Agent Trace 投影、运行指纹、异常检测、运行对比 |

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

`runTask` 的循环体按执行顺序可分成 10 段（这是阅读划分，代码里没有对应编号注释），骨架如下：① 取消与预算 → ② 上下文装配（含压缩与锚点块）→ ③ 模型决策（流式或整段）→ ④ 解析决策 → ⑤ `final` 时验证并交付 / ⑥ `ask` 时暂停等人 / ⑦ 工具执行（只读可并行、写操作串行）→ ⑦-a 需要审批就落库并退出 → ⑧ 结果回灌 → ⑨ 进度守卫 → ⑩ 检查点。

工具调用内部按固定顺序执行，该顺序是安全不变式：

```text
查表 → Zod 校验 → 工具自校验 → PreToolUse Hook → 策略判定 → 审批（必要时）
     → 执行（sandbox）→ PostToolUse Hook → 结果裁剪/脱敏 → 大结果落盘 → 记账与事件
```

Hook 必须在策略判定之前：钩子能改写入参，先判定后执行会变成"批准 A、执行 B"。这条在 `tools/executor.ts` 里有注释和回归用例守着。

## 5. 依赖关系实测

由 `scripts/repo/scan-repository.ts` 解析 `src/` 下的 import 语句按层聚合生成（左列 import 右列；「目标模块数」为去重后的被引入文件数，「被依赖层数」为有多少层依赖它）：

<!-- repo-stats:begin name="layer-deps" -->

| 层              | 依赖的层                                                                                                                                                      | 目标模块数 | 被依赖层数 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------- |
| `(root)`        | `cli`, `config`, `context`, `model`, `observability`, `patch`, `policy`, `runtime`, `sandbox`, `sdk`, `shared`, `store`, `tools`, `validation`                | 45         | 0          |
| `cli`           | `config`, `mcp`, `model`, `observability`, `runtime`, `sandbox`, `shared`, `store`, `worktree`                                                                | 28         | 1          |
| `config`        | `shared`                                                                                                                                                      | 5          | 7          |
| `context`       | `observability`, `shared`                                                                                                                                     | 7          | 3          |
| `mcp`           | `sandbox`, `shared`                                                                                                                                           | 6          | 3          |
| `model`         | `shared`                                                                                                                                                      | 10         | 4          |
| `observability` | `shared`                                                                                                                                                      | 5          | 6          |
| `patch`         | `shared`                                                                                                                                                      | 3          | 3          |
| `plugins`       | `config`, `mcp`                                                                                                                                               | 2          | 1          |
| `policy`        | `config`, `shared`                                                                                                                                            | 5          | 4          |
| `runtime`       | `config`, `context`, `mcp`, `model`, `observability`, `patch`, `plugins`, `policy`, `sandbox`, `shared`, `skills`, `store`, `tools`, `validation`, `worktree` | 46         | 3          |
| `sandbox`       | `config`, `policy`, `shared`                                                                                                                                  | 5          | 4          |
| `sdk`           | `config`, `model`, `observability`, `runtime`, `shared`, `validation`                                                                                         | 8          | 1          |
| `shared`        | 仅自身                                                                                                                                                        | 0          | 17         |
| `skills`        | `shared`                                                                                                                                                      | 2          | 1          |
| `store`         | `shared`                                                                                                                                                      | 4          | 3          |
| `tools`         | `context`, `observability`, `patch`, `policy`, `shared`                                                                                                       | 18         | 2          |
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

## 6. 未结清的结构债

只留今天仍然成立、且还没有对应验收项的欠账，每条给证据位置。完整债史（含已完成项、覆盖率 ratchet 过程与当时的数字）已归档在 git 历史中：<https://github.com/OPQ741/mod-agent/blob/7f10608/docs/audit/REVIEW_2026-12-18_STRUCTURE_DEBT.md>（已不在 master，链接指向删除前提交）。

| 未结清项                           | 现状                                                                                                                              | 处理方向                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `src/runtime/loop/tools.ts` 仍偏大 | 批处理 + 审批 + 进度 + 变更范围守卫四件事挤在一个阶段模块                                                                         | 按职责切出第二个阶段模块，先补用例再搬                  |
| `createTask` 内部未拆              | 预算归一、模式校验、MCP 启动审批、worktree 决策、种子消息写入仍在一个函数                                                         | 按“校验 / 审批 / 落库”切三段                            |
| `src/plugins/` 未纳入分层规则表    | 不在 `ALL_LAYERS` 里，import 不受限；实际依赖 `config` + `mcp`                                                                    | 加进 `ALL_LAYERS`，规则允许 `shared` / `config` / `mcp` |
| `src/runtime/` 直连 `node:fs` 两处 | `loop/artifacts.ts` 落产物、`runtime.ts` 写计划文件与解析工作区，规则表里是显式例外                                               | 收敛到注入的 workspace I/O，再删例外                    |
| 覆盖率缺口集中在平台专属分支       | `pathguard` 的 POSIX-only 分支、`process-runner` 的 POSIX `killTree`、`docker` 的 POSIX 属主映射；另有 `loop/tools.ts` 的分支覆盖 | 由 ubuntu CI 覆盖，本机不为它造浅用例                   |
| 测试时长集中在少数重型文件         | `cli` 与 `worktree` 的用例每条真起 git 子进程                                                                                     | git fixture 改“模板目录 + 复制”                         |

<!-- repo-stats:historical-start -->

## 7. 历史快照

2026-12-18 之前的结构债记录已整体归档到 <https://github.com/OPQ741/mod-agent/blob/7f10608/docs/audit/REVIEW_2026-12-18_STRUCTURE_DEBT.md>（已不在 master，链接指向删除前提交）。归档内容保持原样、不回改；本页只维护上面那张“未结清”表。
