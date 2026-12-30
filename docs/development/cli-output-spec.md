# CLI 输出设计规范

> 面向 `src/cli/` 的显示层：`ui/output/presenters/`、`ui/output/formatters/`、`ui/output/renderers/`、`ui/tui/index.ts`、`ui/tui/`、`session.ts` 与新增的 `ui/output/controller.ts`。本文规定事件如何被投影成显示项、如何划分通道、按什么顺序写出、终端异常时如何收场，是输出层重构（P2–P9）的验收依据。规则编号 `OUT-*` 在测试名与提交说明里直接引用。
>
> 规范由 2026-12-17 专项体验审计的 §8 草案正式化（[DX_REVIEW_2026-12-17.md](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/DX_REVIEW_2026-12-17.md)），并写入两条已确认的决定：规范落在本文；text 模式的用量统计行从 stdout 移到 stderr。事件模型见 [data-and-events.md](../concepts/data-and-events.md)，分层边界见 [architecture-layers.md](./architecture-layers.md)。

## 1. 范围与不可破坏约束

### 1.1 适用范围

- **在范围内**：`TaskEvent` / `TransientUiEvent` 到达之后的一切显示逻辑——投影、词表、行格式化、TUI 视图适配、写入队列、终端清理与相应测试。
- **不在范围内**：`src/shared/contracts.ts`、`src/runtime/**`（事件产生、落库、`driveTask` 的消费与 `onEvent` 签名）、`json` / `stream-json` 两个 renderer 的输出字节、`buildJsonResult` 的字段集合、审批交互卡与斜杠命令本身的文案（仅引用同一词表）。

### 1.2 九条不可破坏约束

| 编号        | 约束                                                                                                                           | 实现落点                                                                           | 校验                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| OUT-GUARD-1 | Runtime 事件契约不变：`TASK_EVENT_TYPES`、`TaskEventPayloads`、`TransientUiEvent` 不改；显示层只读事件，不改写载荷、不增删事件 | `src/shared/contracts.ts`、`src/runtime/**` 不动                                   | `tests/shared/event-contract.test.ts` 原样通过；深度冻结事件跑显示层后断言未变 |
| OUT-GUARD-2 | `onEvent` / `onTransientEvent` 保持同步 `void` 签名；显示层不阻塞、不 `await`、不向 driver 抛异常                              | `output/renderers/types.ts`、`ui/output/controller.ts`                             | 注入抛错 writer 的任务仍成功，`exitCode` 不变                                  |
| OUT-GUARD-3 | Tool / Assistant 先后顺序：助手段在任何工具、审批、终态行之前显式闭合（OUT-ORDER-2）                                           | 投影层产出 `assistant-closed`                                                      | 顺序 fixture 断言（OUT-TEST-4）                                                |
| OUT-GUARD-4 | 并发任务隔离：顺序、缓冲、去重状态一律按 `taskId` 分 lane；TUI 消息与看板键含 `taskId`                                         | `ui/output/controller.ts` 的 `Map<taskId, Lane>`；`ui/tui/fullscreen/io.ts` 消息键 | 双任务交错事件无互串（OUT-TEST-6）                                             |
| OUT-GUARD-5 | 输出背压：入队即返回；delta 合并、progress 取最新、fact 不丢；写端等 `drain`                                                   | `ui/output/controller.ts`                                                          | 慢 stdout 下事件全部消费、结果与退出码不变（OUT-TEST-7）                       |
| OUT-GUARD-6 | 终端 resize 与退出清理：宽度只在视图层参与；`close()` 幂等；退出按固定顺序还原终端                                             | `ui/tui/index.ts`、`ui/tui/fullscreen/io.ts`、`ui/output/controller.ts`、`io.ts`   | resize、`close()` 两次、SIGINT 两次（OUT-TEST-9）                              |
| OUT-GUARD-7 | stdout / stderr 职责：headless text 的 stdout 只放结果，过程与用量统计走 stderr；json 系 stdout 只有机器可读输出               | `DisplayChannel` 与 writer 路由（§3）                                              | memory io 分通道断言（OUT-TEST-8）                                             |
| OUT-GUARD-8 | JSON 与 stream-json 兼容：两个 renderer 不经过投影与队列；输出与改造前逐字节一致                                               | `json-renderer.ts`、`stream-json-renderer.ts` 不改；`buildJsonResult` 不改         | fixture 基线逐字节对比；stream-json 行数 = 持久事件数 + 1（OUT-TEST-2）        |
| OUT-GUARD-9 | 显示调整不得影响事件消费与任务执行：投影异常退化、写端降级，均不改变 `outcome`、`exitCode`、事件表                             | `project.ts` 兜底分支、`output.ts` 的 degraded 状态                                | 故障注入对照无 UI 基线（OUT-TEST-10）                                          |

## 2. 输出通路与三层职责

### 2.1 数据流

```mermaid
flowchart LR
    RT["runtime.run() 异步生成器<br/>EventSink 先落库再 yield"] -->|"driveTask 逐条拉取<br/>同步 onEvent / onTransientEvent"| R["OutputRenderer"]
    R -->|text，行式| C["OutputController<br/>每任务一条 lane"]
    R -->|text，io 带 event 通道| T["TUI io.event<br/>合成 transient 事件"]
    R -->|json / stream-json| M["机器可读 renderer<br/>直写 io.out"]
    C --> P["投影 project.ts<br/>TaskEvent / TransientUiEvent → DisplayItem"]
    T --> P
    P --> V["视图<br/>line.ts / scrollback / fullscreen"]
    V --> W["OutputWriter<br/>有序队列 + drain + 通道路由"]
    W --> O["io.out / io.err"]
```

`driveTask` 用 `iterator.next()` 逐条拉取事件，生成器在消费端不推进时不继续跑——这是背压的源头，改造不能碰它。显示层拿到事件后只做“投影 → 视图 → 写入”，任何一步都不反向调用 runtime。

### 2.2 三层职责

| 层   | 模块                                                                                                        | 输入 → 输出                                                  | 禁止                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------- |
| 投影 | `ui/output/presenters/project.ts`（配 `types.ts`、`vocabulary.ts`）                                         | 状态 + `TaskEvent` / `TransientUiEvent` → `ProjectionResult` | 触 IO、读时钟或环境、按宽度/颜色决策、修改事件对象、抛异常 |
| 视图 | `ui/output/presenters/line.ts`（行式与滚动历史共用）、`ui/tui/fullscreen/model.ts`（全屏视图模型）          | `DisplayItem` → 文本行 / 屏幕元素                            | 判断业务语义、读事件类型、决定写到哪条流                   |
| 传输 | `ui/output/controller.ts`（行式 controller + writer）、`ui/tui/fullscreen/io.ts` 的帧调度与清理（Ink 渲染） | `DisplayItem` 队列 → 写入与 `drain`；TUI 帧节流              | 改写显示项、按事件类型分支、等待底层流时阻塞事件回调       |

- **OUT-PIPE-1**：text 行式、scrollback TUI、fullscreen TUI 三个视图对同一事件的可观察结论（字段、词表、顺序）必须同源，都来自 `project.ts` 与 `vocabulary.ts`；视图只负责排版、配色、截断与符号降级。
- **OUT-PIPE-2**：按 `event.type` 分支出文案只允许出现在 `project.ts` 的穷尽 `switch`（保留 `never` 哨兵）；其他模块不得再按事件类型拼人读文案。`ui/tui/task-board.ts` 只维护结构化计数与阶段，不生成行文案；“契约外事件”由投影统一产出 `generic` 项。
- **OUT-PIPE-3**：`json` 与 `stream-json` renderer 不接入投影、controller 与 writer；`buildJsonResult` 是它们唯一共用函数。任何投影改动都不要求改这两个 renderer。
- **OUT-PIPE-4**：`OutputRenderer` 只追加可选的 `flush?(): Promise<void>`；`session.drive` 在 `final()` 之后 `await renderer.flush?.()`。事件回调内部不得出现 `await`。
- **OUT-PIPE-5**：transient 只对 `format === 'text'` 接线（`session.ts` 现状），`json` / `stream-json` 不接；transient 不落库、不分配 `seq`、不进 `stream-json`。

