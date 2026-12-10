# Codebase Map · 代码库地图与结构体检

> 基线：`master` @ `04edb8b`。`src/` 共 82 个 TS 文件、26,633 行；`tests/` 41 个文件、15,813 行、787 条用例（本机 `npm test`：782 通过 / 1 超时 / 4 跳过，145 s）。
>
> 目录、行数、依赖边都是脚本扫 `src/` 得出的，不是照抄文档。§1–§4 是"地图"，随代码更新；§5 的结构债带日期，属于快照，读结论前先看基线。历史评审见 [audit/CURRENT_REVIEW_2026-12-01.md](./audit/CURRENT_REVIEW_2026-12-01.md)。

## 1. 一句话形状

一个单进程 CLI：`cli/` 解析命令并渲染事件，`runtime/` 是唯一的动力源（一个异步生成器的 ReAct 循环），工具调用依次穿过 `tools/executor` → `policy` → `sandbox`，每一步都写进 `store/`（SQLite 或内存）的追加式事件表。`shared/` 是唯一叶子层，所有模块都只向下依赖它。

## 2. 顶层目录

| 目录             | 作用                                                               | 说明                                                                  |
| ---------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `src/`           | 全部实现，82 文件 / 26.6k 行                                       | 见 §3 逐个目录                                                        |
| `tests/`         | 41 文件 / 15.8k 行 / 787 条用例                                    | 离线：模型侧用 `ScriptedProvider` 回放，命令侧只跑跨平台命令          |
| `docs/`          | VitePress 文档站（25 篇）+ `audit/`（9 份带日期的评审）+ `public/` | 站点头部、侧栏、导航表三处需与新增文档同步                            |
| `evals/`         | `cases.json`（39 个端到端场景）+ `run.mjs` + `math/`               | 每个场景在独立临时工作区真跑一次 CLI，失败退出码 1                    |
| `scripts/`       | 4 个校验/压测脚本                                                  | 文档锚点校验、AGENTS.md 命令校验、TUI 与全链路压测                    |
| `.github/`       | 10 个 workflow + Issue/PR 模板 + CODEOWNERS                        | lint / test（Linux+Windows）/ Docker 集成 / build / eval / docs build |
| `.husky/`        | pre-commit（lint-staged）、commit-msg（commitlint）                | 与 `lint-staged.config.mjs` 配合                                      |
| `.devcontainer/` | Codespaces / 容器开发环境                                          | 与 README 的 Codespaces 徽章对应                                      |
| `.vscode/`       | 团队共享的 settings/extensions                                     | 个人 workspace 不入库                                                 |
| `dist/` `tmp/`   | 构建产物与临时文件                                                 | 均已 gitignore                                                        |
| `.mod/`          | 运行时产物（`artifacts/` 里的交付报告），gitignore                 | 不是源码，排查任务时应看这里而不是 `src/`                             |
| `.workbuddy-ai/` | 外部工具的项目记忆（`memory/*.md`），gitignore                     | 与 mod-agent 自身无关                                                 |

## 3. `src/` 逐个目录

按"改动会牵动谁"分组。行数是实测值，用于判断哪块该拆。

### 3.1 入口与前端

| 目录 / 文件 | 文件 | 行数  | 职责                                                          |
| ----------- | ---- | ----- | ------------------------------------------------------------- |
| `cli/`      | 16   | 5,040 | Commander 命令、REPL、TUI、审批交互、凭证与首启引导、输出渲染 |
| `sdk/`      | 1    | 117   | `query()`：与 CLI 同一内核，只换入参与出参形状（ADR-10）      |
| `index.ts`  | 1    | 123   | 包的公共导出面，分层 re-export                                |

`cli/` 里的分工值得记住：`index.ts` 是**命令注册 + 执行**（1,327 行，最大单文件）；`session.ts` 把 runtime 与 `driveTask` 组装成一次会话；`repl.ts` 是交互壳；`tui.ts` 是备用屏幕滚动渲染（765 行）；`approval.ts`、`io.ts`、`render.ts` 分别是审批、I/O 抽象、输出格式；`provider.ts`、`credentials.ts`、`setup.ts`、`config-migration.ts`、`set-key.ts` 是"第一次怎么跑起来"这条链；`doctor.ts`、`worktree-review.ts`、`models-command.ts` 是三个独立子命令。`main.ts` 只有 9 行，`process` 相关都收在这一层。

### 3.2 内核

