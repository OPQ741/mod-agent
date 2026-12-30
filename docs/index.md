# mod-agent

![mod-agent — AI Coding Agent CLI](/social-preview.png)

mod-agent 是一个基于 TypeScript + Node.js 的 AI Coding Agent CLI。它读取仓库代码和项目约定，根据任务执行分析、计划、文件修改与验证，并提供 diff 供开发者审阅。

架构决策只保留在正文的 ADR 表（[architecture.md](./development/architecture.md) §2）；历史评审与审计快照已移出仓库、仅保留在 git 历史，见文末「评审存档」。想知道 `src/` 每个目录放什么、真实依赖怎么走、哪里还欠账，看 [codebase-map.md](./development/codebase-map.md)；想知道根配置文件、脚本、workflow 各自负责什么，看 [repo-map.md](./development/repo-map.md)。

> 项目处于持续开发阶段。`src/` 和 `tests/` 反映当前实现；`docs/` 同时包含架构决策、目标设计和开发说明。文档中的规划能力不代表已经上线。描述当前行为时，以源码和测试为准；实现发生变化时，同步更新对应文档。

> 文档分两层。本站正文（`docs/` 下 `guide/`、`concepts/`、`development/`、`reference/` 四个目录，以及根下 `research.md`、`security.md`、`roadmap.md`）随代码同步维护；`docs/audit/` 曾用于存放带日期的评审快照（结构债、已关闭阶段、ADR），当前档案已移出仓库、只保留在 git 历史，不随代码回改，也不参与本站构建。

## 先从这里开始

第一次阅读时，按下面的顺序了解项目；查具体实现时，再从专题文档进入。

1. 读 [overview.md](./guide/overview.md)，了解产品边界、任务模式和 MVP。
2. 读 [usage.md](./guide/usage.md)，用一个完整任务理解计划、审批、验证与交付会怎样发生。
3. 读 [architecture.md](./development/architecture.md) 和 [development-guide.md](./development/development-guide.md)，确认模块边界与改动入口。
4. 遇到具体问题时，再按下表进入安全、工具、上下文或验证专题。

## 设计目标

在持久隔离的工作区里接收自然语言需求或 issue，自主完成仓库探索、多文件修改、测试验证与自我修正，最终产出可审查的分支 diff。它是人在环上（human-in-the-loop）的委托执行系统，不做完全无人值守的"AI 软件工程师"：人负责需求决策与最终审查，Agent 负责探索、实现、验证与迭代。

需要覆盖的能力：多模型统一接入、结构化工具调用、MCP 扩展、Hook 生命周期、上下文压缩、长期记忆与项目级指令注入、运行时 Checkpoint（长任务中断可恢复）、Git Worktree 任务隔离。

## 一次任务是怎么跑完的

一次典型任务分六个阶段，每个阶段都有对应的设计文档：

```mermaid
flowchart LR
    A["① 提需求<br/>人用自然语言说"] --> B["② 探索<br/>搜代码 · 读文件 · 看规则"]
    B --> C["③ 计划<br/>产出可审查的计划等人点头"]
    C --> D["④ 改<br/>在隔离工作区里改文件"]
    D --> E["⑤ 验证<br/>类型 · lint · 测试 · 构建"]
    E --> F{"通过?"}
    F -- 否 --> D
    F -- 是 --> G["⑥ 交付<br/>diff + 验证报告等人审"]
    G --> H["人拍板<br/>合不合 · 改不改"]

    B -.-> DOC1["context-engineering.md"]
    C -.-> DOC2["agent-loop.md"]
    D -.-> DOC3["code-editing.md"]
    E -.-> DOC4["verification-and-multiagent.md"]
    G -.-> DOC5["observability-evaluation.md"]
    style H fill:#7c5cfc,color:#fff
    style E fill:#d4edda
```

中间的 ④↔⑤ 可以反复执行：验证失败后，Agent 根据日志回到修改阶段。这个循环必须有轮次与成本上限（见 [agent-loop.md](./concepts/agent-loop.md)）。最终是否接受 diff 仍由人决定。

## 技术栈

只列四条与“能不能跑起来”直接相关的；完整选型与每项的裁决过程只在 [tech-stack.md](./reference/tech-stack.md) 维护，本文不复制。