### 2.3 文件落点

| 文件                                                                                                  | 变化                 | 职责                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/cli/ui/output/presenters/types.ts`                                                               | 新增                 | `DisplayItem`、`TaskPresentationState`、`ProjectionContext` 等类型                                                                                                                                 |
| `src/cli/ui/output/presenters/vocabulary.ts`                                                          | 新增                 | 阶段/工具/模式中文标签，耗时、token、金额、截断与符号表                                                                                                                                            |
| `src/cli/ui/output/presenters/project.ts`                                                             | 新增                 | `initialPresentationState`、`projectEvent`、`projectTransient`、`projectFinal`                                                                                                                     |
| `src/cli/ui/output/presenters/line.ts`                                                                | 新增                 | `renderDisplayItem`（返回 1..N 条 `RenderedLine`）、`presentSingleEventText` 与 `renderFinalSummaryLines`（text 结果块/脚注与 TUI 终态共用）                                                       |
| `src/cli/ui/output/controller.ts`                                                                     | 新增                 | 每任务 lane、队列分级、writer（drain / EPIPE / 通道路由）、心跳                                                                                                                                    |
| `src/cli/ui/output/renderers/text-renderer.ts`                                                        | 改写为薄适配器       | 把 `onEvent` / `onTransient` / `final` / `flush` 转给 controller                                                                                                                                   |
| `src/cli/ui/output/renderers/json-renderer.ts`                                                        | 不动                 | 终态输出缩进 JSON                                                                                                                                                                                  |
| `src/cli/ui/output/renderers/stream-json-renderer.ts`                                                 | 不动                 | 每事件一行 JSON + 终态 result 行                                                                                                                                                                   |
| `src/cli/ui/output/presenters/{task,tool,model,approval,validation,generic}-presenter.ts`             | P3–P7 逐块变薄并删除 | 过渡期保留旧导出，内部委托投影                                                                                                                                                                     |
| `src/cli/ui/output/presenters/result-presenter.ts`                                                    | 拆分（P2/P3）        | `buildJsonResult` 保持不动；`formatUsageSummary` 在 `output/formatters/usage.ts`；`renderFinalText` 只返回 stdout 结果块（委托 `line.ts`）                                                         |
| `src/cli/ui/tui/index.ts` / `src/cli/ui/tui/fullscreen/io.ts` / `src/cli/ui/tui/scrollback/index.tsx` | P8–P9 改事件入口     | 两个 TUI 各持 per-task 投影状态，消费 `DisplayItem`；保留去重、看板、帧调度与清理（全屏由 `tui/fullscreen/io.ts`、滚动历史由 `tui/scrollback/index.tsx` 用 Ink 渲染，`tui/index.ts` 只做稳定导出） |
| `src/cli/ui/render.ts`                                                                                | 保持导出             | 门面；`renderEventText`、`presentTextEvent` 签名不变                                                                                                                                               |

## 3. 通道与退出码契约

### 3.1 模式 × 通道矩阵

| 模式                                                                  | stdout                                                                  | stderr                                                                                          |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| headless text（`--print`、位置参数 prompt、`--resume`、`--continue`） | 结果：流式正文或最终答复、改动文件清单、验证结果块、下一步提示          | 诊断：全部状态行、警告、失败/取消/阻塞结论与恢复提示、审批提示、终态用量脚注、心跳、`--verbose` |
| 交互 fullscreen TUI（默认 TTY，交互默认）                             | 备用屏整帧（logo 头 + 对话区 + 看板 + 输入框 + 状态栏）                 | 同左                                                                                            |
| 交互 scrollback TUI（`--scrollback`）                                 | TUI 屏幕内容（大 logo 横幅、正常行、正文、看板；经 Ink 单通道写出）     | 同左（错误/警告行也经 Ink 单通道写出，不再直写 stderr）                                         |
| 交互行式（`--no-tui`，或 stdin 是 TTY 而 stdout 不是）                | 提示符与正文（readline 提示符沿用现有 stdout 通道，属终端输入通道例外） | 状态行与诊断（同 headless text）                                                                |
| `--output-format json`（headless）                                    | 终态一个缩进 JSON 对象                                                  | 默认只允许致命错误；`--verbose` 才追加诊断                                                      |
| `--output-format stream-json`（headless）                             | 每持久事件一行 JSON，末尾一行 result                                    | 同 json                                                                                         |

- **OUT-CHANNEL-1**：headless text 的 stdout 不得出现状态行前缀（`[状态]`、`[工具]`、`[模型]`、`[审批]`、`[验证]`、`[警告]`、`[重试]`、`[检查点]`、`[改动]`）、用量统计或 `✓ 完成` 一类脚注。
- **OUT-CHANNEL-2**：用量统计行（模型调用、工具调用、tokens、金额、耗时）一律在 stderr，且每个任务只在终态输出一次；stdout 不出现 `轮次`、`tokens`、`$` 金额。
- **OUT-CHANNEL-3**：`json` / `stream-json` 的 stdout 只含机器可读输出；stderr 默认只允许致命错误（含非 TTY 拒绝提示），`--verbose` 才打开诊断；`[worktree]`、`[恢复]`、模型解析 notes、配置警告与 `node:sqlite` 的 `ExperimentalWarning` 不得出现在默认 stderr。
- **OUT-CHANNEL-4**：`--verbose` 只在 stderr 增加诊断（原始工具名、错误码、指纹前缀、完整 14 态迁移），不改变 stdout 的任何字节。
- **OUT-CHANNEL-5**：交互 TUI 是终端屏幕程序，屏幕内容不受 headless 的“stdout 只放结果”约束；但它仍按 `channel` 语义区分正文与状态，并对去重、清理、非 TTY 直通负责。
- **OUT-CHANNEL-6**：stderr 上的每一行必须独立可读；脚本可以丢弃整条 stderr，丢弃后 stdout 仍是完整结果。

### 3.2 text 模式的 stdout / stderr 边界

**stdout（结果，可被脚本消费）**

- 流式正文增量；未流式时由终态结果块输出最终答复（已流式过则不复读 summary）。
- 改动文件清单：有改动列 `修改文件（N 个）` 与路径；无改动列 `未修改文件`（plan 模式写 `未修改文件（plan 模式）`）。
- 验证结果块：状态与逐项检查（中文标签与状态词）。
- 成功路径的下一步提示（如 `/diff` 查看完整改动）；plan 模式的计划步骤列表。

**stderr（诊断，可整体丢弃）**

- 全部 `status` 通道显示项（§4.3）。
- 终态脚注：`✓ 完成 · 模型调用 N · 工具 M · 输入 X / 输出 Y tokens · $Z · T`。
- 失败 / 取消 / 阻塞的结论行与恢复提示（如 `用 mod --resume <taskId> 继续`）。
- 非交互审批拒绝提示、心跳行、`--verbose` 诊断。

### 3.3 退出码

| 退出码 | 含义                                                                                                                                | 产生处                                   |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `0`    | 成功完成（`outcome.subtype === 'success'`，含零拒绝）                                                                               | `exitCodeFor()`                          |
| `1`    | 失败：`error_during_execution` / `error_max_budget_usd` / `error_max_turns` / `error_no_progress`、未得到 outcome、参数与子命令错误 | `exitCodeFor()`、`runCli()` 错误分流     |
| `2`    | 阻塞：`approval_required`、`cancelled`、或仍停在 `pendingApproval`                                                                  | `exitCodeFor()`（`EXIT_BLOCKED`）        |
| `130`  | 进程入口收到 `SIGINT`                                                                                                               | `main()` 的 `interrupted` 标志覆盖退出码 |

- **OUT-EXIT-1**：显示层不判断业务成败，不改写退出码；`exitCodeFor()` 是唯一映射。
- **OUT-EXIT-2**：不新增第 5 档退出码；具体失败原因由 `task.failed.payload.code` 与 JSON `subtype` 区分。
- **OUT-EXIT-3**：`130` 只由进程入口设置；`finally` 不调用 `process.exit`，保证 `ALT_SCREEN_OFF` / `SHOW_CURSOR` 刷出（现状 `src/cli/index.ts` 保留）。

### 3.4 机器可读格式冻结

- **OUT-FORMAT-1**：`JsonResult` 的字段名、顺序与 snake_case 现状冻结：`type`、`subtype`、`is_error`、`task_id`、`duration_ms`、`num_turns`、`result`、`total_cost_usd`、`usage`、`changed_files`、`permission_denials`、`validation?`、`pending_approval?`、`metrics`。本次重构不改名、不增删字段；审计 §8.4 的 camelCase 提议单列为版本化迁移，不并入。
- **OUT-FORMAT-2**：stream-json 每行 `JSON.stringify(event)` 原样输出（键序不变），末尾一行 `JSON.stringify(result)`；transient 不出现；行数 = 持久事件数 + 1。
- **OUT-FORMAT-3**：json 只在终态输出 `JSON.stringify(payload, null, 2)` 加换行。
- **OUT-FORMAT-4**：两个机器格式 renderer 不 import `project.ts`、`line.ts`、`output.ts`、`vocabulary.ts`；`buildJsonResult` 只依赖 contracts / runtime / observability 类型。

## 4. 显示项与投影契约

### 4.1 类型

以下形状为规范口径；P2 落地为 `output/presenters/types.ts`，改名或新增 kind 需同步本节与 §6 的矩阵。

```ts
export type DisplayChannel = 'body' | 'status' | 'result'

