# Data & Events · 事件流与持久化

> 本文说明如何用 SQLite 持久化任务状态、检查点和事件。状态用于调度，检查点用于恢复，事件用于审计；审批记录应绑定参数摘要，避免批准后执行内容发生变化。

## 1. EventStream 事件模型

EventStream（事件流）是一份只追加、不直接改写的任务记录。它保存动作与观察结果，方便重放、压缩和审计；任务状态和检查点则以事务方式与它关联，用于调度和恢复。

```mermaid
flowchart LR
    E["Event 不可变<br/>id / 时间戳 / source"]
    E --> L["LLMConvertibleEvent 可转 LLM 消息"]
    L --> A["ActionEvent 读文件 / 改代码 / 跑命令"]
    L --> O["ObservationEvent 工具返回 / 测试结果"]
    E --> U["UserEvent 澄清回答 / 审批决定"]
    E --> S["SystemEvent 压缩 / 检查点 / 指标"]
    A --> Store[("EventStream 追加日志")]
    O --> Store
    U --> Store
    S --> Store
    Store --> R["Replay / Condense / Audit"]
```

事件包络（每条事件长这样）：

```ts
interface TaskEvent<T = unknown> {
  eventId: string // task_id + sequence 的稳定标识
  taskId: string
  seq: number // 同任务内自增序号
  type: string
  timestamp: string
  payload: T
}
```

事件类型：`task.status_changed`、`task.created`、`task.queued`、`task.started`、`task.environment`、`task.paused`、`task.plan_ready`、`task.plan_updated`、`tool.started`、`tool.progress`、`tool.completed`、`agent.message_delta`、`approval.required`、`approval.decided`、`file.changed`、`validation.started`、`validation.completed`、`checkpoint.created`、`task.warning`、`task.completed`、`task.failed`、`task.cancelled`、`retry.api`。

统一任务事件协议：CLI / Web / IDE / 移动端等客户端消费任务生命周期时，统一使用下面这组规范事件，与内部事件同表、同流，并和状态迁移在同一事务里落库（创建任务时任务行、`task.created`、`task.queued` 同事务）：

| 事件                                                | 触发时机                                         | 载荷                                                                            |
| --------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `task.created`                                      | 任务行创建（seq = 1）                            | `{ title, mode, workspaceRoot }`                                                |
| `task.queued`                                       | 创建入队或 `resume` 重新入队                     | `{ reason: 'created' \| 'resume_requested' \| 'recovered_after_process_exit' }` |
| `task.started`                                      | 主循环开始或恢复执行（status → executing）       | `{ from }`                                                                      |
| `task.environment`                                  | 每段 run 启动（紧随 `task.started`，同事务落库） | 运行指纹，字段见下方说明                                                        |
| `task.paused`                                       | 暂停生效                                         | `{ from }`                                                                      |
| `task.completed` / `task.failed` / `task.cancelled` | 任务终态（既有事件）                             | 见下方载荷契约                                                                  |
| `approval.required`                                 | 需要人工审批                                     | 含 `approvalId` / `parameterHash` / `expiresAt`                                 |

`task.environment` 记录这一段 run 实际生效的运行指纹（contracts.ts 的 `TaskEnvironmentPayload`）：`promptVersion` 是静态系统提示词的 sha256 前 16 位，`toolsetFingerprint` 覆盖下发工具规格与延迟工具名单，`configFingerprint` 把全部字段（不含 `promptChars`）稳定序列化后汇总；明细字段包括 `policyVersion`、`agentVersion`、`model`、`provider`、`mode`、`permissionMode`、`outputStyle`、`streaming`、`sandbox`、`tools`、`deferredTools`、`skills`、`rules`、`projectMemorySha256?`、`mcpServers`、`checks`。审批恢复或 `--resume` 续跑会重新记一条；两次 run 的 `configFingerprint` 不同，逐字段比对就能定位是提示词、工具集、规则、技能还是模型配置变了。只落指纹与元数据，不含系统提示词、规则或技能正文；规则路径相对工作区根。`src/observability/trace.ts` 的投影把 `configFingerprint` / `promptVersion` 挂到对应的 run 上。

