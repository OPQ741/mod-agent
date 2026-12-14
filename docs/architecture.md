# Architecture · 总体架构

> 本文说明模块职责和依赖关系：任务由哪个模块推进，策略在哪里判定，状态与事件如何持久化。具体机制见对应专题文档。

> 这里的“六层”说的是职责，不是将来必须创建六个目录。Runtime 推进任务；Policy、Store 与日志横向约束并记录整个过程；其余模块围绕它提供计划、上下文、模型与执行能力。

## 阅读方式

开始实现前，先阅读“组件职责边界”和“建议代码仓库结构”，再按 [development-guide.md](./development-guide.md) 的顺序落地。ADR 记录当前架构决策；需要调整时，应说明原因并同步更新相关文档。

## 1. 分层架构

```mermaid
flowchart TD
    subgraph L1["用户交互层（CLI / TUI）"]
        U1["命令与子命令<br/>Commander"]
        U2["流式渲染 / 工具状态 / 权限确认<br/>自研 ANSI 布局 + Chalk"]
        U3["计划确认 · Diff 审阅 · 阻塞澄清"]
    end
    subgraph L2["编排与规划层"]
        P1["需求澄清与意图理解"]
        P2["Planner 任务分解"]
        P3["Replan 动态重规划"]
    end
    subgraph L3["Agent 核心循环层"]
        A1["ReAct 主循环"]
        A2["Reflexion 失败反思"]
        A3["Evaluator-Optimizer 测试回灌"]
    end
    subgraph L4["工具与执行层"]
        T1["文件读写 / 编辑 / LSP"]
        T2["受控 Shell 命令"]
        T3["代码检索 repo map + RAG"]
        T4["MCP 外接工具"]
    end
    subgraph L5["上下文与记忆层"]
        M1["上下文预算装配"]
        M2["Compaction 压缩"]
        M3["项目记忆 AGENTS.md / NOTES.md"]
        M4["长期记忆与子代理上下文隔离"]
    end
    subgraph L6["安全与基础设施层"]
        S1["沙箱运行时 Docker / 受限子进程"]
        S2["权限策略引擎与审批分级"]
        S3["密钥管理与注入检测"]
        S4["EventStream 事件日志与可观测性"]
    end
    L1 --> L2 --> L3
    L3 --> L4
    L4 --> L6
    L3 --> L5
    L5 --> L6
```

各层的职责如下：

- **L1** 对接终端三种交互：任务输入、进度与审批展示、最终 diff 审阅；
- **L2** 负责想清楚做哪几步，并在执行中动态重规划；
- **L3** 是自由 ReAct 主循环，叠加 Reflexion 与 evaluator-optimizer 两个固化子流程；
- **L4** 是被 ACI 反向定制过的工具表面（输出裁剪、结构化报错）；
- **L5** 单独成一层：长时程 coding 的成败主要由上下文工程决定；
- **L6** 是横切关注点：沙箱、权限、密钥、事件日志贯穿所有下层，不是某模块私有职责。

一次请求从输入到交付大致经过这条路径：

```mermaid
flowchart LR
    U["你在终端输入需求"] --> P["Planner 拆任务"]
    P --> Loop["ReAct 主循环"]
    Loop --> Tool["受控工具 / 命令"]
    Tool --> SB["沙箱里执行"]
    SB --> Val["测试 / lint 回灌"]
    Val -->|失败| Loop
    Val -->|通过| Out["draft diff 等人审"]
```

主循环会在“工具执行 → 隔离环境 → 验证”之间有限次迭代，直到检查通过、达到预算或需要人工处理。事件日志记录每一步，供恢复、审计和排障使用。

## 2. 架构决策记录（ADR）

