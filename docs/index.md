# mod-agent

mod-agent 是一个基于 TypeScript + Node.js 的 AI Coding Agent CLI。它读取仓库代码和项目约定，根据任务执行分析、计划、文件修改与验证，并提供 diff 供开发者审阅。

当前代码审查记录见 [审计报告（GitHub）](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/CURRENT_REVIEW_2026-12-01.md)；`docs/audit/` 中较早的报告已标注审计基线，引用其中结论前请先核对日期和适用范围。想知道 `src/` 每个目录放什么、真实依赖怎么走、哪里还欠账，看 [codebase-map.md](./codebase-map.md)；想知道根配置文件、脚本、workflow 各自负责什么，看 [repo-map.md](./repo-map.md)。

> 项目处于持续开发阶段。`src/` 和 `tests/` 反映当前实现；`docs/` 同时包含架构决策、目标设计和开发说明。文档中的规划能力不代表已经上线。描述当前行为时，以源码和测试为准；实现发生变化时，同步更新对应文档。

> **文档分两层。** 本站（`docs/*.md`）是随代码同步维护的正文；`docs/audit/` 是仓库档案——带日期的 ADR、架构评审、安全与测试审计，记录的是**当时**的结论，不随代码回改。档案不参与本站构建，正文里引用它们一律指向 GitHub。

## 先从这里开始

第一次阅读时，按下面的顺序了解项目；查具体实现时，再从专题文档进入。

1. 读 [overview.md](./overview.md)，了解产品边界、任务模式和 MVP。
2. 读 [usage.md](./usage.md)，用一个完整任务理解计划、审批、验证与交付会怎样发生。
3. 读 [architecture.md](./architecture.md) 和 [development-guide.md](./development-guide.md)，决定模块边界与第一批代码的实现顺序。
4. 遇到具体问题时，再按下表进入安全、工具、上下文或验证专题。

## 设计目标

在持久隔离的工作区里接收自然语言需求或 issue，自主完成仓库探索、多文件修改、测试验证与自我修正，最终产出可审查的分支 diff。它是一个**人在环上（human-in-the-loop）**的委托执行系统，而不是完全无人值守的"AI 软件工程师"：人负责需求决策与最终审查，Agent 负责探索、实现、验证与迭代。

需要覆盖的能力：多模型统一接入、结构化工具调用、MCP 扩展、Hook 生命周期、上下文压缩、长期记忆与项目级指令注入、运行时 Checkpoint（长任务中断可恢复）、Git Worktree 任务隔离。

## 一次任务是怎么跑完的

先建立整体印象，再进入细节。一次典型任务分六个阶段，每个阶段都有对应的设计文档：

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

中间的 ④↔⑤ 可以反复执行：验证失败后，Agent 根据日志回到修改阶段。这个循环必须有轮次与成本上限（见 [agent-loop.md](./agent-loop.md)）。最终是否接受 diff 仍由人决定。

## 技术栈

下表只列当前实现在用的；每一项为什么这样判、什么条件下重判、怎么验收，见 [tech-stack.md](./tech-stack.md)。

| 层次          | 当前实现                                | 说明                                                            |
| ------------- | --------------------------------------- | --------------------------------------------------------------- |
| 语言 / 运行时 | TypeScript + Node.js 22.12+             | ESM；SQLite 用 Node 内置 `node:sqlite`                          |
| CLI           | Commander + Chalk                       | 命令解析、REPL、流式输出和审批交互                              |
| 数据校验      | Zod                                     | 校验工具入参、任务计划和配置                                    |
| 本地存储      | `node:sqlite` / 内存 Store              | 任务、消息、事件、检查点和审批记录                              |
| LLM 接入      | Model Gateway                           | Anthropic Messages API 和 OpenAI-compatible Provider            |
| 协议扩展      | 内部 MCP Client                         | 支持 stdio 与 Streamable HTTP；不是通过官方 TypeScript SDK 接入 |
| 命令执行      | 受限子进程；可选 Docker                 | Docker 沙箱需显式启用；未启用时不提供文件系统和网络隔离         |
| 代码检索      | 文件遍历、文本搜索、TypeScript 符号工具 | 词法搜索与符号查询分开处理                                      |
| 工作区隔离    | Git Worktree（可选）                    | 默认不创建 Worktree；当前支持创建、查看和清理，不自动合并       |