`task.status_changed` 保留为 14 态状态机的细粒度迁移记录（`planning` / `validating` / `repairing` 等中间态只在这里出现）。消费端用规范事件驱动任务状态展示，需要阶段细节时再读 `task.status_changed`，不要两套各计一次。`task.steered`（执行中调整方向）、`review.comment.created`（审查意见，依赖评审实体）、`goal.progress.updated`（目标进度，当前可由 `task.plan_ready` / `task.plan_updated` 推导）属于后续里程碑，尚未实现，不在当前事件白名单里。

`task.plan_ready` 是首次提交，`task.plan_updated` 是同一份计划的修订（步骤状态推进或范围调整）：两者 payload 同形（`{ revision, steps, done, blocked, plan, planFilePath }`），消费端按类型区分"计划范围变了"与"计划在推进"，不靠比对 payload 猜。计划步骤自带 `status`（`pending` / `in_progress` / `done` / `blocked`），修订号随计划一起落检查点，`--resume` 之后接着数。

CLI 全屏 TUI 直接消费结构化 `TaskEvent`，不先把事件格式化成不可追踪的字符串：assistant 增量按 `taskId + turn` 合并，命令/其他工具按 `taskId + callId` 维护 `started → progress → completed/failed`，审批按 `taskId + approvalId` 从 `pending → resolved` 更新；内部只读与写文件工具像滚动历史模式一样不逐条写日志，只反馈到底部任务看板与最终摘要。助手正文与 scrollback 模式一样走同一套 Markdown 渲染，并保留 SGR 样式做 ANSI-aware 折行。每条消息保留内部稳定 ID、role 与状态；终端显示脱敏后的工具调用摘要（路径、命令或搜索词）；`command.run` / `test.run` 成功时显示一行 `$ <命令> ✓ <结果摘要>`，不回显文件内容等敏感正文。事件条目与普通日志共用 1,000 条上限，每条消息正文仍限制 16,000 字符，避免结构化生命周期引入新的无界内存增长。重绘时从事件尾部逆向收集当前视口所需的行，不再对完整历史做全量 wrap / flatten；历史数组采用延迟压缩，避免每条新事件都移动整个队列。运行 `pnpm run bench:tui` 可生成 10,000 条混合 assistant/tool 事件并测量事件分发吞吐，使用 `TUI_BENCH_EVENTS` 可调整规模。`stream-json` 和行式 REPL 的输出契约保持不变。

`agent.message_delta` 已随真流式落地：`capabilities.streaming === true` 的后端走 `gateway.stream()`，逐块文本只走内存临时通道（`TransientUiEvent`）供终端实时显示；落库则在整句（中英文句末标点、分号或换行）、定时（1s）或单条上限（512 字符）的检查点写一条 `agent.message_delta`，payload 为 `{ turn, text }`。这样既保留逐词/小段平滑输出，又不会把 SQLite 事件表按 token 级撑大。消费端把持久化的增量拼起来就是本轮正文，与最终 `task.completed` 里的 summary 一致。滚动历史 TUI 用 `● AI 回复` 标题标出每段助手输出（同一段只打印一次）；换行到达前把未完成的当前行按终端列宽折成多行放进 Ink 动态区原位刷新，长段落只保留最近几行窗口，已提交历史进入 `<Static>` 不复写。运行中的过程信息固定在底部的多行任务看板里原位刷新（任务标题与耗时、计划或事件推导的阶段步骤、当前活动、命令 `$ ...` 与 `Ctrl-C` 停止），不逐条写进滚动历史。`tool.plan_updated` 只更新看板步骤；`task.plan_ready` 仍完整打印一次供计划模式审阅。内部只读工具（`repo.read_file` / `repo.search_text` / `repo.list_files` 等）成功后不逐条打印，只聚合看板的“检查代码 · 已读取 N 个文件 · 搜索 M 次”；写文件不打印中间 diff，改动文件与 `+N/-M` 汇总进最终摘要；`command.run` / `test.run` 完成时打印 `$ <命令>  ✓ <结果摘要>`（例如 `$ pnpm test ✓ 42 tests passed`）；工具运行中的 stdout/stderr 只在失败时保留尾部若干行，成功的中间输出不占历史。全屏 TUI 复用同一份任务看板与最终摘要，内部只读/写文件工具同样不刷屏。