export type DisplayTone = 'plain' | 'success' | 'warning' | 'error' | 'dim'

export interface DisplayItemBase {
  taskId: string
  channel: DisplayChannel
  /** 同任务内单调递增，只用于排序断言与合并定位，不落库、不跨进程。 */
  displaySeq: number
}

export interface PlanStepView {
  status: 'pending' | 'in_progress' | 'done' | 'blocked'
  objective: string
  files: string[]
  risk: 'low' | 'medium' | 'high'
}

export interface ChangedFileView {
  path: string
  additions?: number
  deletions?: number
}

export interface FinalSummaryView {
  taskId: string
  exitCode: number
  subtype: string
  /** 任务模式：无改动时 plan 模式写 `未修改文件（plan 模式）`。 */
  mode: TaskMode
  summary?: string
  /** 正文已通过流式增量送到 body；为 true 时终态不复读 summary。 */
  omitSummary: boolean
  /** 改动文件；优先取 outcome，增删统计取自投影状态里记录的 `file.changed`。 */
  changedFiles: readonly ChangedFileView[]
  validation?: ValidationReport
  permissionDenials: readonly { toolName: string; reason: string }[]
  pendingApproval?: PendingApproval
  failure?: { code: string; text: string }
  cancel?: { reasonText: string; checkpointVersion?: number }
  usage?: BudgetUsage
  durationMs: number
}

export type DisplayItem = DisplayItemBase &
  (
    | { kind: 'status-line'; label: string; detail?: string; tone?: DisplayTone }
    | { kind: 'assistant-delta'; text: string }
    | { kind: 'assistant-closed' }
    | {
        kind: 'model-round'
        turn: number
        model: string
        durationMs: number
        inputTokens: number
        outputTokens: number
        toolCalls: number
        stopReason: string
      }
    | {
        kind: 'tool-started'
        callId: string
        tool: string
        displayName: string
        detail?: string
        category: ToolDisplayClass
      }
    | {
        kind: 'tool-progress'
        callId: string
        tool: string
        stream: 'stdout' | 'stderr'
        text: string
      }
    | {
        kind: 'tool-finished'
        callId: string
        tool: string
        displayName: string
        detail?: string
        category: ToolDisplayClass
        /** 契约原值透传（`succeeded` / `failed` / `timed_out` / `cancelled`）；色调由视图映射。 */
        status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled'
        durationMs: number
        command?: string
        resultSummary?: string
        errorCode?: string
        errorText?: string
        truncated?: boolean
      }
    | { kind: 'file-changed'; path: string; additions?: number; deletions?: number }
    | {
        kind: 'plan'
        updated: boolean
        revision: number
        summary?: string
        /** 载荷里的步骤总数（`payload.steps`）；`steps` 只包含能解析出结构的明细。 */
        stepCount: number
        steps: readonly PlanStepView[]
        done: number
        blocked: number
        planFilePath: string | null
        requiresApproval: boolean
      }
    | {
        kind: 'approval-requested'
        approvalId: string
        tool: string
        displayName: string
        detail?: string
        reasonText: string
        parameterHash: string
      }
    | {
        kind: 'approval-decided'
        approvalId: string
        tool: string
        displayName: string
        decision: string
        by: string
        allowed: boolean
      }
    | {
        kind: 'approval-expired'
        approvalId: string
        tool: string
        displayName: string
        expiresAt: string
      }
    | { kind: 'validation-started'; checkIds: readonly string[] }
    | {
        kind: 'validation-finished'
        status: ValidationReport['status']
        checks: number
        passed: number
        failed: number
        blocked: number
        skipped: number
        blockedChecks: readonly string[]
      }
    | { kind: 'retry'; attempt: number; maxRetries: number; delayMs: number; errorText: string }
    | { kind: 'warning'; text: string }
    | { kind: 'failure'; code: string; message: string; text: string }
    | { kind: 'cancelled'; reasonText: string; checkpointVersion?: number }
    | { kind: 'final'; view: FinalSummaryView }
    | { kind: 'generic'; eventType: string; payloadText: string }
  )

export interface TaskPresentationState {
  taskId: string
  /** assistant：有未闭合的助手段；tool：最近一项是工具；idle：其他。 */
  segment: 'idle' | 'assistant' | 'tool'
  /** 本任务已向 body 通道写过内容；决定 final.omitSummary。 */
  streamedBody: boolean
  /** 来自 task.created 的标题，供 task.started 行使用。 */
  title?: string
  /** 最近一次已展示的计划修订，用于抑制重复展开。 */
  lastPlanRevision: number
  /** 已记录的改动文件（去重，终态兜底）。 */
  changedFiles: ReadonlyMap<string, { additions?: number; deletions?: number }>
  /** 最近一次 `task.failed` 的失败摘要，供 `projectFinal` 填充 `view.failure`。 */
  failure?: { code: string; text: string }
  /** 最近一次 `task.cancelled` 的取消原因，供 `projectFinal` 填充 `view.cancel`。 */
  cancel?: { reasonText: string; checkpointVersion?: number }
  /** 下一个显示序号；投影自己递增，保证同任务内 `displaySeq` 从 0 连续（OUT-ORDER-3）。 */
  nextDisplaySeq: number
}