> 远期方向（MVP 不做）：把单 CLI 扩展为 Web 控制台 + BFF + PostgreSQL + 队列的团队平台（多租户、RBAC、PR/Issue 集成）。相关设计见 `roadmap.md` Phase 5。

## 文档导航

按"为什么 → 是什么 → 怎么做"组织：

| 文档                                                               | 回答的问题                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| [overview.md](./overview.md)                                       | 目标与边界、设计原则、任务模式、MVP 做 / 不做                                              |
| [usage.md](./usage.md)                                             | 使用者视角：命令怎么敲、四种模式怎么切、审批与回滚怎么看（当前的使用体验规格）             |
| [project-memory.md](./project-memory.md)                           | 项目记忆：`.mod/MEMORY.md` 怎么写、装进提示词的哪一层、为什么它不授予权限                  |
| [research.md](./research.md)                                       | 领域调研：主流产品、评测基准、架构范式、失败模式与安全实证                                 |
| [coding-agents.md](./coding-agents.md)                             | Coding Agent 全景图鉴：63 个产品 / 框架 / 协议的逐一对标画像，以及对 mod-agent 的设计启示  |
| [claude-code-guide.md](./claude-code-guide.md)                     | 对标产品实战教程：Claude Code 今天怎么用、内部发生什么、每一处限制的数值是多少（逐页核实） |
| [architecture.md](./architecture.md)                               | 总体分层、架构决策记录（ADR）、技术选型、仓库实际结构                                      |
| [architecture-layers.md](./architecture-layers.md)                 | 8 层契约：每层能依赖谁、出错返回什么、发不发事件，以及已知借道与未落地能力                 |
| [tech-stack.md](./tech-stack.md)                                   | 技术栈逐项裁决：哪些已在用、哪些不做、哪些有缺口，P0/P1/P2 的验收清单                      |
| [codebase-map.md](./codebase-map.md)                               | 代码库地图：`src/` 每个目录放什么、真实依赖怎么走、结构债在哪                              |
| [repo-map.md](./repo-map.md)                                       | 仓库地图：根配置文件、脚本、workflow、文档集与生成物各自是什么，改它要跑哪些门禁           |
| [agent-loop.md](./agent-loop.md)                                   | Agent Runtime：任务状态机、核心循环、停止/恢复/预算语义                                    |
| [context-engineering.md](./context-engineering.md)                 | 代码库理解、分层检索、上下文装配与压缩、注入防护                                           |
| [system-prompt.md](./system-prompt.md)                             | 系统提示词分层（静态/动态）、提示词写法、规则注入、缓存边界                                |
| [tools-and-extensions.md](./tools-and-extensions.md)               | 工具契约、统一执行结果、延迟加载、并行执行、MCP、Skills、人工审批策略                      |
| [code-editing.md](./code-editing.md)                               | 文件读取与编辑策略、编辑安全校验、Worktree 隔离、用户变更保护、Diff 审核                   |
| [verification-and-multiagent.md](./verification-and-multiagent.md) | 验证流水线、错误分类、Repair Loop、子 Agent 协作模式与隔离                                 |
| [autonomy.md](./autonomy.md)                                       | 自治与续跑：目标追达（/goal）、定时/自排程（/loop）、动作自动批准（Auto Mode）             |
| [dynamic-workflows.md](./dynamic-workflows.md)                     | 动态工作流：确定性脚本编排、pipeline/parallel、结构化返回、三道上限、断点续跑              |
| [agent-teams.md](./agent-teams.md)                                 | Agent 团队：对等组队、共享任务/记忆/产出、跨会话安全（用户权威不转移）                     |
| [background-fleet.md](./background-fleet.md)                       | 后台舰队：脱终端常驻、daemon 监管、子 agent 后台化、commit/push/draft PR 收尾              |
| [security.md](./security.md)                                       | 威胁模型、沙箱基线、权限判定引擎、命令执行层、密钥/网络、安全验收                          |
| [data-and-events.md](./data-and-events.md)                         | EventStream 事件模型、SQLite 持久化、检查点、一致性规则                                    |
| [model-gateway.md](./model-gateway.md)                             | Provider 适配、模型路由、提示词版本管理、结构化输出                                        |
| [observability-evaluation.md](./observability-evaluation.md)       | Trace/指标/日志/成本，以及评测体系与发布门禁                                               |
| [roadmap.md](./roadmap.md)                                         | 分阶段路线（Phase 0–6）、优先开发顺序、MVP 验收清单                                        |
| [development-guide.md](./development-guide.md)                     | 开发者视角：模块依赖顺序、最小可跑循环、各模块自测口径、前人踩过的实现坑                   |
| [references.md](./references.md)                                   | 参考来源汇总                                                                               |
| [testing-guide.md](./testing-guide.md)                             | 自动化测试矩阵、真实模型验收、安全与稳定性测试步骤                                         |

