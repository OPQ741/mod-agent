# Architecture · 总体架构

> 本文说明模块职责和依赖关系：任务由哪个模块推进，策略在哪里判定，状态与事件如何持久化。具体机制见对应专题文档。

> 下图按“关注点”分组，不是目录清单。层的编号与目录映射只有一套口径，在 [architecture-layers.md §1.1](./architecture-layers.md#_1-1-映射) 的八层表里，本文不另立编号。Runtime 推进任务；Policy、Store 与日志横向约束并记录整个过程；其余模块围绕它提供计划、上下文、模型与执行能力。

## 阅读方式

开始实现前，先读“组件职责边界”与“模块边界约束”，再按 [development-guide.md](./development-guide.md) 的顺序落地。ADR 记录当前架构决策；需要调整时，应说明原因并同步更新相关文档。

## 1. 分层架构

```mermaid
flowchart TD
    subgraph I["交互"]
        U1["命令与子命令<br/>Commander"]
        U2["流式渲染 / 工具状态 / 审批确认<br/>自研 ANSI 布局 + Chalk"]
        U3["计划确认 · Diff 审阅 · 阻塞澄清"]
    end
    subgraph O["编排"]
        P1["需求澄清与意图理解"]
        P2["计划状态 ExecutionPlan<br/>含修订与步骤 status"]
        P3["预算 / 停止条件 / 检查点"]
    end
    subgraph C["循环"]
        A1["ReAct 主循环<br/>唯一的动力源"]
        A2["失败回喂与有限重试"]
        A3["验证通过后交付"]
    end
    subgraph T["能力"]
        T0["模型网关<br/>provider 适配 / 流式 / 重试"]
        T1["文件读写 / 精确编辑"]
        T2["受控命令与测试"]
        T3["词法检索 + TS 符号 + 影响分析"]
        T4["MCP 外部工具 · Skills"]
    end
    subgraph X["上下文"]
        M1["上下文预算装配"]
        M2["裁剪与压缩"]
        M3["项目规则 AGENTS.md / 项目记忆"]
        M4["子任务上下文隔离"]
    end
    subgraph B["边界"]
        S1["沙箱：受限子进程 / Docker"]
        S2["策略引擎与审批分级"]
        S3["密钥与注入防护"]
        S4["事件日志 / 持久化 / 观测"]
    end
    I --> O --> C
    C --> T
    T --> B
    C --> X
    X --> B
```

这些块是**关注点**，不是目录。与八层的对应关系：交互 = L1；编排 + 循环 = L2（`runtime/`）；能力 = L3 + L4（`model`、`tools` 等）；上下文 = L5（`context`）；边界 = L6 + L7 + L8（`policy` / `sandbox` / `worktree`、`store`、`observability` / `validation`）。要精确到“哪个目录属于哪一层”，看 [architecture-layers.md §1.1](./architecture-layers.md#_1-1-映射)，本文不重复那张表。

- 交互：终端上的三件事——任务输入、进度与审批展示、最终 diff 审阅；
- 编排：把需求拆成步骤，在执行中修订计划、卡预算、落检查点；
- 循环：全系统唯一的动力源，只负责“问模型 → 过权限关 → 执行工具 → 回灌结果”；
- 能力：模型网关、工具与检索，都是被循环调用的表面，彼此可并行演进；
- 上下文：决定模型每一轮看到什么，长时程 coding 的成败主要在这里；
- 边界：沙箱、权限、密钥、事件与持久化属横切约束，不归属任何业务模块。

一次请求从输入到交付大致经过这条路径：

```mermaid
flowchart LR
    U["你在终端输入需求"] --> P["产出计划（ExecutionPlan）"]
    P --> Loop["ReAct 主循环"]
    Loop --> Tool["受控工具 / 命令"]
    Tool --> SB["沙箱里执行"]
    SB --> Val["测试 / lint 回灌"]
    Val -->|失败| Loop
    Val -->|通过| Out["draft diff 等人审"]
```

主循环会在“工具执行 → 隔离环境 → 验证”之间有限次迭代，直到检查通过、达到预算或需要人工处理。事件日志记录每一步，供恢复、审计和排障使用。

## 2. 设计原则与架构决策（ADR）

### 2.1 设计原则

设计阶段定下的取舍，现已由下面的 ADR 与专题文档固化；两者表述冲突时，以 ADR 为准。

1. **单 Agent 闭环优先**：一个 ReAct 主循环加受控子任务派生，不做对等多 Agent 编排；只有评测证明子 Agent 有独立收益时才引入（ADR-1）。
2. **模型只做推断与选择**：状态机、权限、审批、幂等、超时与持久化由业务层负责（ADR-5、ADR-8）。
3. **接口即能力（ACI）**：工具接口按 LLM 的使用方式设计——输出裁剪、报错带修复提示（ADR-3）。
4. **验证驱动**：以仓库自带的类型检查 / lint / 测试为 ground truth，不额外叠加 LLM 批评家，也不采信模型自述的"已修复"。
5. **上下文当缓存管理**：按需检索、临近上限压缩、记忆外置，对抗 context rot（[context-engineering.md](../concepts/context-engineering.md)）。
6. **计划先确认、diff 不自动合入**：在 checkpoint 与 blocker 处暂停等人（[agent-loop.md](../concepts/agent-loop.md)）。
7. **隔离边界要明说**：命令默认在受限子进程里执行，Docker 沙箱需显式启用；未启用时不宣称文件系统与网络隔离（[security.md §3](../security.md)）。
8. **配置而非硬编码**：模型、权限、工具、MCP 都经分层配置管理（ADR-9）。
9. **先证明单任务闭环**：再评估向量检索、多 Agent、浏览器自动化等更高阶能力（ADR-7、[roadmap.md](../roadmap.md)）。

### 2.2 架构决策记录（ADR）

| #      | 决策                                                                                      | 理由                                                                                                                              |
| ------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| ADR-1  | 单 Agent 主循环 + 受控子任务派生，不做对等 Multi-Agent 编排                               | 单循环更容易解释、恢复和控制成本；先证明单任务闭环，再评估长期协作是否值得引入                                                    |
| ADR-2  | 任务状态、检查点与追加式事件记录分别持久化                                                | 状态用于调度，检查点用于恢复，事件用于追溯；三者可关联，但不能混成一个“唯一事实源”                                                |
| ADR-3  | 结构化专用工具为主、通用 Shell 为辅                                                       | 结构化工具返回确定性输出；Shell 只保留给构建 / 测试 / 安装                                                                        |
| ADR-4  | 混合检索（词法 + 符号 + 关系），不纯靠向量 RAG                                            | 编码任务锚定精确标识符，纯语义召回不足                                                                                            |
| ADR-5  | 任务状态外置持久化（TaskState + Checkpoint）                                              | 对抗目标漂移，压缩 / 重启后不丢失原始目标与约束                                                                                   |
| ADR-6  | LLM 网关统一封装（多模型路由 / 缓存 / 限流 / 重试）                                       | 隔离 provider 差异，成本与质量的关键杠杆                                                                                          |
| ADR-7  | CLI-first（Commander + 原生 ANSI + SQLite），不先做 Web 平台                              | 纵向闭环最快；Web/BFF/PostgreSQL 留到团队阶段                                                                                     |
| ADR-8  | 工具经 Zod schema 校验入参、Policy 层独立判定权限                                         | 权限判定不依赖模型自然语言自述，安全可独立测试                                                                                    |
| ADR-9  | 分层配置合并语义按键类型区分：数组取并集、标量按最 specific 层替换                        | 与 Claude Code 一致（`permissions.allow` 数组跨层合并、`model` 标量取最高层），避免"更具体的规则赢"这类直觉写错方向               |
| ADR-10 | CLI 与 Agent SDK 共用同一 runtime 内核，两前端只是入参/输出适配                           | 防止同一 loop 因入口不同行为漂移；SDK 用 `query()` 起子进程复用 CLI 的事件流、权限、hooks、MCP 加载                               |
| ADR-11 | 辅助模型（advisor / evaluator / classifier）在 Model Gateway 层统一封装，不散在各模块自造 | 三种角色本质都是"独立裁判 + 主模型 prompt cache 复用"，一处封装三处受益；见 [model-gateway.md §2.3](../concepts/model-gateway.md) |

下面补充几条容易被误解的 ADR；表中的决策与理由仍是权威定义：

- **ADR-1**：默认只保留一个能写入的主循环。子任务只有在输入、输出和责任边界明确时才创建，避免并行修改产生不一致。
- **ADR-2**：状态告诉调度器任务现在在哪一步；检查点保存可恢复的执行现场；事件保留发生过什么。三者同事务更新并相互关联，避免界面与持久化记录不一致。
- **ADR-3**：优先提供结构化工具，例如读取文件或精确编辑。Shell 保留给构建、测试、安装等难以固定为单一工具形状的任务。
- **ADR-8**：动作是否允许由独立的 Policy 层判断，模型在文本中承诺会谨慎执行不作数。

比如，agent 想执行 `rm -rf node_modules`，Policy 层按风险标签判定这是高风险命令，先弹出确认；你点了同意，它才在沙箱里执行，并把这一步写进事件日志。

### 2.3 关键 ADR 的业界依据（2026-08 核实）

| ADR                               | 业界实证来源（已 fetch）                                                                                                                                                                                                                                                             | 要点                                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-1 单主循环 + 受控委托         | OpenAI Agents SDK：极小原语 `Agent` + `Handoffs / Agents-as-tools`（https://openai.github.io/openai-agents-python/ ）；A2A 明确「不是子代理 / 工具调用协议」（https://a2a-protocol.org/latest/ ）                                                                                    | 委托是「主 agent 调子工具 / 把会话交给另一 agent」两个明确语义，二者不可混用；内部编排不引入 A2A，A2A 留作未来对外扩展点                                                                                |
| ADR-2 事件、状态与检查点分工      | OpenHands SDK：events 是一等公民，conversation / workspace / events 由 SDK 显式拥有（https://github.com/OpenHands/software-agent-sdk ）                                                                                                                                              | 追加事件适合回放与审计；任务状态、会话历史和检查点仍要承担各自职责                                                                                                                                      |
| ADR-8 Policy 独立判定             | MCP 规范：协议不 enforce 安全，「Tools represent arbitrary code execution」，consent / 授权流必须实现者自己做（https://modelcontextprotocol.io/specification/ ）                                                                                                                     | 权限判定天然不能信任工具描述 / 模型自述，必须框架层独立                                                                                                                                                 |
| 沙箱 / 运行时抽象                 | OpenAI Agents SDK SandboxAgent：manifest 声明工作区 + 沙箱后端可切换（本地 Unix / Docker）+ 会话可恢复（https://openai.github.io/openai-agents-python/ ）；OpenHands：内核（Agent Server）与界面（Canvas）分离，控制端可连多后端（https://github.com/OpenHands/software-agent-sdk ） | 单进程 CLI 也先把「执行内核」与「交互界面」用清晰边界隔开，未来加远程 agent / 云端长任务不改内核                                                                                                        |
| ADR-9 分层合并语义                | Claude Code `settings-reference` 245 键：数组类（`permissions.allow`/`claudeMdExcludes`/`mcpServers`）跨层取并集，标量类（`model`/`defaultMode`）取最 specific 层，`permissions.deny` 全局优先且不可被任何 allow 翻案（https://code.claude.com/docs/en/settings ）                   | 分层配置的核心决策，不写清 = policy 合并一定写错方向；见 [security.md §4.1](../security.md#_4-1-配置优先级与权限规则合并-claude-code-settings-实证-出处-https-code-claude-com-docs-en-settings)         |
| ADR-10 CLI 与 SDK 同内核          | Claude Code Agent SDK 通过 `query()` 起子进程复用同一 CLI 内核，hooks / MCP / skills / plugins / permission 全部按 CLI 契约加载（https://code.claude.com/docs/en/agent-sdk/overview ）                                                                                               | 同一份规则在两入口下语义一致，避免 SDK 用户与 CLI 用户行为漂移                                                                                                                                          |
| 沙箱只覆盖 Bash，不覆盖工具执行层 | Claude Code 官方"沙箱不覆盖清单"：内置 Read/Edit/Write/WebFetch/WebSearch 走权限规则、hooks/本地 MCP/statusline 在沙箱外执行（https://code.claude.com/docs/en/sandboxing ）                                                                                                          | 沙箱覆盖率必须显式声明；mod-agent 的工具执行层必须独立受策略引擎约束，见 [security.md §3.3](../security.md#_3-3-沙箱不覆盖清单-claude-code-v2-1-300-实证-出处-https-code-claude-com-docs-en-sandboxing) |

### 2.4 协议层边界（MCP / A2A / ACP / AGENTS.md / Skills）

2026 年这一层已经基本定型，四个协议各管一段、互补而不竞争。分清谁管什么，能避免把一个协议硬塞进它不该管的场景：

| 协议 / 规范      | 解决谁和谁的通信            | mod-agent 的角色                                                                                                                                        |
| ---------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP**          | agent ↔ 工具 / 数据         | 作为 Host 消费工具（[tools-and-extensions.md §1](../concepts/tools-and-extensions.md#_1-工具分层)）                                                     |
| **A2A**          | agent ↔ 外部 agent          | 未来可被发现 / 可调用的 remote agent（可选）；不用于内部编排                                                                                            |
| **ACP**          | agent ↔ 编辑器客户端        | 未来被 Zed 等编辑器当作外部 agent 挂入（可选）                                                                                                          |
| **AGENTS.md**    | 项目 ↔ 任何 coding agent    | 仓库根放一份给所有 agent 读（[data-and-events.md §4.1](../concepts/data-and-events.md#_4-1-为什么直接采用-agents-md-开放标准实证)）                     |
| **Agent Skills** | 人 ↔ 任何 agent（流程复用） | 技能目录 + `SKILL.md`，跨工具可移植（[tools-and-extensions.md §6.0](../concepts/tools-and-extensions.md#_6-0-agent-skills-已是一个开放标准-2026-核实)） |

```mermaid
flowchart TB
    P["项目仓库"] -->|"AGENTS.md<br/>告诉 agent 本仓库的规矩"| AG["mod-agent"]
    AG -->|"MCP<br/>接外部工具/数据"| T["工具与数据源"]
    AG -->|"A2A（可选，未来）<br/>连外部 agent"| OA["别的 agent"]
    ED["编辑器（Zed 等）"] -->|"ACP<br/>把 CLI agent 挂进编辑器"| AG
    SK["SKILL.md 技能目录"] -->|"Agent Skills<br/>跨工具可移植的流程"| AG
    style AG fill:#7c5cfc,color:#fff
```

紫色那个是我们的位置，其余四个是外部定义的开放标准。规则读取、Skills 与 MCP（stdio / Streamable HTTP）都已落地；ACP 与 A2A 仍由真实的编辑器或跨 Agent 需求驱动，不为“兼容性”抢跑。

边界原则：日常默认只做 MCP；A2A 官方明确"不是框架、不是子代理协议"，内部多步 / 子任务编排用单主循环 + 子工具委托（ADR-1），不在主线里把 A2A 当工具调用协议用（出处：https://a2a-protocol.org/latest/ ）。

两个影响选型的近期变化（2026）：

1. MCP 治理归属变更：Anthropic 已于 2025-12-09 将 MCP 捐给 Linux 基金会旗下的 Agentic AI Foundation（AAIF），创始成员含 AWS、Anthropic、Block、Bloomberg、Cloudflare、Google、Microsoft、OpenAI；基金会明确不干预技术方向，日常仍走 SEP 流程。MCP 由基金会治理，长期协议废弃风险下降。
2. MCP 现行规范是 2026-07-28（替代 2025-11-25），握手与会话已移除、改无状态内核。这是自发布以来最大的一次改版，实现细节见 [tools-and-extensions.md §1.2](../concepts/tools-and-extensions.md#_1-2-2026-07-28-规范改了什么-必读-影响所有-mcp-代码)。

## 3. 组件职责边界

| 组件               | 职责                                                                                                                                               | 不应承担                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| CLI / TUI          | 命令解析、流式渲染、Diff 展示、审批交互                                                                                                            | 不持有模型密钥、不直接执行任意命令                            |
| Agent Runtime      | 驱动主循环、状态转换、停止条件、预算控制                                                                                                           | 不把未校验的模型文本直接喂 shell                              |
| Planner            | 需求归一化、计划生成、动态重规划                                                                                                                   | 不在阻塞性澄清未解决前进入执行                                |
| Context Builder    | 聚合规则、文件、符号、搜索结果、Git 状态                                                                                                           | 不把整个仓库无差别塞进上下文                                  |
| Tool Registry      | 工具 Schema、风险标签、超时、幂等属性                                                                                                              | 不允许模型绕过 Policy 直连实现函数                            |
| Tool Policy        | 风险判定、审批分级、注入检测                                                                                                                       | 不依赖模型输出来决定授权                                      |
| Sandbox / Worktree | 隔离工作区、命令生命周期、资源限制                                                                                                                 | 不假设 Docker 能抵御所有宿主机风险                            |
| Validation Runner  | 类型检查 / lint / 测试 / 构建，结果归一化                                                                                                          | 不根据模型口头声明伪造通过结果                                |
| Persistence        | 任务、事件、检查点、审批、工具调用持久化                                                                                                           | 不把内存队列当唯一事实来源                                    |
| Session Manager    | 会话命名、fork / branch / resume / export，管理 transcript 与 worktree 的绑定                                                                      | 不接管工具执行、不判定权限                                    |
| Model Gateway      | Provider 适配、路由、用量统计、结构化输出校验                                                                                                      | 不与任务持久化耦合成一个大类                                  |
| Plugin Bundle      | 声明式 bundle（技能目录 + MCP server）的发现、校验与合并（`src/plugins/`，详见 [tools-and-extensions.md §7](../concepts/tools-and-extensions.md)） | 不加载进程内代码、不越 Policy 授权、不静默覆盖用户的 MCP 配置 |

> 上表是职责边界（目标态）。已落地与否见 §5：`Planner` 没有，也不再计划独立实现（计划是 `ExecutionPlan` 的状态，见 [ADR 2026-12-11](https://github.com/OPQ741/mod-agent/blob/51071b0/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md) 决策 1）；`Plugin Loader` 收敛成 bundle（决策 2），不做函数级 mod；`Session Manager` 只是 `cli/session.ts` 的一次会话组装（不做 fork / branch / export）。

## 4. 技术选型

选型表不在这里复述：每一项“用的是什么、为什么这样判、什么条件下重判、怎么验收”只在 [tech-stack.md](../reference/tech-stack.md) 维护。这里只留三条约束了架构形状的事实：

- 运行时依赖只有 `commander`、`chalk`、`ink`、`react`、`typescript`、`zod` 六项（`package.json`），其中 `ink` / `react` 仅用于全屏 TUI，其余能力走 Node 内置模块或自研；
- 本地持久化用 `node:sqlite`（Node 22.5+ 内置），不引原生模块，也不在 CLI 阶段上 PostgreSQL；
- 沙箱默认是受限子进程，Docker 需显式启用；未启用时不宣称文件系统与网络隔离（基线见 [security.md](../security.md) §3）。

> 框架取舍：先实现清晰的领域状态机与轻量 Agent Loop，再按需评估 Agents SDK / LangGraph.js。无论是否引入图框架，任务状态、权限与业务审计都要留在本系统手里。

## 5. 代码仓库结构

`src/` 的目录清单、每个目录的职责、行数与真实依赖边只在 [codebase-map.md](./codebase-map.md) §3 维护；仓库根配置、脚本与 workflow 见 [repo-map.md](./repo-map.md)。本文不复述目录树，只讲两件架构层的事：设计与实现的差异，以及模块边界约束。

### 设计稿里有、代码里没有（以及 2026-12-11 补齐的部分）

早期设计稿里的 `planner/`、`tui/`、`plugins/`、`infra/`、`.agent/` 与现在的实现对应关系如下：

- **`planner/`**：仍然没有独立规划器或重规划器，以后也不建。计划能力是 `tools/builtin/plan.ts`（`enter_plan_mode` / `exit_plan_mode`）加 runtime 的 plan 模式判定；`ExecutionPlan` 的步骤带 `status`，`exit_plan_mode` 在已有计划时即为修订（发 `task.plan_updated`），计划和执行共用同一个对象，不需要额外的规划器进程。决策与边界见 [ADR 2026-12-11 决策 1](https://github.com/OPQ741/mod-agent/blob/51071b0/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md)。
- **`tui/`**：TUI 拆在 `cli/ui/tui/`：全屏与 `--scrollback` 滚动历史两种界面都走 React Ink（`fullscreen/io.ts` 实现全屏 `TuiIo`，`scrollback/index.tsx` 用 `<Static>` 写已提交历史 + 动态区实现滚动 `TuiIo`，两者共用 `terminal.ts` 的 `TerminalOutput` / raw mode 判断；`fullscreen/model.ts` 纯函数视图模型，`fullscreen/components/` 下 7 个组件只负责排版，`input/line-editor.ts` / `input/keys.ts` 管输入），`tui/index.ts` 只保留稳定导出面，共享类型与摘要格式在 `tui/shared.ts`；`ui/shared/` 放颜色/主题/符号/宽度与能力探测，`ui/output/` 放行式输出与投影。两种界面共用同一个 `TuiIo` 契约与视图模型，避免再出现各写一套文案。
- **`plugins/`**：有声明式 bundle（`src/plugins/manifest.ts` + `discovery.ts`），但只扩展两类东西——技能目录与 MCP server。没有 Plugin Loader、没有命令型 hook、没有函数级 mod：Node 的 `vm` 不是安全边界，进程内加载第三方代码等于把权限模型交出去。bundle 的 MCP server 只能补空，settings 里的同名 server 永远优先。
- **`infra/`、`Dockerfile`**：现在有 `infra/docker/Dockerfile`（沙箱运行时镜像：node + git + ripgrep + 编译工具链）与 `.github/workflows/docker-image.yml`（tag 触发、构建推 GHCR、推完 smoke test）。镜像不随 CLI 发布：CLI 走 npm，容器里跑的是被调起的项目命令；默认后端仍是受限子进程，Docker 要显式启用并在 `settings.sandbox.image` 指定镜像。
- **`.agent/skills/`**：实际约定是 `.mod/skills/<name>/SKILL.md`，整个 `.mod/` 被 gitignore 这是有意为之：克隆一个陌生仓库不该让它的技能正文直接成为你的指令集。共享技能走多根：`project` > `~/.mod/skills` > `MOD_AGENT_SKILLS_DIR` > `plugin:<name>`，同名按优先级先到先得，并用正文 sha256 指纹区分"同一份内容"与"被影子覆盖"（后者留告警）。

模块边界约束（由 `scripts/eslint/boundaries.mjs` 在 CI 里检查）：

- `runtime` 不直接 `import fs` / `child_process` / 模型厂商 SDK，一律通过接口注入；
- `node:fs` 在 `runtime` 里只有两处显式例外：`loop/artifacts.ts` 与 `runtime.ts`，其余 runtime 文件新增读盘会直接报错；
- `policy` 不依赖模型输出的自然语言来决定授权；
- `sandbox/command` 不知道 Agent 的提示词，只执行收到且通过策略的结构化请求；
- `context` 返回的每个证据片段都带来源、路径、行范围、hash；
- `store` 通过事务同时做状态转换与事件追加；
- Provider SDK、MCP SDK 版本在锁文件中固定，升级时跑契约与安全回归；自研 MCP 客户端不依赖官方 SDK，但**测试**里有官方 SDK 对端（`tests/mcp/mcp-conformance.test.ts`），协议漂移会先在那里变红。