| 层次          | 当前实现                    | 说明                                                               |
| ------------- | --------------------------- | ------------------------------------------------------------------ |
| 语言 / 运行时 | TypeScript + Node.js 22.18+ | ESM；本地存储用 Node 内置 `node:sqlite`                            |
| LLM 接入      | Model Gateway               | Anthropic Messages 与 OpenAI-compatible 两个适配器，共用流式与重试 |
| 命令执行      | 受限子进程；可选 Docker     | Docker 需显式启用；未启用时不提供文件系统与网络隔离                |
| 工作区隔离    | Git Worktree（可选）        | 默认不创建；支持创建、查看、清理，不自动合并                       |

> 远期方向（MVP 不做）：把单 CLI 扩展为 Web 控制台 + BFF + PostgreSQL + 队列的团队平台（多租户、RBAC、PR/Issue 集成）。相关设计见 `roadmap.md` Phase 5。

## 文档导航

正文按"读者要做什么"分四个目录，根下只留首页与三篇跨类文档：

| 目录           | 职责                                                           | 篇数 |
| -------------- | -------------------------------------------------------------- | ---- |
| `guide/`       | 使用者指南：产品边界、怎么用、项目记忆                         | 3    |
| `concepts/`    | 原理与设计：一个机制一篇                                       | 13   |
| `development/` | 开发者指南：架构、分层契约、输出规范、改动手册、测试与两份地图 | 7    |
| `reference/`   | 技术参考：选型裁决、来源、对标产品图鉴与教程                   | 4    |
| 根下           | 本页、`research.md`、`security.md`、`roadmap.md`               | 4    |

### `guide/` · 使用者指南

| 文档                                           | 回答的问题                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| [overview.md](./guide/overview.md)             | 产品定位、目标任务与验收、任务模式、MVP 范围                                           |
| [usage.md](./guide/usage.md)                   | 使用者手册：安装与首次启动、一次任务走查、模式与命令、审批与回滚、常见问题、模型与配置 |
| [project-memory.md](./guide/project-memory.md) | 项目记忆：`.mod/MEMORY.md` 怎么写、装进提示词的哪一层、为什么它不授予权限              |

### `concepts/` · 原理与设计

| 文档                                                                        | 回答的问题                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [agent-loop.md](./concepts/agent-loop.md)                                   | Agent Runtime：任务状态机、核心循环、停止/恢复/预算语义                        |
| [context-engineering.md](./concepts/context-engineering.md)                 | 代码库理解、分层检索、上下文装配与压缩、注入防护                               |
| [system-prompt.md](./concepts/system-prompt.md)                             | 系统提示词分层（静态/动态）、提示词写法、规则注入、缓存边界                    |
| [tools-and-extensions.md](./concepts/tools-and-extensions.md)               | 工具契约、统一执行结果、延迟加载、并行执行、MCP、Skills、人工审批策略          |
| [code-editing.md](./concepts/code-editing.md)                               | 文件读取与编辑策略、编辑安全校验、Worktree 隔离、用户变更保护、Diff 审核       |
| [verification-and-multiagent.md](./concepts/verification-and-multiagent.md) | 验证流水线、错误分类、Repair Loop、子 Agent 协作模式与隔离                     |
| [autonomy.md](./concepts/autonomy.md)                                       | 自治与续跑：目标追达（/goal）、定时/自排程（/loop）、动作自动批准（Auto Mode） |
| [dynamic-workflows.md](./concepts/dynamic-workflows.md)                     | 动态工作流：确定性脚本编排、pipeline/parallel、结构化返回、三道上限、断点续跑  |
| [agent-teams.md](./concepts/agent-teams.md)                                 | Agent 团队：对等组队、共享任务/记忆/产出、跨会话安全（用户权威不转移）         |
| [background-fleet.md](./concepts/background-fleet.md)                       | 后台舰队：脱终端常驻、daemon 监管、子 agent 后台化、commit/push/draft PR 收尾  |
| [data-and-events.md](./concepts/data-and-events.md)                         | EventStream 事件模型、SQLite 持久化、检查点、一致性规则                        |
| [model-gateway.md](./concepts/model-gateway.md)                             | Provider 适配、模型路由、提示词版本管理、结构化输出                            |
| [observability-evaluation.md](./concepts/observability-evaluation.md)       | Trace/指标/日志/成本，以及评测体系与发布门禁                                   |