| #      | 决策                                                                                      | 理由                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| ADR-1  | 单 Agent 主循环 + 受控子任务派生，不做对等 Multi-Agent 编排                               | 单循环更容易解释、恢复和控制成本；先证明单任务闭环，再评估长期协作是否值得引入                                          |
| ADR-2  | 任务状态、检查点与追加式事件记录分别持久化                                                | 状态用于调度，检查点用于恢复，事件用于追溯；三者可关联，但不能混成一个“唯一事实源”                                      |
| ADR-3  | 结构化专用工具为主、通用 Shell 为辅                                                       | 结构化工具返回确定性输出；Shell 只保留给构建 / 测试 / 安装                                                              |
| ADR-4  | 混合检索（词法 + 符号 + 关系），不纯靠向量 RAG                                            | 编码任务锚定精确标识符，纯语义召回不足                                                                                  |
| ADR-5  | 任务状态外置持久化（TaskState + Checkpoint）                                              | 对抗目标漂移，压缩 / 重启后不丢失原始目标与约束                                                                         |
| ADR-6  | LLM 网关统一封装（多模型路由 / 缓存 / 限流 / 重试）                                       | 隔离 provider 差异，成本与质量的关键杠杆                                                                                |
| ADR-7  | CLI-first（Commander + 原生 ANSI + SQLite），不先做 Web 平台                              | 纵向闭环最快；Web/BFF/PostgreSQL 留到团队阶段                                                                           |
| ADR-8  | 工具经 Zod schema 校验入参、Policy 层独立判定权限                                         | 权限判定不依赖模型自然语言自述，安全可独立测试                                                                          |
| ADR-9  | 分层配置合并语义按键类型区分：数组取并集、标量按最 specific 层替换                        | 与 Claude Code 一致（`permissions.allow` 数组跨层合并、`model` 标量取最高层），避免"更具体的规则赢"这类直觉写错方向     |
| ADR-10 | CLI 与 Agent SDK 共用同一 runtime 内核，两前端只是入参/输出适配                           | 防止同一 loop 因入口不同行为漂移；SDK 用 `query()` 起子进程复用 CLI 的事件流、权限、hooks、MCP 加载                     |
| ADR-11 | 辅助模型（advisor / evaluator / classifier）在 Model Gateway 层统一封装，不散在各模块自造 | 三种角色本质都是"独立裁判 + 主模型 prompt cache 复用"，一处封装三处受益；见 [model-gateway.md §2.3](./model-gateway.md) |

下面补充几条容易被误解的 ADR；表中的决策与理由仍是权威定义：

- **ADR-1**：默认只保留一个能写入的主循环。子任务只有在输入、输出和责任边界明确时才创建，避免并行修改产生不一致。
- **ADR-2**：状态告诉调度器任务现在在哪一步；检查点保存可恢复的执行现场；事件保留发生过什么。三者同事务更新并相互关联，避免界面与持久化记录不一致。
- **ADR-3**：优先提供结构化工具，例如读取文件或精确编辑。Shell 保留给构建、测试、安装等难以固定为单一工具形状的任务。
- **ADR-8**：动作是否允许由独立的 Policy 层判断，而不是由模型在文本中承诺自己会谨慎执行。

比如，agent 想执行 `rm -rf node_modules`，Policy 层按风险标签判定这是高风险命令，先弹出确认；你点了同意，它才在沙箱里执行，并把这一步写进事件日志。

### 2.1 关键 ADR 的业界依据（2026-08 核实）