`tool.progress` 用于长命令（构建、测试）的增量输出：沙箱每来一块 stdout/stderr 就回调一次，主循环按 `PROGRESS_TICK_MS = 200` 合并成一条事件，payload 为 `{ callId, tool, stream, text }`。三条边界：

- 只有声明了 `streamsOutput` 的工具（`command.run` / `test.run`）会发，只读调用不发 —— 给每个工具挂定时器只是浪费调度；
- 单条正文上限 4000 字符，超出截断；完整输出只在 `tool.completed` 里，进度事件不承载结果；
- 增量在离开内核前就脱敏（`redactSecrets`），因为这条路径直接通向终端与事件表，不经过"工具结果回灌模型"那一步的清洗。

`tool.completed` 在失败时可带可选 `errorCode` / `errorMessage`：`errorMessage` 是脱敏、折叠空白并截断到 300 字符的人话原因，只供终端解释失败与给出修复建议，不回灌模型。载荷还可带 `detail`（与 `tool.started` 一致的路径/命令/搜索词摘要，供看板聚合读取与搜索）、`command`（命令类工具实际执行的命令，含 `test.run` 自动发现后的命令）与 `resultSummary`（命令成功时的短摘要，如 `42 tests passed`，不携带完整输出）；看板据此更新读取计数，终端据此显示 `$ <命令>  ✓ <结果摘要>`。`approval.required` 可带可选 `detail`（相对路径、命令或搜索词这类调用摘要，不含文件内容）与必填 `expiresAt`（与 `approvals.expires_at` 一致的 ISO 8601 时刻，供客户端展示倒计时、判定过期），审批提示复用同一条摘要，避免事件流和交互卡片各说一遍。审批等待（`awaiting_approval`）期间任务内已读表与计划模式状态保留，批准后恢复同一任务不会丢失“已读过哪些文件”的进度；但真正写盘前仍会校验 mtime，暂停期间的外部改动会被 `MTIME_CHANGED` 拦住。

`tool.started` 可带 `argsHash`（`sha256(stableStringify(args))` 前 16 位，入参非法 JSON 或旧事件流没有该字段）：只用于事后异常检测判定「相同参数重复调用」，不回显参数原文，也不进提示或终端摘要。

`file.changed` 记录"改了什么"：载荷是 `{ path, additions?, deletions?, diff? }`。diff 由 `patch/diff.ts` 从改动前后的内容算出，来源是写文件工具经 `ToolExecutionContext.trackChange` 上报的 before/after。它不走 `tool.output`，因为那里会原样进模型上下文，几百行 diff 会白白消耗 token。写入事件表前再经 `formatUnifiedDiffBounded()` 按 120 行 / 8 KB 双上限截断，超出时末尾显式写 `… 省略 N 行 diff`，避免读者把它当成完整改动。两个落点：交互 TUI 用它更新看板的改动步骤与最终摘要的文件列表和增删总计，不在运行中逐文件内联 diff（完整 diff 用 `/diff` 查看，`/diff --stat` 只看统计）；`--output-format text` 只多一段 `+N/-M` 统计，不打印 diff 正文（否则脚本按行解析会失败）。`cli/ui/shared/diff.ts` 仍保留终端 diff 渲染工具供后续面板复用。

一次真实任务在流水账上的样子（这几行就是当时发生了什么的全部记录）：