### 从哪篇开始读

不需要从头读到尾；按你的目标选择入口：

| 你是谁                 | 建议先读                                                                                                           | 目的                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| 第一次来、只想快速了解 | [overview.md](./overview.md) → [research.md](./research.md) 前两节                                                 | 5 分钟知道它做什么、不做什么                    |
| 想知道将来怎么用       | [usage.md](./usage.md) → [overview.md](./overview.md)                                                              | 看命令、模式与审批交互长什么样                  |
| 要参与开发             | [architecture.md](./architecture.md) → [development-guide.md](./development-guide.md) → [roadmap.md](./roadmap.md) | 先看分层，再看怎么动手与开发顺序                |
| 想判断设计靠不靠谱     | [research.md](./research.md) → [security.md](./security.md) → [coding-agents.md](./coding-agents.md)               | 看业界事实依据、安全边界与对标图鉴              |
| 想吃透对标产品         | [claude-code-guide.md](./claude-code-guide.md) → 它每节末指回的机制专题                                            | 先看清它怎么做对的，再定我们怎么做              |
| 想系统测试与验收       | [testing-guide.md](./testing-guide.md)                                                                             | 按自动化、离线 eval、真实模型和压力测试逐层验证 |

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

先明确要做什么，再了解业界做法和本项目分层；其余专题是主干的展开，开发路线收在 roadmap。

## 评审存档

`docs/audit/` 里是带日期的决策与评审快照：3 份 ADR、3 份代码审查、架构 / 安全 / 测试覆盖 / 功能缺口评审各 1 份，以及 GitHub 工程配置评审。它们记录**当时的结论和当时的命令写法**，后续不回改，所以只作为仓库档案保存在 GitHub 上，不参与本站构建。

- [audit/ 目录总览](https://github.com/OPQ741/mod-agent/tree/master/docs/audit)
- [最近一次代码审查（2026-12-01）](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/CURRENT_REVIEW_2026-12-01.md)
- [技术选型 ADR（2026-12-10）](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-10_TECH_SELECTION.md) ／ [扩展面 ADR（2026-12-11）](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md) ／ [沙箱容器复用 ADR（2026-12-12）](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-12_SANDBOX_CONTAINER_REUSE.md)

引用其中任何数字前，先核对文件头的基线日期；历史页里出现的 `npm run` 是存档写法，当前命令面以 [AGENTS.md](https://github.com/OPQ741/mod-agent/blob/master/AGENTS.md) 与 [repo-map.md](./repo-map.md) 为准。

## 设计原则（速览）

1. **单 Agent 闭环优先**：一个 ReAct 主循环 + 受控子任务派生，不做对等多 Agent 编排。
2. **接口即能力（ACI）**：工具输入输出契约与模型能力同等重要，输出结构化、无歧义、带裁剪。
3. **验证驱动**：生成廉价、验证昂贵，任何修改都要跑测试 / lint / 类型检查，不信模型自述成功。
4. **上下文是缓存**：按需检索、临近上限压缩、记忆外置，对抗 context rot。
5. **权限先于执行**：工具和命令必须经过独立策略判定；沙箱是否启用及其隔离范围要明确展示，不能把受限子进程称为完整隔离。
6. **状态外置可恢复**：任务状态、失败历史、检查点持久化，长任务可从中断点恢复。

详见 [overview.md](./overview.md)。