| ADR                               | 业界实证来源（已 fetch）                                                                                                                                                                                                                                                             | 要点                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ADR-1 单主循环 + 受控委托         | OpenAI Agents SDK：极小原语 `Agent` + `Handoffs / Agents-as-tools`（https://openai.github.io/openai-agents-python/ ）；A2A 明确「不是子代理 / 工具调用协议」（https://a2a-protocol.org/latest/ ）                                                                                    | 委托是「主 agent 调子工具 / 把会话交给另一 agent」两个明确语义，二者不可混用；内部编排不引入 A2A，A2A 留作未来对外扩展点                                                                               |
| ADR-2 事件、状态与检查点分工      | OpenHands SDK：events 是一等公民，conversation / workspace / events 由 SDK 显式拥有（https://github.com/OpenHands/software-agent-sdk ）                                                                                                                                              | 追加事件适合回放与审计；任务状态、会话历史和检查点仍要承担各自职责                                                                                                                                     |
| ADR-8 Policy 独立判定             | MCP 规范：协议不 enforce 安全，「Tools represent arbitrary code execution」，consent / 授权流必须实现者自己做（https://modelcontextprotocol.io/specification/ ）                                                                                                                     | 权限判定天然不能信任工具描述 / 模型自述，必须框架层独立                                                                                                                                                |
| 沙箱 / 运行时抽象                 | OpenAI Agents SDK SandboxAgent：manifest 声明工作区 + 沙箱后端可切换（本地 Unix / Docker）+ 会话可恢复（https://openai.github.io/openai-agents-python/ ）；OpenHands：内核（Agent Server）与界面（Canvas）分离，控制端可连多后端（https://github.com/OpenHands/software-agent-sdk ） | 单进程 CLI 也先把「执行内核」与「交互界面」用清晰边界隔开，未来加远程 agent / 云端长任务不改内核                                                                                                       |
| ADR-9 分层合并语义                | Claude Code `settings-reference` 245 键：数组类（`permissions.allow`/`claudeMdExcludes`/`mcpServers`）跨层取并集，标量类（`model`/`defaultMode`）取最 specific 层，`permissions.deny` 全局优先且不可被任何 allow 翻案（https://code.claude.com/docs/en/settings ）                   | 分层配置的核心决策，不写清 = policy 合并一定写错方向；见 [security.md §4.1](./security.md#_4-1-配置优先级与权限规则合并-claude-code-settings-实证-出处-https-code-claude-com-docs-en-settings)         |
| ADR-10 CLI 与 SDK 同内核          | Claude Code Agent SDK 通过 `query()` 起子进程复用同一 CLI 内核，hooks / MCP / skills / plugins / permission 全部按 CLI 契约加载（https://code.claude.com/docs/en/agent-sdk/overview ）                                                                                               | 同一份规则在两入口下语义一致，避免 SDK 用户与 CLI 用户行为漂移                                                                                                                                         |
| 沙箱只覆盖 Bash，不覆盖工具执行层 | Claude Code 官方"沙箱不覆盖清单"：内置 Read/Edit/Write/WebFetch/WebSearch 走权限规则、hooks/本地 MCP/statusline 在沙箱外执行（https://code.claude.com/docs/en/sandboxing ）                                                                                                          | 沙箱覆盖率必须显式声明；mod-agent 的工具执行层必须独立受策略引擎约束，见 [security.md §3.3](./security.md#_3-3-沙箱不覆盖清单-claude-code-v2-1-300-实证-出处-https-code-claude-com-docs-en-sandboxing) |

### 4.1 协议层边界（MCP / A2A / ACP / AGENTS.md / Skills）

2026 年这一层已经基本定型，四个协议各管一段、互补而不竞争。分清谁管什么，能避免把一个协议硬塞进它不该管的场景：