| 目录          | 文件 | 行数        | 职责                                                                   |
| ------------- | ---- | ----------- | ---------------------------------------------------------------------- |
| `runtime/`    | 9    | 4,877       | 主循环、任务生命周期、状态机、驱动器、预算、进度守卫、检查点           |
| `tools/`      | 3+7  | 959 + 1,954 | 工具注册与装配、执行器、Hook、7 组内置工具                             |
| `policy/`     | 5    | 1,765       | 权限判定引擎、规则匹配、命令拆段、路径守卫、自动分类器                 |
| `sandbox/`    | 6    | 1,227       | 受限子进程 / Docker 后端、分层路由、命令生命周期、可执行文件解析       |
| `patch/`      | 2    | 584         | 统一 diff 生成、编辑引擎（read-before-edit、精确替换、结构化文件校验） |
| `validation/` | 1    | 224         | typecheck / lint / test / build 的统一执行与报告归一化                 |
| `worktree/`   | 1    | 480         | Git worktree 创建/清理/状态、结构化 diff、按 hunk 撤销                 |

`runtime/` 是整个仓库的重心，两个大文件撑着：`loop.ts`（2,400 行，`runTask` 一个函数占 1,733 行）与 `runtime.ts`（1,710 行，`createTask` 占 549 行）。其余是"小而专"的：`state-machine.ts`（97 行）是 14 个状态的转换表，`budget.ts` 是四维预算，`progress.ts` 是"NoProgressRounds"守卫，`task-write.ts` 是带乐观锁重试的事务写入，`driver.ts` 是"跑到终态"的续跑器。

`tools/builtin/` 的 7 组工具：`repo.ts`（list/read/search/git status/diff/commit，6 个工具 730 行）、`edit.ts`、`command.ts`（run + test_run + 检查发现）、`plan.ts`（enter/exit plan mode + tool_search）、`symbols.ts`、`impact.ts`（反向导入图）、`subagent.ts`。

### 3.3 上下文与模型

| 目录       | 文件 | 行数  | 职责                                                                       |
| ---------- | ---- | ----- | -------------------------------------------------------------------------- |
| `context/` | 4    | 1,367 | 系统提示词分层、规则文件（AGENTS.md 等）收集与 import 展开、repo map、压缩 |
| `model/`   | 9    | 2,358 | 网关（超时/重试/记账/流式）、两个 provider 适配器、模型档案、脚本回放      |
| `mcp/`     | 4    | 1,841 | 自研 MCP 客户端（stdio + Streamable HTTP）、HTTP 安全、服务器信任指纹      |
| `skills/`  | 1    | 170   | 项目级 `SKILL.md` 发现与转成工具                                           |

`model/gateway.ts` 是可靠性的唯一收口（默认 300 s 超时、2 次重试、遵守 `Retry-After`），provider 只管协议差异。`mcp/client.ts`（1,062 行）是最大的非 runtime 文件，因为 stdio 与 HTTP 两套传输、payload 解析、schema 校验都在里面。

### 3.4 基础设施

| 目录             | 文件 | 行数  | 职责                                                            |
| ---------------- | ---- | ----- | --------------------------------------------------------------- |
| `store/`         | 3    | 1,435 | `Store` 接口、SQLite 实现（含内建 schema migration）、内存实现  |
| `config/`        | 1    | 694   | 分层配置合并（数组并集 / 标量取最 specific）、Zod schema、读写  |
| `shared/`        | 7    | 1,259 | 契约与 Zod schema、错误码、哈希、ID、token 估算、脱敏与注入检测 |
| `observability/` | 1    | 159   | 结构化日志、指标快照                                            |

`store/types.ts` 定义 30 余个方法（任务、事件、消息、检查点、审批、工具调用、产物、租约），SQLite 实现 945 行靠内建的 `MIGRATIONS` 数组演进，不需要外部迁移工具。

## 4. 一次任务怎么流动

```mermaid
flowchart TD
    A["cli/main.ts"] --> B["cli/index.ts · runCli<br/>Commander 解析"]
    B --> C["AgentRuntime.create<br/>settings / store / sandbox / pathGuard / 过期审批"]
    C --> D["createTask<br/>写任务 + 种子消息"]
    D --> E["driveTask<br/>跑到终态或审批点"]
    E --> F["runTask（异步生成器）<br/>唯一动力源"]
    F --> G["事件流 → render / TUI / SDK 回调"]
    E -.审批后 resume.-> F
```