### `development/` · 开发者指南

| 文档                                                           | 回答的问题                                                                       |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [architecture.md](./development/architecture.md)               | 为什么这样分层、架构决策记录（ADR）与业界依据、模块边界约束                      |
| [architecture-layers.md](./development/architecture-layers.md) | 8 层契约：每层能依赖谁、出错返回什么、发不发事件，以及已知借道与未落地能力       |
| [cli-output-spec.md](./development/cli-output-spec.md)         | CLI 输出设计规范：通道矩阵、显示项契约、事件映射、背压、终端清理与验收矩阵       |
| [development-guide.md](./development/development-guide.md)     | 改动现有代码的手册：入口在哪、加工具 / Provider / 事件、怎么调试、改完跑什么     |
| [testing-guide.md](./development/testing-guide.md)             | 自动化测试矩阵、真实模型验收、安全与稳定性测试步骤                               |
| [codebase-map.md](./development/codebase-map.md)               | 代码库地图：`src/` 每个目录放什么、真实依赖怎么走、未结清的结构债                |
| [repo-map.md](./development/repo-map.md)                       | 仓库地图：根配置文件、脚本、workflow、文档集与生成物各自是什么，改它要跑哪些门禁 |

### `reference/` · 技术参考

| 文档                                                     | 回答的问题                                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [tech-stack.md](./reference/tech-stack.md)               | 技术栈逐项裁决：哪些已在用、哪些不做、哪些有缺口，P0/P1/P2 的验收清单                      |
| [references.md](./reference/references.md)               | 参考来源汇总                                                                               |
| [coding-agents.md](./reference/coding-agents.md)         | Coding Agent 全景图鉴：63 个产品 / 框架 / 协议的逐一对标画像，以及对 mod-agent 的设计启示  |
| [claude-code-guide.md](./reference/claude-code-guide.md) | 对标产品实战教程：Claude Code 今天怎么用、内部发生什么、每一处限制的数值是多少（逐页核实） |

### 根下 · 跨类文档

| 文档                         | 回答的问题                                                        |
| ---------------------------- | ----------------------------------------------------------------- |
| [research.md](./research.md) | 领域调研：主流产品、评测基准、架构范式、失败模式与安全实证        |
| [security.md](./security.md) | 威胁模型、沙箱基线、权限判定引擎、命令执行层、密钥/网络、安全验收 |
| [roadmap.md](./roadmap.md)   | 未完成事项与验收标准、阶段状态、MVP 验收清单                      |

### 从哪篇开始读

不需要从头读到尾；按你的目标选择入口：

| 你是谁                 | 建议先读                                                                                                                                   | 目的                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| 第一次来、只想快速了解 | [overview.md](./guide/overview.md) → [research.md](./research.md) 前两节                                                                   | 5 分钟知道它做什么、不做什么                    |
| 想知道将来怎么用       | [usage.md](./guide/usage.md) → [overview.md](./guide/overview.md)                                                                          | 看命令、模式与审批交互长什么样                  |
| 要参与开发             | [architecture.md](./development/architecture.md) → [development-guide.md](./development/development-guide.md) → [roadmap.md](./roadmap.md) | 先看分层，再看怎么动手与开发顺序                |
| 想判断设计靠不靠谱     | [research.md](./research.md) → [security.md](./security.md) → [coding-agents.md](./reference/coding-agents.md)                             | 看业界事实依据、安全边界与对标图鉴              |
| 想吃透对标产品         | [claude-code-guide.md](./reference/claude-code-guide.md) → 它每节末指回的机制专题                                                          | 先看清它怎么做对的，再定我们怎么做              |
| 想系统测试与验收       | [testing-guide.md](./development/testing-guide.md)                                                                                         | 按自动化、离线 eval、真实模型和压力测试逐层验证 |

下图是这份文档集的阅读主线（箭头表示"先读哪篇再读哪篇"）：

```mermaid
flowchart LR
    A["overview.md<br/>做什么 / 不做什么"] --> B["research.md<br/>业界依据"]
    A --> C["architecture.md<br/>怎么分层"]
    C --> D["agent-loop.md<br/>主循环"]
    C --> E["security.md<br/>安全边界"]
    D --> F["roadmap.md<br/>怎么落地"]
    B -. 对标 .-> G["coding-agents.md<br/>63 个产品图鉴"]
```