| 协议 / 规范      | 解决谁和谁的通信            | mod-agent 的角色                                                                                                                              |
| ---------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP**          | agent ↔ 工具 / 数据         | 作为 Host 消费工具（[tools-and-extensions.md §1](./tools-and-extensions.md#_1-工具分层)）                                                     |
| **A2A**          | agent ↔ 外部 agent          | 未来可被发现 / 可调用的 remote agent（可选）；**不是内部编排协议**                                                                            |
| **ACP**          | agent ↔ 编辑器客户端        | 未来被 Zed 等编辑器当作外部 agent 挂入（可选）                                                                                                |
| **AGENTS.md**    | 项目 ↔ 任何 coding agent    | 仓库根放一份给所有 agent 读（[data-and-events.md §4.1](./data-and-events.md#_4-1-为什么直接采用-agents-md-开放标准实证)）                     |
| **Agent Skills** | 人 ↔ 任何 agent（流程复用） | 技能目录 + `SKILL.md`，跨工具可移植（[tools-and-extensions.md §6.0](./tools-and-extensions.md#_6-0-agent-skills-已是一个开放标准-2026-核实)） |

```mermaid
flowchart TB
    P["项目仓库"] -->|"AGENTS.md<br/>告诉 agent 本仓库的规矩"| AG["mod-agent"]
    AG -->|"MCP<br/>接外部工具/数据"| T["工具与数据源"]
    AG -->|"A2A（可选，未来）<br/>连外部 agent"| OA["别的 agent"]
    ED["编辑器（Zed 等）"] -->|"ACP<br/>把 CLI agent 挂进编辑器"| AG
    SK["SKILL.md 技能目录"] -->|"Agent Skills<br/>跨工具可移植的流程"| AG
    style AG fill:#7c5cfc,color:#fff
```

紫色那个是我们的位置，其余四个是外部定义的开放标准。首版先读取仓库规则并提供基础 Skill；内部工具契约稳定后再接 MCP；ACP 与 A2A 由真实的编辑器或跨 Agent 需求驱动，不为“兼容性”抢跑。

边界原则：日常默认只做 MCP；A2A 官方明确"不是框架、不是子代理协议"，内部多步 / 子任务编排用单主循环 + 子工具委托（ADR-1），不在主线里把 A2A 当工具调用协议用（出处：https://a2a-protocol.org/latest/ ）。

两个影响选型的近期变化（2026）：

1. **MCP 治理归属变了**：Anthropic 已于 2025-12-09 将 MCP 捐给 Linux 基金会旗下的 Agentic AI Foundation（AAIF），创始成员含 AWS、Anthropic、Block、Bloomberg、Cloudflare、Google、Microsoft、OpenAI；基金会明确不干预技术方向，日常仍走 SEP 流程。这意味着 MCP 不再是单一厂商的赌注，长期协议废弃风险下降。选型评审再被问到这协议谁说了算，答案是基金会，不是某家厂商。
2. **MCP 现行规范是 2026-07-28**（替代 2025-11-25），握手与会话已移除、改无状态内核。这是自发布以来最大的一次改版，实现细节见 [tools-and-extensions.md §1.2](./tools-and-extensions.md#_1-2-2026-07-28-规范改了什么-必读-影响所有-mcp-代码)。

## 3. 组件职责边界

| 组件               | 职责                                                                                                                                     | 不应承担                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| CLI / TUI          | 命令解析、流式渲染、Diff 展示、审批交互                                                                                                  | 不持有模型密钥、不直接执行任意命令                            |
| Agent Runtime      | 驱动主循环、状态转换、停止条件、预算控制                                                                                                 | 不把未校验的模型文本直接喂 shell                              |
| Planner            | 需求归一化、计划生成、动态重规划                                                                                                         | 不在阻塞性澄清未解决前进入执行                                |
| Context Builder    | 聚合规则、文件、符号、搜索结果、Git 状态                                                                                                 | 不把整个仓库无差别塞进上下文                                  |
| Tool Registry      | 工具 Schema、风险标签、超时、幂等属性                                                                                                    | 不允许模型绕过 Policy 直连实现函数                            |
| Tool Policy        | 风险判定、审批分级、注入检测                                                                                                             | 不依赖模型输出来决定授权                                      |
| Sandbox / Worktree | 隔离工作区、命令生命周期、资源限制                                                                                                       | 不假设 Docker 能抵御所有宿主机风险                            |
| Validation Runner  | 类型检查 / lint / 测试 / 构建，结果归一化                                                                                                | 不根据模型口头声明伪造通过结果                                |
| Persistence        | 任务、事件、检查点、审批、工具调用持久化                                                                                                 | 不把内存队列当唯一事实来源                                    |
| Session Manager    | 会话命名、fork / branch / resume / export，管理 transcript 与 worktree 的绑定                                                            | 不接管工具执行、不判定权限                                    |
| Model Gateway      | Provider 适配、路由、用量统计、结构化输出校验                                                                                            | 不与任务持久化耦合成一个大类                                  |
| Plugin Bundle      | 声明式 bundle（技能目录 + MCP server）的发现、校验与合并（`src/plugins/`，详见 [tools-and-extensions.md §7](./tools-and-extensions.md)） | 不加载进程内代码、不越 Policy 授权、不静默覆盖用户的 MCP 配置 |

> 上表是**职责边界（目标态）**。已落地与否见 §5：`Planner` 没有、也**不再计划**独立的实现（计划是 `ExecutionPlan` 的状态，见 [ADR 2026-12-11](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md) 决策 1）；`Plugin Loader` 收敛成 bundle（决策 2），不做函数级 mod；`Session Manager` 只是 `cli/session.ts` 的一次会话组装（不做 fork / branch / export）。

## 4. 技术选型

表中"MVP 选型"是**代码里的实际选型**（`package.json` 的运行时依赖只有 `commander`、`chalk`、`typescript`、`zod` 四项），"备选 / 升级"才是还没做的方向。每一项为什么这样判、什么条件下重判、怎么验收，记录在 [tech-stack.md](./tech-stack.md)。

| 层次          | MVP 选型                                   | 备选 / 升级            | 理由                                              |
| ------------- | ------------------------------------------ | ---------------------- | ------------------------------------------------- |
| 语言 / 运行时 | TypeScript + Node.js                       | —                      | 流式原生、生态成熟                                |
| CLI 框架      | Commander                                  | —                      | 子命令组合标准方案                                |
| 终端渲染      | 自研 ANSI 布局 + Chalk 着色                | Ink（T-05，暂缓）      | 布局与重绘不引框架；颜色只做 SGR 生成，可统一降级 |
| 数据校验      | Zod                                        | TypeBox                | 入参 / 计划 / 模型输出统一校验                    |
| 本地存储      | `node:sqlite`（Node 22.5+ 内置）           | PostgreSQL（团队阶段） | 零运维本地持久化，不引原生模块                    |
| 代码解析      | TypeScript Compiler API（按需加载）        | tree-sitter / SCIP     | 符号定义 / 引用 / 类型；多语言再补语法树          |
| 词法检索      | 自研 walk（默认）+ 探测式 ripgrep          | ripgrep 硬依赖         | 零依赖能跑；有 rg 时自动提速并尊重 .gitignore     |
| 向量检索      | 未实现（词法 + 符号 + repo map）           | LanceDB                | 先证明词法不够用，再引向量服务                    |
| 沙箱          | 受限子进程（默认）+ Docker（显式启用）     | OS 级沙箱              | Docker 需显式开启，未开启时不宣称隔离             |
| 协议扩展      | 自研 MCP Client（stdio / Streamable HTTP） | 官方 TypeScript SDK    | 需要 DNS pin 与私网校验，SDK 表达不了             |
| 工作区隔离    | Git Worktree + shadow commit               | 每任务副本             | diff 易审查、任务间不污染                         |
| 观测          | 自研结构化日志（脱敏）+ metrics            | OpenTelemetry          | 串联任务 / 模型 / 工具 / 审批                     |
| 浏览器验证    | Playwright（后期）                         | —                      | UI 复现、截图、E2E                                |

> 框架取舍：先实现清晰的领域状态机与轻量 Agent Loop，再按需评估 Agents SDK / LangGraph.js。无论是否引入图框架，任务状态、权限与业务审计都要留在本系统手里。

## 5. 代码仓库结构

下面是**当前仓库实际结构**（`master` @ `04022d2`）。目录即 `ls src/` 的结果，不是设想；每一项都能在 `src/` 里点到文件。

```text
src/
  cli/                  # Commander 命令注册与执行、REPL、TUI 渲染、审批交互、
                        # 凭证与首启引导、doctor / worktree-review / models 子命令
    commands/           #   命令注册：main / doctor / trust / config / worktree
    execute/            #   执行体：main / diagnostics / worktree
    args.ts             #   全局选项、参数解析、错误分流
  sdk/                  # query()：与 CLI 共用内核的编程接口
  runtime/              # 任务生命周期、状态机、驱动器、预算、进度守卫、变更范围
    loop/               # 唯一主循环
      index.ts          #   runTask：编排 + 预算 / 解析决策 / ask / 检查点
      state.ts          #   LoopState / LoopRuntime / StageResult
      context.ts        #   上下文装配（含压缩）
      model-call.ts     #   模型调用、流式增量、断流恢复
      tools.ts          #   工具批处理、审批挂起与恢复
      verify.ts         #   验证、修复回喂、交付
      events.ts         #   EventSink、事件序号、失败事件脱敏
      stream.ts         #   增量 / 进度合并阈值
      messages.ts       #   种子消息、悬空 tool_use 补齐、结果渲染
      delivery.ts       #   失败锚点、交付报告、computeDiff
      plumbing.ts       #   工具上下文、检查点
      artifacts.ts      #   产物落盘（runtime 里显式允许读盘的两处之一）
  context/              # 系统提示词分层、规则收集（AGENTS.md / @import）、repo map、压缩
  model/                # 网关（超时 / 重试 / 记账 / 流式）、anthropic 与 openai-compat
                        # 适配器、provider-http、消息块工具、模型档案、回放
  tools/                # registry、executor、Hook、builtin/（repo、edit、command、
                        # plan、symbols、impact、subagent）
  mcp/                  # 自研 MCP 客户端（stdio + Streamable HTTP）、HTTP 安全、信任指纹
  plugins/              # 声明式 bundle：manifest 校验 + 发现（只扩展 skills 与 mcpServers）
  skills/               # 多根技能加载（project / user / MOD_AGENT_SKILLS_DIR / plugin）+ 内容指纹
  policy/               # 权限判定引擎、规则匹配、命令拆段、路径守卫、自动分类
  sandbox/              # 受限子进程与 Docker 后端、分层路由、命令生命周期、可执行文件解析
  patch/                # 统一 diff、编辑引擎（read-before-edit、精确替换、结构化校验）
  validation/           # typecheck / lint / test / build 的统一执行与报告归一化
  worktree/             # Git worktree 创建 / 清理 / 状态、结构化 diff、按 hunk 撤销
  store/                # node:sqlite 与内存 Store、事件追加、检查点、迁移
  observability/        # 结构化日志（脱敏）与 metrics
  config/               # settings、profiles、permissions、用户设置落盘
  shared/               # 契约与 Zod schema、错误、id、hash、token 估算、脱敏（唯一叶子层）
infra/                  # 部署资产：infra/docker/Dockerfile（沙箱运行时镜像）
tests/                  # 45 个测试文件 / 817 条离线用例（ScriptedProvider 回放，另有 3 个 fixture）
evals/                  # 39 个确定性端到端场景 + run.mjs
scripts/                # 文档链接校验、AGENTS.md 命令校验、压测
docs/                   # VitePress 站点：docs/*.md 是正文；audit/ 是档案，已 srcExclude
```

### 设计稿里有、代码里没有（以及 2026-12-11 补齐的部分）

早期设计稿里的 `planner/`、`tui/`、`plugins/`、`infra/`、`.agent/` 与现在的实现对应关系如下：

- **`planner/`**：仍然没有独立规划器或重规划器，**以后也不建**。计划能力是 `tools/builtin/plan.ts`（`enter_plan_mode` / `exit_plan_mode`）加 runtime 的 plan 模式判定；`ExecutionPlan` 的步骤带 `status`，`exit_plan_mode` 在已有计划时即为**修订**（发 `task.plan_updated`），所以计划和执行是同一个对象的两面，不需要额外的规划器进程。决策与边界见 [ADR 2026-12-11 决策 1](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-11_EXTENSION_SURFACE.md)。
- **`tui/`**：TUI 是 `cli/tui.ts` 一个文件，不拆组件目录（已在 ADR 里明确不做，理由是不为拆而拆）。
- **`plugins/`**：有声明式 **bundle**（`src/plugins/manifest.ts` + `discovery.ts`），但只扩展两类东西——技能目录与 MCP server。**没有** Plugin Loader、没有命令型 hook、没有函数级 mod：Node 的 `vm` 不是安全边界，进程内加载第三方代码等于把权限模型交出去。bundle 的 MCP server 只能补空，settings 里的同名 server 永远优先。
- **`infra/`、`Dockerfile`**：现在有 `infra/docker/Dockerfile`（沙箱运行时镜像：node + git + ripgrep + 编译工具链）与 `.github/workflows/docker-image.yml`（tag 触发、构建推 GHCR、推完 smoke test）。**镜像不是 CLI 的发布物**：CLI 走 npm，容器里跑的是被调起的项目命令；默认后端仍是受限子进程，Docker 要显式启用并在 `settings.sandbox.image` 指定镜像。
- **`.agent/skills/`**：实际约定是 `.mod/skills/<name>/SKILL.md`，整个 `.mod/` 被 gitignore 且**这是有意为之**——克隆一个陌生仓库不该让它的技能正文直接成为你的指令集。共享技能走多根：`project` > `~/.mod/skills` > `MOD_AGENT_SKILLS_DIR` > `plugin:<name>`，同名按优先级先到先得，并用正文 sha256 指纹区分"同一份内容"与"被影子覆盖"（后者留告警）。

模块边界约束（由 `eslint.boundaries.mjs` 在 CI 里检查，不是口头约定）：

- `runtime` 不直接 `import fs` / `child_process` / 模型厂商 SDK，一律通过接口注入；
- `node:fs` 在 `runtime` 里只有两处显式例外：`loop/artifacts.ts` 与 `runtime.ts`，其余 runtime 文件新增读盘会直接报错；
- `policy` 不依赖模型输出的自然语言来决定授权；
- `sandbox/command` 不知道 Agent 的提示词，只执行收到且通过策略的结构化请求；
- `context` 返回的每个证据片段都带来源、路径、行范围、hash；
- `store` 通过事务同时做状态转换与事件追加；
- Provider SDK、MCP SDK 版本在锁文件中固定，升级时跑契约与安全回归；自研 MCP 客户端不依赖官方 SDK，但**测试**里有官方 SDK 对端（`tests/mcp-conformance.test.ts`），协议漂移会先在那里变红。