export interface ProjectionContext {
  mode: TaskMode
  verbose: boolean
}

export interface ProjectionResult {
  state: TaskPresentationState
  items: readonly DisplayItem[]
}

export function initialPresentationState(taskId: string): TaskPresentationState

export function projectEvent(
  state: TaskPresentationState,
  event: TaskEvent,
  ctx: ProjectionContext,
): ProjectionResult

export function projectTransient(
  state: TaskPresentationState,
  event: TransientUiEvent,
  ctx: ProjectionContext,
): ProjectionResult

export function projectFinal(
  state: TaskPresentationState,
  result: DriveResult,
  ctx: ProjectionContext,
): ProjectionResult
```

### 4.2 投影规则

- **OUT-PROJ-1**：投影是纯函数——不触 IO、不读 `Date.now()` / `process.env` / 终端宽度，时间只取事件 `timestamp` 或 `result.durationMs`；状态显式传入，同输入序列得到逐项相同的 `items` 与 `state`。
- **OUT-PROJ-2**：`projectEvent` 是 `TaskEventType` 的穷尽 `switch`，保留 `never` 哨兵；`event.type` 不在 `TASK_EVENT_TYPES` 时产出 `generic` 项（`payloadText` 用 `safeJson`），不吞事件。
- **OUT-PROJ-3**：投影不修改事件与载荷（不得就地排序、补字段、删字段）；显示项里的字符串是拷贝或派生值。
- **OUT-PROJ-4**：投影不抛异常：载荷字段用类型守卫读取，缺失按空串/省略处理；投影自身意外异常由 controller `try/catch` 兜底为一条 `generic` 项并计数（OUT-GUARD-9），不冒泡到 driver。
- **OUT-PROJ-5**：持久化的 `agent.message_delta` 恒不产出显示项（正文只由 transient 产出，避免重复）；`projectTransient` 只接受 `agent.message_delta`，`text` 为空串时不产出项。
- **OUT-PROJ-6**：助手段状态机——初始 `idle`；非空 `assistant-delta` 置 `assistant` 并置 `streamedBody = true`；到达 `model.responded`、`tool.started`、`approval.required`、`task.failed`、`task.cancelled`、`task.completed`、`projectFinal` 时，若 `segment === 'assistant'` 先产出 `assistant-closed`，再产出该事件自己的项；`task.started` 把段置 `idle`。
- **OUT-PROJ-7**：`projectFinal` 产出且只产出一条 `final` 项（`channel: 'result'`），字段来自 `DriveResult` 与 `state`：`omitSummary = state.streamedBody`，`changedFiles` 优先取 `outcome.changedFiles`、为空时用 `state.changedFiles` 的键兜底。`final` 之后 lane 置 closed，迟到事件忽略。

### 4.3 通道对照

| kind                                                                                                                                        | channel                         | 行式 text 去向                              |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------- |
| `assistant-delta`                                                                                                                           | `body`                          | stdout                                      |
| `assistant-closed`                                                                                                                          | `body`（无输出）                | 无；仅 TUI 视图用来闭合流式消息             |
| `plan`                                                                                                                                      | `result`（plan 模式）/ `status` | plan 模式 stdout（结果块）；其他模式 stderr |
| `final`                                                                                                                                     | `result`                        | stdout 结果块 + stderr 脚注                 |
| `status-line`、`model-round`、`tool-*`、`file-changed`、`approval-*`、`validation-*`、`retry`、`warning`、`failure`、`cancelled`、`generic` | `status`                        | stderr（`tool-progress` 无行）              |

### 4.4 顺序与分段

- **OUT-ORDER-1**：同一任务内，显示顺序等于事件到达顺序。transient 与持久事件共用同一条 FIFO：`model-call.ts` 在 `yield` 后续持久事件之前同步回调 `onTransientEvent`，因此同一区间内的 delta 必先于其后的 `model.responded` / `tool.started`。
- **OUT-ORDER-2**：助手段关闭项（`assistant-closed`）必须排在任何工具、审批、终态项之前（OUT-PROJ-6）；任何视图都不得把工具行插进未闭合的助手段落。
- **OUT-ORDER-3**：一条事件产出多项时按 `items` 数组顺序连续派发，不重排、不交错；`displaySeq` 每任务从 0 单调递增。
- **OUT-ORDER-4**：stdout 与 stderr 各自 FIFO；进程内按到达顺序写入，`2>&1` 合并后的跨流相对顺序由操作系统调度决定，本规范不作保证。需要严格顺序的消费者使用 `stream-json` 或 TUI。
- **OUT-ORDER-5**：TUI 消息键保持现状——assistant 为 `assistant:${taskId}:${turn}`，tool 为 `tool:${taskId}:${callId}`；`assistant-closed` 把同任务内 `streaming` 状态的 assistant 消息置 `completed`（全屏现状在 `tool.started` 时做的事上移到投影驱动）。

### 4.5 并发任务隔离

- **OUT-ISO-1**：controller 以 `Map<taskId, Lane>` 管理；lane 持有 `{ state, queue, closed }`（delta 合并与 progress 覆盖体现在队尾条目上）；lane 之间不共享任何可变状态。
- **OUT-ISO-2**：TUI 的 `activeTools`、`toolDetailByCall`、`progressByCall` 键保持 `${taskId}:${callId}`；去重窗口键保持 `${taskId}:${eventId}`（transient 合成键 `${taskId}:transient:${n}`）。
- **OUT-ISO-3**：子代理事件与主任务同 `taskId`（`parentCallId` 非空），不另开 lane；显示层可据 `parentCallId` 折叠，但不得改变顺序与归属。
- **OUT-ISO-4**：同一 `taskId` 不并行两个 lane；`session.drive` 结束后 `final + flush` 完成即释放 lane。

## 5. 词表与格式

### 5.1 阶段标签（14 态）

| 契约值              | 中文标签 | 契约值       | 中文标签 |
| ------------------- | -------- | ------------ | -------- |
| `queued`            | 排队中   | `paused`     | 已暂停   |
| `initializing`      | 初始化中 | `cancelling` | 取消中   |
| `exploring`         | 分析代码 | `completed`  | 已完成   |
| `planning`          | 规划中   | `failed`     | 已失败   |
| `awaiting_approval` | 等待审批 | `cancelled`  | 已取消   |
| `executing`         | 执行中   | `expired`    | 已过期   |
| `validating`        | 运行验证 |              |          |
| `repairing`         | 修复中   |              |          |

任务模式：`ask` 问答、`plan` 计划、`edit` 编辑、`autopilot` 自动。

- **OUT-WORD-1**：用户面默认不出现裸枚举（`queued`、`executing`、`succeeded`、`not_run`、`model_requested` 等）；中文标签只在 `vocabulary.ts` 定义。原始值只允许出现在 `--verbose`、`stream-json` 与 JSON。
- **OUT-WORD-2**：`task.status_changed` 在 text 行式只输出节点状态：`queued`、`awaiting_approval`、`paused`、`cancelling`、`expired` 各一行中文标签；中间态（`initializing`、`exploring`、`planning`、`executing`、`validating`、`repairing`）由模型行、工具行、验证行与看板阶段表达，不单独出行；进入 `completed` / `failed` / `cancelled` 由对应终态事件与 `final` 表达，不重复。`--verbose` 打印全部迁移 `[状态] from → to`。TUI 的 `task.status_changed` 只驱动 spinner 与看板，不写历史。

### 5.2 工具显示名

| 工具                   | 显示名        | 看板类别（`classifyTool`） |
| ---------------------- | ------------- | -------------------------- |
| `repo.read_file`       | 读取文件      | read                       |
| `repo.list_files`      | 列出目录      | read                       |
| `repo.search_text`     | 搜索代码      | read                       |
| `repo.symbols`         | 查符号        | read                       |
| `repo.definition`      | 查定义        | read                       |
| `repo.impact`          | 查影响        | read                       |
| `repo.dependencies`    | 查依赖        | read                       |
| `repo.git_status`      | 查看 Git 状态 | read                       |
| `repo.read_diff`       | 查看差异      | read                       |
| `tool_search`          | 查找工具      | read                       |
| `repo.edit_file`       | 修改文件      | edit                       |
| `repo.write_file`      | 写入文件      | edit                       |
| `repo.apply_patch`     | 应用补丁      | edit                       |
| `repo.git_stage`       | 暂存改动      | other                      |
| `repo.git_commit`      | 提交改动      | other                      |
| `command.run`          | 运行命令      | command                    |
| `test.run`             | 运行测试      | command                    |
| `plan.enter_plan_mode` | 进入计划模式  | other                      |
| `plan.exit_plan_mode`  | 退出计划模式  | other                      |
| `agent.spawn`          | 派生子代理    | other                      |

- **OUT-WORD-3**：默认行只显示中文显示名与目标（`detail`）；原始工具名（`repo.read_file` 等）只出现在 `--verbose` 与 `stream-json`。MCP 工具与表外工具原样显示工具名，不翻译、不猜测。

### 5.3 计数与单位

| 概念         | 格式                               | 示例                     |
| ------------ | ---------------------------------- | ------------------------ |
| 模型调用次数 | `模型调用 <n>`（禁用“轮次”）       | `模型调用 2`             |
| 工具调用次数 | `工具调用 <n> 次`；脚注 `工具 <n>` | `工具调用 1 次`          |
| token        | `formatUsageTokens`                | `输入 4.8k / 输出 128`   |
| 金额         | 美元符号 + 4 位小数                | `$0.0162`                |
| 耗时         | 一位小数秒；≥60s 用 `Xm YYs`       | `0.4s`、`1.5s`、`1m 05s` |
| 退出码       | `退出码 <n>`                       | `退出码 1`               |

- **OUT-WORD-4**：`usage.rounds` / `num_turns` 字段名不改（OUT-FORMAT-1），只在人读文案里叫“模型调用”。

### 5.4 截断、缩进与符号

| 项               | 上限                                         | 超出后的写法                 |
| ---------------- | -------------------------------------------- | ---------------------------- |
| 任务标题（行式） | 80 字符                                      | `…`                          |
| 命令行           | 200 字符                                     | `…（完整命令见日志/审批卡）` |
| 路径             | 120 字符                                     | `…`                          |
| 原因/失败摘要    | 120 字符                                     | `…`                          |
| diff 预览        | 40 行 / 4 个 hunk（仅 `--verbose` 与审批卡） | `… 省略 N 行`                |
| 计划步骤         | text 前 5 条；TUI 前 20 条                   | `… 还有 N 条`                |

- **OUT-WORD-5**：一条事件一行，缩进每级 2 空格、最多 2 级；状态行不折行（超宽截断字段，不把一行拆成多行，保证按行可解析）；正文折行交给 Markdown / 流式视图。
- **OUT-WORD-6**：符号集——TTY 可用 `✓ ✗ ⚠ ⏸ → ■ ▤ ✦` 与调色板；非 TTY（或 `NO_COLOR`）不输出任何 ANSI / SGR 与 emoji，改用中文词或 ASCII（`完成` / `失败` / `注意` / `→`）。TUI 层符号统一取 `src/cli/ui/shared/symbols.ts` 的 Unicode / ASCII 两套符号表，由 `src/cli/ui/shared/capabilities.ts` 的能力探测决定选哪套（旧版 Windows 控制台、`TERM=dumb`、`MOD_AGENT_TERM=ascii` 走 ASCII）；颜色档位同样由能力探测给出（16 / 256 / 真彩）。
- **OUT-WORD-7**：来自事件载荷的文本（标题、路径、`detail`、`errorMessage`、`reason` 等）写入终端前剥除 ANSI 序列与 C0/C1 控制字符；模型正文经 Markdown 渲染前同样剥除控制字符（保留换行与制表符）。事件对象本身不改。

### 5.5 终态摘要版式

text 行式的终态结果块（stdout）按以下顺序输出；TUI 的 `final` 视图使用同一 `FinalSummaryView`、同字段、同顺序、同词表：

1. 最终答复：仅当未流式输出过（`omitSummary === false`）时输出 `summary`。
2. 改动文件：有改动 → `修改文件（N 个）：`，逐行缩进 2 空格写 `- <path>`（已知增删时行尾追加 `· +N/-M`）；无改动 → `未修改文件`（plan 模式 `未修改文件（plan 模式）`）。
3. 验证结果：`验证结果：<通过|未通过|部分完成|未运行验证>`，逐项缩进 2 空格写 `✓ <检查名> · 通过`、`✗ <检查名> · 未通过（退出码 N）`、`⚠ <检查名> · 被策略跳过，不算通过`、`- <检查名> · 未运行`；失败项附失败摘要。
4. 阻塞/等待审批：`⏸ 等待审批：<显示名> <detail>（<approvalId>）`，下一行 `下一步：在交互终端运行 mod --resume <taskId> 批准后继续`。
5. 被拒绝的动作（`permission_denials` 非空）：`被拒绝的动作：`，逐行缩进 2 空格写 `- <toolName>：<reason>`。

终态脚注（stderr 一行，text；TUI 为最后一行）以 `·` 分隔，顺序固定：

`<结论标记> · 模型调用 N · 工具 M · 输入 X / 输出 Y tokens · $Z · T`

结论标记四选一，互斥且不共用句子：`✓ 完成`、`✗ 失败`、`■ 已中断`、`⏸ 阻塞`。判定次序：有取消（`cancel` / `subtype === 'cancelled'`）→ `■ 已中断`；有等待审批或 `exitCode === 2` → `⏸ 阻塞`；`exitCode === 0` → `✓ 完成`；其余 → `✗ 失败`。`usage` 缺省（构造结果未带预算对象）时省略统计段，脚注退化为 `<结论标记> · <耗时>`。

- **OUT-WORD-8**：失败、取消、阻塞三套文案互斥：失败给 `<formatTaskFailure 文案>（<CODE>）` 与下一步；取消给检查点版本与 `mod --resume <taskId>`；阻塞给 `<tool> <detail>（<approvalId>）` 与批准方式。行式 REPL 不再在 `final` 之后追加第二条结论（现状 `repl.ts:389–393`）。
- **OUT-WORD-9**：text 与 TUI 的终态摘要只能来自 `projectFinal`；任一视图不得新增或省掉字段。

## 6. 事件映射矩阵

- **OUT-MAP-1**：下表 26 类契约事件在三个视图的映射为规范。`stream-json` 对所有事件一律 `JSON.stringify(event)` 原样一行；`json` 对过程事件一律静默——两列全局一致，不逐行重复。
- **OUT-MAP-2**：`TASK_EVENT_TYPES` 新增类型时，必须同时更新本表、`project.ts` 的穷尽分支与 `tests/cli/output-spec.test.ts`，缺一即失败。
- **OUT-MAP-3**：“无行”表示不向用户面输出，事件仍原样进入 `stream-json`；括号里的 `--verbose` 行为只在 `ctx.verbose` 为真时生效。

下表的行式 text 列除注明 `body → stdout` 外均为 `status`（stderr）；`detail` 缺省时该占位省略。

| 事件                               | 行式 text（默认）                                                                                                                                                                                                | scrollback TUI                                                                                                        | fullscreen TUI              |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `task.created`                     | 无行（记录 `title` 供 `task.started` 使用）                                                                                                                                                                      | 看板标题；不写历史                                                                                                    | 标题栏/看板                 |
| `task.queued`                      | 无行（`--verbose`：`排队中 · <queueReasonLabel>`）                                                                                                                                                               | 看板阶段 `排队中`                                                                                                     | 同左                        |
| `task.started`                     | `任务 <taskId> 开始：<title≤80>`                                                                                                                                                                                 | 开始计时、看板 `分析代码`，不写历史                                                                                   | 同左                        |
| `task.environment`                 | 无行（`--verbose`：`运行指纹 <configFingerprint 前 12 字符，超出带 …> · 模型 <model>`）                                                                                                                          | 忽略                                                                                                                  | 忽略                        |
| `task.status_changed`              | 仅 §5.1 节点白名单各一行；其余无行                                                                                                                                                                               | 只驱动 spinner / 看板阶段，不写历史                                                                                   | 同左                        |
| `task.paused`                      | `已暂停`                                                                                                                                                                                                         | 看板 `已暂停`                                                                                                         | 同左                        |
| `task.plan_ready`                  | `▤ 计划已提交（<steps> 步）` + 计划文件路径；plan 模式进结果块（stdout）并列出前 5 条步骤，每行缩进 2 空格、`1. <objective> · <风险>` 格式                                                                       | 历史：摘要 + 前 20 条步骤                                                                                             | 同左（消息/历史）           |
| `task.plan_updated`                | `▤ 计划更新 v<revision> · <done>/<steps> 完成`                                                                                                                                                                   | 只更新看板                                                                                                            | 同左                        |
| `tool.started`                     | `→ <显示名> <detail>`（`--verbose` 附原始工具名）                                                                                                                                                                | 看板活动 + spinner；不写历史                                                                                          | spinner；read/edit 不建消息 |
| `tool.progress`                    | 无行                                                                                                                                                                                                             | 命令尾部/看板活动；失败时保留尾部                                                                                     | 追加到 tool 消息（有界）    |
| `tool.completed`                   | 成功：`✓ <显示名> <detail> · <耗时>`（命令附 `· <resultSummary>`；写类工具成功无行，由 `file.changed` 行表达）；失败：`✗ <显示名> <detail> · <退出码 N · ><errorText>`（`--verbose` 附原始工具名与 `errorCode`） | read/edit 聚合进看板；command 成功 `✓ 运行 <command> · <summary> · <耗时>`，失败 `✗ …` + 原因下一行；其他工具成功一行 | 同左（维护 tool 消息状态）  |
| `model.requested`                  | 无行；等待 ≥5s 由心跳行接替（OUT-FLOW-7）；`--verbose`：`模型调用 <turn> 请求：<model> · <messages> 条上下文 · <tools> 个工具 · 流式/非流式`                                                                     | spinner `等待模型响应 · 模型调用 <turn> · <model>`                                                                    | 同左                        |
| `model.responded`                  | `模型调用 <turn> · <model> · <耗时>`（`toolCalls > 0` 附 `· <n> 个工具调用`）                                                                                                                                    | 关闭助手段；spinner 转等待/处理中                                                                                     | 同左                        |
| `agent.message_delta`（transient） | `body → stdout`：正文增量                                                                                                                                                                                        | `✦ AI 回复` Markdown 流                                                                                               | assistant 消息流式更新      |
| `agent.message_delta`（持久）      | 无行                                                                                                                                                                                                             | 无（已由 transient 渲染）                                                                                             | 无                          |
| `approval.required`                | `⏸ 等待审批：<显示名> <detail>（<approvalId>）· <中文原因>`                                                                                                                                                      | 停 spinner、闭合助手段；审批卡由 `approval.ts` 打印，历史不重复                                                       | 同左                        |
| `approval.decided`                 | `✓ 已允许：<显示名> <detail>` / `✗ 已拒绝：<显示名> <detail>`                                                                                                                                                    | 一行 `✓ 审批：<显示名> · 已允许/已拒绝`                                                                               | 同左                        |
| `approval.expired`                 | `⚠ 审批已过期：<显示名> · 截止 <expiresAt>`                                                                                                                                                                      | 一行警告                                                                                                              | 同左                        |
| `file.changed`                     | `✓ 修改 <path> · +N/-M`（缺统计时省略）                                                                                                                                                                          | 只更新看板与摘要，不逐文件写历史                                                                                      | 同左                        |
| `validation.started`               | `… 运行验证：<检查名列表>`                                                                                                                                                                                       | spinner `运行验证 · <检查名>`，不写历史                                                                               | 同左                        |
| `validation.completed`             | 非 `passed`：`✗/⚠ 验证未通过 · 失败 <failed> / 被跳过 <blocked>`；`passed`：无行（结论进终态结果块）                                                                                                             | 同左；更新看板                                                                                                        | 同左                        |
| `checkpoint.created`               | 无行（`--verbose` 一行；`/status` 与恢复提示可见版本）                                                                                                                                                           | 看板/忽略                                                                                                             | 忽略                        |
| `task.warning`                     | `⚠ <describeTaskWarning 文案>`                                                                                                                                                                                   | 历史一行                                                                                                              | 同左                        |
| `task.completed`                   | 无行（终态由 `final` 输出）                                                                                                                                                                                      | 停 spinner、闭合助手段、清看板                                                                                        | 同左                        |
| `task.failed`                      | `✗ 任务失败：<formatTaskFailure 文案>（<CODE>）`                                                                                                                                                                 | 一行同文案；停 spinner、清看板                                                                                        | 同左                        |
| `task.cancelled`                   | 有检查点：`■ 已中断 · 检查点 v<N> · 继续用 mod --resume <taskId>`；否则 `■ 任务已取消：<reason>`                                                                                                                 | 一行同文案                                                                                                            | 同左                        |
| `retry.api`                        | `… 模型请求失败，<delay 秒>后重试（<attempt>/<maxRetries>）`（`--verbose` 附原始错误）                                                                                                                           | spinner 单行，不写历史                                                                                                | 同左                        |

## 7. 背压与传输

- **OUT-FLOW-1**：`onEvent` / `onTransient` 入队即返回：不做任何 IO 等待，不在回调里读文件、拼大字符串或 `await`。runtime 生成器的拉式背压保持不变——消费端仍在 `driveTask` 的循环里逐条 `iterator.next()`，终端慢不阻塞主循环，也不丢事件。
- **OUT-FLOW-2**：队列分三级，同一 lane 内按到达顺序保序合并：

  | 级别     | 范围                           | 策略                                                                                                                                                                                          |
  | -------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | fact     | 除下面两级外的全部项与 `final` | 不丢弃、不合并；按序派发                                                                                                                                                                      |
  | delta    | `assistant-delta`              | 合并到队尾相邻 delta 条目；窗口由 `deltaFlushMs` 控制（默认 50ms），在“下一条非 delta 项入队前 / 窗口到期 / `flush()`”时写出。P2 行式适配器曾显式传 0（入队即写）保持零变化，P4 起已切回 50ms |
  | progress | `tool-progress`                | 每 lane 按 `callId` 只保留最新一条，覆盖旧值；下一条 fact 或 `flush()` 前只写最新                                                                                                             |

- **OUT-FLOW-3**：写端（writer）向 `io.out` / `io.err` 写入；底层流 `write` 返回 `false` 时置 `paused` 并等待 `drain` 事件恢复，期间队列继续接收，不忙等、不轮询、不丢 fact。
- **OUT-FLOW-4**：写端监听流 `error`（含 `EPIPE`）；命中后置 `degraded`，停止派发并丢弃后续显示输出，不抛异常、不终止任务；`DriveResult`、事件表与退出码不受影响。
- **OUT-FLOW-5**：内存边界——fact 队列与任务事件数同阶，不设硬丢弃；delta 为 O(1)/任务；progress 为 O(1)/callId；TUI 历史保留 `MAX_TUI_ENTRIES = 1000` 与单条 `MAX_LOG_LINE_CHARS = 16000`；全屏整帧重绘保持 40ms 节流。
- **OUT-FLOW-6**：排空协议——`final` 入队后 lane 置 `closed`；`renderer.flush()` 在该 lane 全部项已交给目标流且 writer 不在 `paused`（或已 `degraded`）时 resolve；`session.drive` 在 `final()` 后 `await renderer.flush?.()` 再返回。`flush` 只等流排空，不接入信号处理；二次 Ctrl-C 的强制退出不依赖它。
- **OUT-FLOW-7**：心跳（仅行式 text）——`model.requested` 入队后启动计时器：等待 5s 输出第一条 `… 等待模型响应（已 5s，Ctrl-C 取消）`，此后每 10s 一条；`model.responded`、`retry.api`、`tool.started`、终态、`flush` 时清除。计时器 `unref()`，回调只入队一行，不触碰 runtime。控制器在 P2 已实现并有 fake timers 测试（OUT-TEST-11），P4 起行式适配器已默认接线开启。

## 8. 终端、resize 与退出清理

- **OUT-TERM-1**：宽度只在视图层参与：折行/截断在渲染时刻读取列数（`TuiOptions.columns` 或 `process.stdout.columns`），不跨帧缓存列数。全屏与滚动历史两种 TUI 的动态区都交给 Ink 重绘；滚动历史只把已提交的静态行放进带 key 的 `<Static>`（每 180 行换 key 限制内存），流式半行在动画开启时按 `partialFrameMs`（缺省 40ms）合并帧后刷新动态区，半行按列宽折行并截去尾部空白，不依赖终端行尾挂起换行。
- **OUT-TERM-2**：resize 处理——全屏监听 `process.stdout` 的 `resize`，去抖 50ms 后整帧重绘并清理 timer；scrollback 通过 `TuiOptions.subscribeResize`（缺省在真实 TTY 上挂 `process.stdout` 的 `resize`）监听，去抖 50ms 后重算宽度、重写流式半行与 spinner 面板并触发 Ink 重绘。测试沿用 `TuiOptions.columns/rows/attachResize/animate:false` 注入并关闭真实监听，或注入 `subscribeResize` / `capabilities`。
- **OUT-TERM-3**：重绘顺序固定为“擦除活动面板/部分行 → 写出新行并冲刷待写 delta → 重画面板”；`ask` / `select` / 忙时输入与审批交互期间暂停 spinner 与重绘，恢复后按最新状态重画，不重放被跳过的中间帧；运行中到达的 delta 在恢复前不写进已部分重绘的帧。
- **OUT-TERM-4**：退出清理顺序——停全部 timer（spinner / retry / 心跳 / 帧调度）→ `flush` lane →（真实 TTY 且全屏）`SHOW_CURSOR + ALT_SCREEN_OFF` → `base.close()`；`close()` 幂等，重复调用无输出、无异常。
- **OUT-TERM-5**：控制序列只对真实 TTY 输出：`restoreTerminal()` 保持 `process.stdout.isTTY` 判断；`createTuiIo` 的非 TTY 直通分支不动；非 TTY 输出不出现 ANSI / OSC（含终端标题）。
- **OUT-TERM-6**：信号处理保持现状——首次 SIGINT：`abort()` + `io.close()`（挂起的 `ask()` 返回 `null`）；第二次：`restoreTerminal(); io.close(); process.exit(130)`；`finally` 中 `restoreTerminal()` + `io.close()`；`exitCode = interrupted ? 130 : code`。
- **OUT-TERM-7**：全屏布局与主题——顶部在 `rows >= 22` 且 `columns >= logo 宽` 时显示大 logo（Unicode 块字 6 行 / ASCII 4 行，`palette.logo` 着色），否则退回单行标题；头部信息行与帮助行、底部三行圆角边框输入框（`symbols.box*`，ASCII 回退为 `+-|`）与常驻状态栏（`模型 · 模式 · CPU/内存 · /help 命令 · Ctrl-C 中断`）固定占位，正文按剩余行数从尾部取可见窗口并**顶部对齐**（不足一屏的空白留在底部），空行与看板行一律补齐到列宽（空格/样式化文本），避免新帧只写 `\r\n` 留下上一帧残影。布局、备用屏幕、整帧重绘、自动折行与光标由 Ink 接管（`ui/tui/fullscreen/io.ts` 以 `render(..., { alternateScreen: true, interactive: true })` 挂载 `App`，`ui/tui/fullscreen/model.ts` 纯函数负责宽度裁剪、视口收集、光标坐标与行补齐）；非输入状态隐藏光标，读输入时用 `useCursor().setCursorPosition()` 定位到输入框提示符/行内光标处。用户输入以 `role: 'user'` 消息进对话区，渲染为整行 `palette.userBand` 背景带；助手回复无 `[assistant · …]` 等角色前缀，`agent.message_delta` 流式时行尾跟 `symbols.cursor`；`model.requested/responded`、`task.status_changed/started/environment`、`file.changed`、`validation.*`、`checkpoint.created`、`retry.api`、`task.plan_ready/updated`、`task.completed/failed/cancelled` 等内部生命周期事件只驱动看板、spinner 与终态摘要，不写入对话消息；`final()` 先收起看板再追加摘要。真实终端的输入与审批选择菜单由 Ink `useInput` 接管（`ui/tui/input/keys.ts` 归一化按键、`ui/tui/input/line-editor.ts` 做行编辑：左/右/Home/End、Backspace/Delete、`Ctrl-U`、历史、`Ctrl-C` 发 SIGINT、`Ctrl-D` 结束；审批菜单支持 `↑/↓`、数字键与 `Esc`），不再让 readline 在屏幕中部的输入框里发送 `\x1b[0J` 清屏；输入流不支持 raw 模式（无 `isTTY` / `setRawMode`，如内存测试替身）时关闭 `useInput`，`ask` 回落 `base.ask('')`、`select` 回落 `base.select`。CPU / 内存由 `ui/tui/system-load.ts` 用 `os.cpus()` 差值与 `os.totalmem/freemem` 采样（默认 1s，`unref()`，`close()` 停止；测试可注入 `TuiOptions.systemLoad`）；`/theme` 经 `TuiIo.setTheme` 重建 palette 并整帧重绘。

## 9. 测试与验收矩阵

| 编号        | 断言（用户可观察）                                                                                                                                                 | 测试位置                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| OUT-TEST-1  | 同一 fixture 事件序列在五个输出面（text 行式、scrollback、fullscreen、json、stream-json）各有一份 golden，换词表或换顺序会红                                       | `tests/cli/presenters.test.ts`、`renderers.test.ts`、`cli-render.test.ts`、`tui.test.ts` |
| OUT-TEST-2  | json 与 stream-json 输出与改造前基线逐字节相等；stream-json 行数 = 持久事件数 + 1，无 transient 行                                                                 | `tests/cli/output-compat.test.ts`（P2 新增，基线在改造前采集并冻结）                     |
| OUT-TEST-3  | 深度冻结的事件对象经 renderer 后，收到的原始事件序列与基线一致，对象未被修改                                                                                       | `tests/cli/output-compat.test.ts`                                                        |
| OUT-TEST-4  | 含 `delta → 持久 delta → responded → tool.started → completed → delta → failed` 的 fixture：`assistant-closed` 在 `tool.started` 之前，输出顺序与到达顺序一致      | `tests/cli/presenters.test.ts`                                                           |
| OUT-TEST-5  | `TASK_EVENT_TYPES` 每个成员在 `project.ts` 有分支、在 §6 表有行（显式期望表驱动）                                                                                  | `tests/cli/output-spec.test.ts`（新增）                                                  |
| OUT-TEST-6  | 两个任务交错事件时 lane 状态、输出、TUI 消息 id 与 progress 键互不串                                                                                               | `tests/cli/output.test.ts`（新增）、`tests/cli/tui.test.ts`                              |
| OUT-TEST-7  | 注入慢 writer（首次 `write` 返回 `false`、延迟后 `drain`）：期间事件全部消费、最终结果与 `exitCode` 与正常 writer 相同；delta 已合并、progress 只留最新、fact 未丢 | `tests/cli/output.test.ts`                                                               |
| OUT-TEST-8  | memory io 分通道：headless text 的 stdout 不含状态前缀、用量、`$`；用量脚注在 stderr 末行；json / stream-json 默认 stderr 为空                                     | `tests/cli/cli.test.ts`、`tests/cli/renderers.test.ts`                                   |
| OUT-TEST-9  | resize 中途改列数后面板无残留行；`close()` 两次无异常且第二次无输出；两次 SIGINT 退出码 130 且输出 `SHOW_CURSOR+ALT_SCREEN_OFF`                                    | `tests/cli/tui.test.ts`、`tests/cli/cli-io.test.ts`                                      |
| OUT-TEST-10 | writer 抛错、投影遇畸形载荷：均不抛到 driver，`DriveResult`、事件表、退出码与无 UI 基线一致                                                                        | `tests/cli/output.test.ts`                                                               |
| OUT-TEST-11 | fake timers 下等待 ≥5s 输出首条心跳、每 10s 一条，`model.responded` 后不再输出                                                                                     | `tests/cli/output.test.ts`、`tests/cli/output-model.test.ts`                             |

每个阶段收尾跑对应定向测试，全部阶段完成后跑 `pnpm run typecheck`、`pnpm test`、`pnpm run lint`；改动只落在 `src/cli/` 时不要求 `pnpm run eval`，若顺带触碰 `src/runtime/` 则按 AGENTS.md §7 补跑。

## 10. 实施分期

| 阶段 | 范围                                                                                                                   | 主要规则                         | 完成条件                                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------ |
| P2   | 投影与传输骨架：`types`/`vocabulary`/`project`/`line`/`output`；旧 presenter 改为委托；json 系不动；新增兼容与规范测试 | §2、§4、§7、§9                   | 五面 golden 与改造前一致（通道迁移尚未启用）；OUT-TEST-2/3/5/10 通过，无用户可见变化 |
| P3   | S1 终态与生命周期（`task.*`、`final`）                                                                                 | §3、§5.1、§5.5、§6（task 行）    | 用量行迁到 stderr；任务行与终态摘要合一；行式 REPL 去重                              |
| P4   | S2 模型与 assistant 段（`model.*`、transient/持久 delta）                                                              | §5.3、§6（model 行）、OUT-FLOW-7 | 段边界与心跳落地                                                                     |
| P5   | S3 工具与文件（`tool.*`、`file.changed`、`checkpoint.created`）                                                        | §5.2、§6（tool/file 行）         | 中文显示名；写类工具成功不重复出行                                                   |
| P6   | S4 计划、审批、验证、重试、警告、失败、取消                                                                            | §5.5、§6（其余行）               | 文案与词表收口；失败/取消/阻塞三套互斥                                               |
| P7   | 删除旧域 presenter，`presentTextEvent` / `renderEventText` 只留委托                                                    | §2                               | 现有导出与调用方不变                                                                 |
| P8   | scrollback TUI 改为消费 `DisplayItem`，补 resize 监听                                                                  | §6、§8                           | 词表与 text 同源；resize、close、SIGINT 回归通过                                     |
| P9   | fullscreen TUI 改为消费 `DisplayItem`，resize 去抖与清理顺序                                                           | §6、§8                           | 去重、40ms 节流、resize、清理回归通过                                                |

## 11. 现状差异

以 `b0b3a52` 为基线记录的现状与规范差距，由 P2–P9 逐项消除：

| 现状（位置）                                                                                                                                                                                                      | 违反规则                 | 消除阶段                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------ |
| text 终态把摘要与用量行一起写 stdout（`output/presenters/result-presenter.ts` 的 `renderFinalText`、`output/renderers/text-renderer.ts` 的 `final`）                                                              | OUT-CHANNEL-2            | P3                                                     |
| 状态、工具、模型、验证行输出裸枚举与原始工具名（`task-presenter.ts`、`tool-presenter.ts`、`model-presenter.ts`、`validation-presenter.ts`）                                                                       | OUT-WORD-1/2/3           | P3–P6（task/model 已切换，tool/validation 待 P5–P6）   |
| 每个 `task.status_changed` 迁移都出一行、`checkpoint.created` 每轮一行、`model.requested` 暴露上下文与工具计数、`model.responded` 带 `stopReason`                                                                 | OUT-WORD-2、§5.3、§6     | P3–P6（status_changed/model 已切换，checkpoint 待 P5） |
| text 与 TUI 各写一套终态摘要：`renderFinalText` 与 `tui/shared.ts` 的 `buildFinalSummary` 字段、符号、阻塞文案不一致                                                                                              | OUT-PIPE-1、OUT-WORD-8/9 | P3                                                     |
| 两条 TUI 各自按 `event.type` 写文案（`tui/scrollback/index.tsx` 的滚动历史与 `tui/fullscreen/io.ts` 的全屏两个事件入口），仅 `describeTaskWarning` 共享                                                           | OUT-PIPE-1/2             | P8–P9                                                  |
| `onEvent` 同步直写 `io.err` / `io.out`，无队列、无 `drain`、无 EPIPE 处理（`output/renderers/text-renderer.ts`、`io.ts`）                                                                                         | OUT-GUARD-5、§7          | P2                                                     |
| scrollback TUI resize 监听与 fullscreen resize 去抖（scrollback 在 `ui/tui/scrollback/index.tsx` 订阅 resize 去抖 50ms 后重写动态区并触发 Ink 重绘；fullscreen 在 `ui/tui/fullscreen/io.ts` 去抖后触发 Ink 重绘） | OUT-TERM-1/2             | 已消除                                                 |
| 行式 REPL 在 `final` 之后追加“任务被中断或卡在审批上…” / “任务未成功完成（退出码 N）”，与终态重复且不区分失败/取消/阻塞（`repl.ts`）                                                                              | OUT-WORD-8               | P3                                                     |
| `json` / `stream-json` 模式下 stderr 默认不静默（模型解析 notes、`[worktree]`、`[恢复]`、配置警告直接写 `io.err`），`ExperimentalWarning` 未过滤                                                                  | OUT-CHANNEL-3            | P3                                                     |