## 事实源矩阵

同一个事实只在一处维护。两份文档说法冲突时，按下表定以谁为准；改了实现或口径，改事实源那一篇，别在两处各写一半。

| 想知道什么                                               | 唯一事实源                                                                                         | 冲突时以谁为准                                                                               |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 层次编号、每层能依赖谁、失败语义                         | [architecture-layers.md](./development/architecture-layers.md) §1.1                                | 八层编号以这篇为唯一口径；规则表与条文不一致时改文档并同步 `scripts/eslint/boundaries.ts`    |
| 为什么这样分层、整体调用关系、设计原则与 ADR             | [architecture.md](./development/architecture.md) §2                                                | 以 ADR 表为准；git 历史里的旧 ADR 只是历史记录                                               |
| 今天每个目录放什么、真实依赖、还欠什么                   | [codebase-map.md](./development/codebase-map.md)                                                   | §3、§5 的统计块由 `pnpm run repo:sync` 生成，不手改                                          |
| 根配置、脚本、workflow、改它们要跑什么                   | [repo-map.md](./development/repo-map.md)                                                           | 统计块同上                                                                                   |
| 用了什么、为什么、什么条件下重判                         | [tech-stack.md](./reference/tech-stack.md)                                                         | 其它页面只留与架构形状有关的结论                                                             |
| 还没做的事、阶段状态、验收标准                           | [roadmap.md](./roadmap.md)                                                                         | 完成史不回改，已移出仓库（链接见文末「评审存档」）                                           |
| 改一个工具 / Provider / 事件动哪儿、怎么调试、改完跑什么 | [development-guide.md](./development/development-guide.md)                                         | 改动入口与验证矩阵以这篇为准                                                                 |
| 已实现了什么                                             | `src/` 与 `tests/`                                                                                 | 文档与代码冲突时以代码为准，然后修文档                                                       |
| 命令、斜杠命令、配置字段                                 | `mod --help`、`/help` 与 [AGENTS.md](https://github.com/OPQ741/mod-agent/blob/master/AGENTS.md) §3 | [usage.md](./guide/usage.md) 是带解释的手册，以 `--help` 实际输出为准                        |
| 安全边界、权限规则、审批判定                             | [security.md](./security.md)                                                                       | —                                                                                            |
| 事件类型与载荷                                           | `src/shared/contracts.ts`（讲解见 [data-and-events.md](./concepts/data-and-events.md)）            | `tests/shared/event-contract.test.ts` 双向校验                                               |
| CLI 输出通道、词表、显示项与事件映射                     | [cli-output-spec.md](./development/cli-output-spec.md)                                             | 机器格式以 `renderers/json-renderer.ts`、`stream-json-renderer.ts` 与 `buildJsonResult` 为准 |
| 业界事实、基准与失败模式                                 | [research.md](./research.md)                                                                       | —                                                                                            |

## 评审存档

`docs/audit/` 约定存带日期的归档快照：记录当时的结论与命令写法，后续不回改，也不参与本站构建（`config.ts` 的 `srcExclude: ['audit/**']`）。当前仓库里已没有档案：早先的 ADR 与代码审查已在 `c7c814c` 中移出仓库，两份 2026-12-18 的评审也在 `55e1d9d` 后移出 `master`，都只保留在 git 历史里；正文提到某条架构决策时，以 [architecture.md](./development/architecture.md) §2 的 ADR 表为准。

- [结构债快照（2026-12-18）](https://github.com/OPQ741/mod-agent/blob/7f10608/docs/audit/REVIEW_2026-12-18_STRUCTURE_DEBT.md)：原 `codebase-map` 的结构债章节，含覆盖率 ratchet 过程与当时的数字（已不在 master，链接指向删除前提交）
- [已关闭阶段（2026-12-18）](https://github.com/OPQ741/mod-agent/blob/7f10608/docs/audit/ROADMAP_2026-12-18_CLOSED_PHASES.md)：Phase 0–8 的实现史、建议开发顺序与沙箱证据的实跑记录（同上）

引用其中任何数字前，先核对文件头的归档日期；历史页里出现的 `npm run` 是存档写法，当前命令面以 [AGENTS.md](https://github.com/OPQ741/mod-agent/blob/master/AGENTS.md) 与 [repo-map.md](./development/repo-map.md) 为准。