`runTask` 的循环体用注释划了 10 段，这就是它真实的骨架：① 取消与预算 → ② 上下文装配（含压缩与锚点块）→ ③ 模型决策（流式或整段）→ ④ 解析决策 → ⑤ `final` 时验证并交付 / ⑥ `ask` 时暂停等人 / ⑦ 工具执行（只读可并行、写操作串行）→ ⑦-a 需要审批就落库并退出 → ⑧ 结果回灌 → ⑨ 进度守卫 → ⑩ 检查点。

工具调用内部是一条固定顺序，顺序本身就是安全不变式：

```text
查表 → Zod 校验 → 工具自校验 → PreToolUse Hook → 策略判定 → 审批（必要时）
     → 执行（sandbox）→ PostToolUse Hook → 结果裁剪/脱敏 → 大结果落盘 → 记账与事件
```

Hook 必须在策略判定**之前**：钩子能改写入参，先判定后执行会变成"批准 A、执行 B"。这条在 `tools/executor.ts` 里有注释和回归用例守着。

## 5. 依赖关系实测

层间依赖（左列 import 右列，数字为不同目标模块数）：

| 层        | 依赖的层                                                                                                               | 被依赖次数 |
| --------- | ---------------------------------------------------------------------------------------------------------------------- | ---------- |
| `shared`  | 仅自身                                                                                                                 | 57         |
| `model`   | shared, config, 自身                                                                                                   | 21         |
| `config`  | shared                                                                                                                 | 15         |
| `runtime` | shared, store, model, tools, policy, sandbox, context, patch, validation, mcp, skills, worktree, config, observability | 13         |
| `tools`   | shared, policy, patch, model, observability, context, 自身                                                             | 8          |
| `policy`  | shared, config, 自身                                                                                                   | 12         |
| `store`   | shared, model, 自身                                                                                                    | 7          |
| `sandbox` | shared, policy, config, 自身                                                                                           | 7          |
| `context` | shared, model, observability                                                                                           | 5          |
| `cli`     | 几乎全部                                                                                                               | 14         |
| `sdk`     | runtime, model, config, observability, validation, shared                                                              | 1          |

结论：**无环，方向基本正确**，`shared` 是干净叶子，`runtime` 不直接碰 `node:fs` / `node:child_process`（实测 0 处），provider SDK 差异完全关在 `model/` 内。有 4 条边属于"借道"，可消除：

| 边                                   | 实际引用                                             | 性质                                                    |
| ------------------------------------ | ---------------------------------------------------- | ------------------------------------------------------- |
| `store → model`                      | `ModelMessage`（3 个文件，都是 type-only）           | 类型放错层：消息 DTO 该在 `shared`                      |
| `tools → model`                      | `ToolSpec`（`registry.ts`）                          | 同上                                                    |
| `validation → tools/builtin/command` | `extractFailureSummary`                              | 上层反向依赖工具实现，该下沉到 `shared` 或 `validation` |
| `model → config`                     | `profiles.ts` 引 `HttpUrlSchema`、`saveUserSettings` | 模型层写用户配置，职责倒挂                              |

## 6. 优化空间

按"改动收益 / 风险"排序。每条给了证据位置，便于复核。

### P1 · 结构债，越晚越贵

**1. `runTask` 是一个 1,733 行的函数。** `src/runtime/loop.ts:395-2128`，循环体 716-2117 行约 1,400 行。它已经用 ①–⑩ 注释分段，说明边界本来就清楚，属于机械拆分：把"上下文装配 / 模型调用与流式恢复 / 工具批处理与审批 / 验证与交付 / 检查点"抽成同目录模块，`runTask` 只留编排与状态迁移。风险点不在拆分本身，而在闭包捕获了 `usage`、`messages`、`changedFiles` 等十几个可变状态——先抽纯函数（`renderToolResultForModel`、`pickFailureAnchor`、`buildDeliverySummary` 已经在文件底部，是现成先例），再抽带状态的阶段。验证：`tests/loop.test.ts`（1,363 行）+ `regression.test.ts`（940 行）+ 39 个 eval 场景。

**2. `createTask` 549 行、构造期注册 90 行工具。** `runtime.ts:736-1284` 与 `380-470`。任务创建混了预算归一、模式校验、MCP 启动审批、worktree 决策、种子消息写入。建议按"任务创建"与"运行装配"分两个模块，`registerBuiltinTools` 移到 `tools/assembly.ts`。

**3. `cli/index.ts` 1,327 行同时做命令注册与业务执行。** `runCli` 340 行、`executeMain` 306 行，另有 9 个 `execute*`。`models-command.ts` 已经证明"一个子命令一个文件"可行，可以照此推进。