```mermaid
sequenceDiagram
    participant U as 用户
    participant RT as Runtime
    participant ST as EventStream
    U->>RT: "修一下登录页偶发报错"
    RT->>ST: task.created / task.queued
    RT->>ST: task.status_changed(queued → executing) / task.started
    RT->>ST: tool.started(repo.search_text)
    ST-->>RT: tool.completed(命中 3 个文件)
    RT->>ST: tool.started(repo.read_file)
    ST-->>RT: tool.completed(auth.ts)
    RT->>ST: task.plan_ready
    RT->>ST: approval.required(edit, hash=a1b2)
    U-->>RT: 批准
    RT->>ST: approval.decided(allow, hash=a1b2)
    RT->>ST: file.changed(auth.ts)
    RT->>ST: checkpoint.created
    RT->>ST: validation.started(pnpm test)
    ST-->>RT: validation.completed(exit=1)
    RT->>ST: tool.completed(带失败日志)
    RT->>ST: validation.completed(exit=0)
    RT->>ST: task.completed
```

每一步都追加一条新记录，不改状态字段。因此崩溃后能重放到任意一点，审计时能回答第 7 步由谁批准、批准的参数是什么。`approval.decided` 里的 `hash=a1b2` 用于此（见 [§3](#_3-数据一致性规则)）。

> 不把每个 token 都永久写库：流式发送文本增量，但只持久化重要生命周期事件、完成消息与必要审计内容。
> 例如，模型生成的文本增量可以实时显示在终端，但不必逐字写入数据库。数据库保留任务开始、工具完成和审批结果等关键事件。

下面这张时序图画了"一次工具调用从发起到落库"会产生哪些事件：

```mermaid
sequenceDiagram
    participant U as 用户
    participant L as Agent主循环
    participant T as 工具
    participant DB as EventStream (SQLite)
    U->>L: 提交任务请求
    L->>DB: 追加 task.plan_ready
    L->>T: tool.started
    T-->>L: 返回结果
    L->>DB: 追加 tool.completed + file.changed
    alt 该动作需要审批
        L->>U: approval.required
        U-->>L: approval.decided(与参数哈希绑定)
    end
    L->>DB: 追加 checkpoint.created / task.completed
```

每一步动作和它的结果都追加为新事件，不覆盖旧记录。需要审批的动作，请求和决定各记一条，决定与当时的参数哈希绑定，防止审批通过后模型替换参数。

### 1.1 事件化会话对象（OpenHands SDK 实证）

OpenHands 把一次交互抽象成一个 `Conversation` 对象（出处：https://github.com/OpenHands/software-agent-sdk ）。对外只暴露 `send_message` / `run`，内部把每一步产出为不可变事件（agent 动作 / 工具结果 / 状态更新），连同 conversation / workspace 一起被 SDK 拥有。对 mod-agent 的启示：

- 会话模型对齐：一个 `Conversation` 绑定一个 `workspace`，事件是 SDK 显式拥有的一等概念（"This repository owns agents, tools, conversations, workspaces, events, the REST/WebSocket API…"）；
- 工作区抽象为"本机目录"与"临时容器"两档（对应 [architecture.md](../development/architecture.md) 沙箱 / 运行时抽象）；
- 未核实项：OpenHands 具体事件枚举类型名（agent / observation / state 的确切命名清单）未在抓取到的页面逐条列示，本设计文档按自身事件类型表（见上）实现即可。

### 1.2 会话记录：用 parentUuid 串成一条链表（真实 Claude Code 证据）

除了进 SQLite 的结构化表，真实 Claude Code 每次运行还往本地写一份会话 transcript（JSONL）：`~/.claude/projects/<把工作目录转义的目录名>/<会话 id>.jsonl`。它是一条用 `parentUuid` 串起来的链表，每写一条消息盖上 `uuid` / `parentUuid` / 时间戳 / 类型等字段。三个设计点：

- 工具结果的父指针指向发起它的那条 assistant 消息，不指向物理上的前一条。某个工具结果能精确回溯到哪个 assistant turn 的哪次调用请求了它，因果由显式连边给出，不靠时间顺序推断；
- 压缩边界断开物理链、保留逻辑链：压缩把一段历史换成摘要时，`parentUuid` 置空（物理断开，好让 prompt 缓存稳定），另存 `logicalParentUuid` 保留原父指针，读时再桥接，压缩后追踪的逻辑连续性不受影响；
- `promptId` 只盖在用户消息行（用户输入与工具结果回注行，这两种内部算 `user` 类型），作为定位锚点。

从记录重建一次 prompt 的多个 turn：沿 `parentUuid` 走连边，从任意消息回溯到根，或从起点往下顺子边展开，就能把 assistant turn、它发起的工具调用、回来的结果层层连起来。`promptId` 只是定位锚点，不能当分组键（它只在 user 行，按它分组会漏掉不带它的 assistant 行）。对 mod-agent：

- 本地 transcript 可作为 SQLite 之外的第二份、人类可读的审计/恢复格式（JSONL 追加写入，崩溃也不丢历史）；
- 子 agent / workflow 各写自己的文件，每条委派链的追踪分开（见 [verification-and-multiagent.md](./verification-and-multiagent.md)、[dynamic-workflows.md](./dynamic-workflows.md)）；
- 这是默认就在、不依赖遥测开关的那份 trace，对没有接 OTel 后端的单机用户尤其重要。

事件模型还有三处字段设计值得直接对齐（出处：https://code.claude.com/docs/en/headless 、https://code.claude.com/docs/en/sub-agents ，v2.1.300 核实）：

1. 每条消息带一个指向"谁发起我"的父调用 ID。它的 `parent_tool_use_id` 有三种取值：主会话为 `null`、子代理产生的消息指向派生它的那次工具调用 ID、fork 型 skill 用固定前缀区分。有了这一个字段，一次混合输出的流就能按执行主体完整拆开，不需要额外的会话表。我们的 `EventEnvelope` 应当有等价的 `parentCallId`，并明确规定它可空，不用 `agentId` 之类的字符串默认空值混淆"主线程"与"未知"。
2. 会话起点事件是一份自描述的环境清单。它的第一条事件列出本次会话实际生效的内容：模型、工具集、每个 MCP server 的连接状态与配置来源、已加载插件、斜杠命令与 skill 清单、子代理清单、工作目录、程序版本、当前权限模式、API 凭证来源、能力位。环境装配结果按事件记录，不按配置记录，事后调试与排查"为什么这台机器行为不同"都依赖它。我们的 `SessionStarted` 事件应当携带同等内容（配置指纹见 [system-prompt.md §1](./system-prompt.md)）。
3. 终止原因用枚举，不用布尔。它的收尾事件用 `subtype` 区分 `success`、`error_max_turns`、`error_during_execution`、`error_max_budget_usd`、`error_max_structured_output_retries`，并带 `num_turns`、`duration_ms` 与 `duration_api_ms` 两个时长、`permission_denials` 拒绝清单。预算撞线、轮次撞线、执行中异常是三类不同的失败，[agent-loop.md §6](./agent-loop.md) 的循环防护要各自可辨，[usage.md §3.2](../guide/usage.md) 的退出码也才有稳定语义。

### 1.3 收尾事件、重试事件与 transcript 稳定性契约

出处：Claude Code `headless.md`、`worktrees.md` v2.1.300 实证。上一节的三条对齐只覆盖主循环事件。真实 Claude Code 还有三条事件契约值得直接抄进我们的 `EventEnvelope` schema：

① 收尾事件除 `subtype` 还要带 `startup_failure_reason` 枚举。会话启动阶段失败（非运行中失败）在 `result` 消息里以独立字段回吐，例如 `worktree_unverified`（worktree 建立但没通过 `[§4.2 判定管线](../security.md)` 的启动自检）、`worktree_resume_refused`（恢复时 worktree 目录被外部改动或删除）、`credentials_unavailable`（多设备切换时凭据不匹配）等。运行中失败靠 `subtype`，启动失败靠 `startup_failure_reason`，两条独立枚举不能混。mod-agent 的 `SessionStart` 与 `SessionFailed` 事件必须携带这个字段，否则 `--resume` 报错时脚本无法分支处理。

② 每一次模型请求重试都是一条独立事件 `retry.api`。真实 Claude Code 的 `system/api_retry` 事件带 `attempt`、`max_retries`、`retry_delay_ms`、`error_status`（HTTP 状态码）、`error`（枚举：`overloaded` / `rate_limit` / `network` / `server_error` 等）。这条事件是"重试过程可回放"的基础：模型网关的重试如果只写在日志里、不进事件流，长任务崩溃恢复时就无法判断"上一次是不是撞了 rate limit"，也就无法正确决定退避时长。我们的 `Model Gateway` 层每次退避重试都要往事件流追加一条 `retry.api`，与 [model-gateway.md §4 重试与限流](./model-gateway.md) 一一对应。

③ 收尾字段 `permission_denials` 数组随 `result` 一起返回。真实 Claude Code 的一条 prompt 结束时会带一个数组，记录这一轮里所有被拒动作的 `{ tool_name, tool_input_redacted, denial_reason, mode }`。它比独立事件 `approval.decided` 多了一件事：跨审批来源的收敛视图——既包括用户手拒、也包括 `dontAsk` 自动拒、`bypass-immune` 硬拒、`plan` 模式拒。这份"本轮被拒清单"是审计、评测、循环防护（[agent-loop.md §6](./agent-loop.md) 的拒绝追踪）三条链路的共用输入，必须放在收尾事件里，不能只散在事件流中。

transcript 稳定性契约：真实 Claude Code 明确警告 `~/.claude/projects/**/*.jsonl` 里的行格式是"内部格式，版本之间会变"，不承诺向后兼容。mod-agent 的选择相反：本地 transcript JSONL 一旦落定就是稳定接口，版本间只加字段不删字段、不改字段类型，因为我们把 JSONL 定位为"SQLite 之外的第二份审计/恢复格式"（§1.2 已定），如果它随版本漂移，用户拿 `jq` / `grep` 写的脚本会静默失效。这个契约需要写进 [development-guide.md](../development/development-guide.md) 的"实现坑清单"。

## 2. 持久化表（SQLite）

PostgreSQL 是团队阶段的权威库；MVP 用 SQLite 落地同一套逻辑模型（先跑起来，逻辑不变，以后换库只换驱动）。

**`coding_tasks`**
`id`、`title`、`user_request`、`mode`、`status`、`risk_level`、`base_commit`、`worktree_ref`、`current_checkpoint_id`、`state_version`、`budget_json`、`usage_json`、`deadline_at`、`cancel_requested_at`、`last_error_code`、时间戳。

**`task_events`（追加式）**
`id`、`task_id`、`seq`、`event_type`、`payload_json`、`created_at`；唯一约束 `(task_id, seq)`，避免可变 JSON 覆盖历史审计。

**`task_checkpoints`**
`id`、`task_id`、`version`、`status`、`plan_json`、`completed_steps_json`、`context_summary_json`、`workspace_snapshot_ref`、`created_at`。存储可恢复状态及引用；Git commit / worktree 承担代码快照，不存整仓镜像。

**`tool_calls`**
`id`、`task_id`、`step_id`、`tool_name`、`input_json_redacted`、`input_hash`、`status`、`idempotency_key`、`started_at`、`finished_at`、`duration_ms`、`result_ref`、`error_code`、`retry_count`。

**`approvals`**
`id`、`task_id`、`tool_call_id`、`action_type`、`request_summary`、`parameter_hash`、`policy_version`、`status`、`requested_at`、`expires_at`、`decided_by`、`decided_at`、`decision_reason`。

**`task_artifacts`**
`id`、`task_id`、`kind`、`uri`、`sha256`、`size_bytes`、`metadata_json`、`created_at`（日志、截图、报告等）。

**`repo_index_snapshots`**
`id`、`workspace_id`、`commit_sha`、`index_version`、`status`、`artifact_uri`、`created_at`。

## 3. 数据一致性规则

- 每次状态转换带 `state_version` 乐观锁，防两个执行方同时推进任务；
  > 乐观锁会在写入时比较版本号：若读取后记录已从版本 5 更新为版本 6，本次写入应失败并要求重新读取。
- 每任务任一时刻只有一个有效执行租约，租约可续期、过期回收；
- 工具调用开始与结果分别持久化；结果未知的非幂等调用进入 `outcome_unknown`，而非自动标失败后重试；
  > 比如，agent 已经发出创建 PR 的请求，但网络断了，不知道服务端到底建没建。这时不能盲目重试，万一第一次其实成功了，重试就建出两个 PR。正确做法是记成结果未知，等人或去查一下再决定。
- 事件按 `seq` 发送，断线后可从序号补拉；
- 审批只生效一次并与 `parameter_hash` 绑定，防审批后模型偷偷改操作参数；
- 每次状态转换在同一事务里"更新状态 + 追加事件"；
- 保存期限、源码 / 日志脱敏、租户隔离与删除策略在部署前定稿。

## 4. 长期记忆

会话结束后异步整理记忆：去重、压缩、带锁防并发。项目级记忆写入 `AGENTS.md`（分层：全局 / 项目 / 子目录随访问路径注入）；NOTES/TODO 由 Agent 在任务中持续维护，压缩后读回。详见 [context-engineering.md](./context-engineering.md)。

### 4.1 为什么直接采用 AGENTS.md（开放标准实证）

决策：mod-agent 以 `AGENTS.md` 为项目指令文件第一公民，不自创私有文件（如 `.modagent.md`）。依据（出处：https://agents.md ）：

- AGENTS.md 是开放格式（无必填字段、普通 Markdown），已被 6 万+ 开源项目采用，现由 Linux 基金会旗下 Agentic AI Foundation（AAIF）托管；
- 主流工具已原生兼容：GitHub Copilot coding agent、Devin、Factory、Cursor、Codex、Gemini CLI、Windsurf、Zed、Warp、VS Code 等；
- 官方明确 "Rather than introducing another proprietary file, we chose a name and format that could work for anyone"：跟着标准走，用户跨工具复用同一份项目规则；
- 加载语义：离被编辑文件最近的 AGENTS.md 优先，用户当场聊天指令优先级最高，支持 monorepo 嵌套（详见 [context-engineering.md §2.1](./context-engineering.md#_2-1-规则文件的加载顺序与优先级)）。

> 比如，仓库根放一份全局 `AGENTS.md`（如"用 pnpm 不用 npm"），`frontend/` 目录再放一份专门约束前端的。agent 改 `frontend/components/X.tsx` 时，会把根目录和 `frontend/` 的两份规则都读进来，离文件更近的那份优先级更高。

兼容读取策略（Devin 实证，出处：https://docs.devin.ai/cli/reference/configuration/config-file ）：Devin 提供 `read_config_from` 开关，可选择性导入 `AGENTS.md`（含 `AGENTS.local.md`、历史名 `AGENT.md`、`.windsurfrules`）以及 Cursor / Windsurf / Claude / OpenCode / Zed 等竞品的规则文件。mod-agent 启动时同样以开关方式兼容读取 `AGENTS.md` + 已知竞品规则文件，逐项可关。

记忆目录结构（Claude Code 实证，出处：https://code.claude.com/docs/en/memory ）：记忆分两层，一份索引常驻、每个记忆一个独立文件按需读；索引有硬上限（前 200 行 / 25KB 先到为准），主题文件写回时自动加 `modified: ISO8601` 时间戳（详见 [context-engineering.md §5](./context-engineering.md#_5-压缩-compaction-与外置记忆)）。