**4. 分层约束只写在文档里，没有 CI 校验。** `AGENTS.md` §7 要求 runtime 不 import fs/child_process —— 现在确实守住了，但 `eslint.config.mjs` 只用了 `js.recommended` + `tseslint.recommended`，没有任何 import 边界规则。下一次退化只能靠 code review 抓到。建议按目录加 `no-restricted-imports`：`runtime` 禁 `node:fs`、`node:child_process`、`**/model/anthropic*`；`shared` 禁跨层；`store` 禁 `model`。这是投入最小、收益最长的一条。

**5. 覆盖率没有基线。** `vitest.config.ts` 没配 coverage，787 条用例里没人知道哪些模块是 0 覆盖。`skills/loader.ts`、`policy/classifier.ts`、`runtime/progress.ts`、`patch/diff.ts` 都没有独立测试文件（只被其他用例间接覆盖）。建议先接 `@vitest/coverage-v8` 只出报告不设阈值，看清基线后再上"只降不升"的 ratchet——一上来定 80% 只会逼出凑数的断言。

### P2 · 局部重复与体验问题

**6. 两个 provider 适配器各写了一份 HTTP 与解析工具。** `stringifyBlocks` 在 `anthropic.ts:222` 与 `openai-compat.ts:261` 各一份；`asRecord` 在 `openai-compat.ts:597` 与 `tools/executor.ts:530` 各一份；`numberOr`、`safeReadBody`、`isAbortError`、`parseArgsSafely`、`classifyHttpError` 只存在于 openai 一侧，anthropic 有自己的一套。两个文件各自 `fetch`（`anthropic.ts:106`、`openai-compat.ts:126`），超时、错误分类、SSE 读取各写一遍，约 100–150 行重复。建议抽 `model/provider-http.ts`（fetch + 超时 + HTTP 错误分类 + SSE 迭代）与 `shared/casts.ts`。

**7. 测试时长与一条环境敏感的用例。** 全量 145 s（collect 累计 203 s）。`tests/worktree-review.test.ts` 单跑 4 条 21 s，满负载并发时其中一条撞 30 s 超时失败、单跑通过——说明它对机器负载敏感，而不是逻辑错。建议该文件单独 `testTimeout: 60_000` 或改用串行池；git fixture 用一次性模板目录复制，而不是每个用例重新 `git init` + 提交。CI 上双 OS 跑全量，这条会放大成两倍成本。

**8. 文档与代码的漂移。** `docs/architecture.md` §5"建议代码仓库结构"仍列 `planner/`、`tui/`、`plugins/`、`infra/`、`.agent/`，`src/` 下都不存在（TUI 实际在 `cli/tui.ts`，计划逻辑在 `loop.ts` + `tools/builtin/plan.ts`）。`docs/index.md` 指向 11-29 的评审，而最新是 12-01。建议把 §5 改成"当前结构（以本文为入口）+ 规划中"两列，避免新人按图找不存在的目录。

**9. 可选：三个偏胖的模块。** `tools/builtin/repo.ts` 730 行 6 个工具、`policy/engine.ts` 的 `evaluateValidation` 369 行、`tools/executor.ts` 的 `execute` 273 行。都属于"读得下去但再长就难受"，建议按改动频率决定，不必为拆而拆。

### 不建议做的事

不引入 monorepo、向量库、图编排框架，也不把 SQLite 换成 Postgres。这与 ADR-1（单主循环）、ADR-4（混合检索而非纯向量）、ADR-7（CLI-first）一致；在 26k 行、单进程 CLI 的规模下，这些改造只增加心智负担，不改善任何可观测指标。

## 7. 如果要动手，按这个顺序

1. **加边界 lint**（一个配置文件，零行为变化）→ `npm run lint`。
2. **接覆盖率报告**（只记录不卡）→ `npm run test -- --coverage`，把基线数字写进本文 §6。
3. **抽 `provider-http.ts` + `shared/casts.ts`**（纯搬移，行为不变）→ `npm run typecheck && npm run test`。
4. **拆 `loop.ts`**：先抽纯函数，再抽阶段，每步都跑 `npm test` 与 `npm run eval`。
5. **同步 `architecture.md` §5 与 `docs/index.md`** → `npm run lint:links && npm run lint`。

前两步一周内能落地且没有回归风险；第 4 步是纯体力活，建议单独开 PR，改动动机与影响面写清楚，避免和功能改动混在一起。
