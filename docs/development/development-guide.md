# Development Guide · 改动现有代码的手册

> 本文面向要改 `src/` 的人：入口在哪、加一个能力要动哪几个文件、改完跑什么。它不是"从零写一个 agent"的教程——Runtime、Policy、Store、工具层都已经在跑。
>
> 分工：为什么这样分层读 [architecture.md](./architecture.md)；每层能依赖谁读 [architecture-layers.md](./architecture-layers.md)；每个目录放什么、还欠什么读 [codebase-map.md](./codebase-map.md)；还没做的事读 [roadmap.md](../roadmap.md)。

## 0. 一次任务经过谁

```text
mod <prompt>                  cli/main.ts → cli/index.ts（runCli：装配 + 解析 + 退出码分流）
  → cli/commands/main.ts       参数注册（commander 只做解析）
  → cli/execute/main.ts        参数 → 配置 → provider → 一次会话
  → cli/session.ts             CliSession = AgentRuntime + driveTask
  → runtime/runtime.ts         createTask：写任务与种子消息
  → runtime/driver.ts          driveTask：跑到终态或审批点
  → runtime/loop/index.ts      runTask：唯一主循环
       ├─ loop/context.ts      assembleTurn：上下文装配（含压缩）
       ├─ loop/model-call.ts   callModel：经网关调模型，流式或整段
       ├─ loop/tools.ts        runToolBatch：校验 → hook → 策略 → 审批 → 执行
       └─ loop/verify.ts       validateAndDeliver：跑检查、回喂修复、交付
  → store/                     每轮落检查点；状态与事件同事务
```

三条读代码的捷径：

- **"为什么停在这"**：`runTask` 的每个返回点都是一个 `StageResult`；合法状态迁移在 `runtime/state-machine.ts` 一张表里，14 个状态一次看完。
- **"这次调用被谁拦了"**：`tools/executor.ts` 的顺序固定为 Zod → 工具自校验 → PreToolUse → 策略判定 → 审批 → 执行。顺序本身就是安全不变式，见 §1 与 [architecture-layers.md](./architecture-layers.md) §3。
- **"库里发生了什么"**：`store/` 的 `task_events` 是追加表，按 `seq` 读；配合 `--output-format stream-json` 能与终端输出逐条对齐。

## 1. 五条不能破的约束

来自 ADR，改动时最容易被顺手打破，事后最难定位。

| 约束                                         | 破了会怎样                                                         | 落点                      |
| -------------------------------------------- | ------------------------------------------------------------------ | ------------------------- |
| 只有一个主循环（ADR-1）                      | 第二个循环绕过它，暂停 / 取消 / 预算三个开关半边失效               | `runtime/loop/index.ts`   |
| 状态、检查点、事件分工固定（ADR-2）          | 内存与库两本账，崩溃后界面说完成、库里还停在 `executing`           | `store/` 的同事务边界     |
| 工具契约结构化（ADR-3，含 ADR-8 的入参校验） | 策略只能对整段字符串做正则，`&&` 串联、`bash -c`、引号任一即可绕过 | `tools/` 的 `inputSchema` |
| 状态外置，任何一轮可恢复（ADR-5）            | 审批挂起后接不上；"第 7 步谁批的、批了什么参数"答不出来            | 每轮结束的检查点          |
| 权限判定独立于模型（ADR-8）                  | 提示词里的"我会谨慎"成了唯一防线，且无法给判定写测试               | `policy/engine.ts`        |

## 2. 改一个内置工具

通常动三个文件：实现、注册、测试。

1. **实现**：在 `tools/builtin/<域>.ts` 加一个工厂函数，返回 `AgentTool`。契约在 `shared/contracts.ts`，必填 `name` / `description` / `inputSchema` / `risk` / `idempotency` / `timeoutMs`；可选 `limits`、`isReadOnly`、`isConcurrencySafe`、`streamsOutput`、`isEnabled`、`deferred`、`prompt`、`policyCommand` / `policyPaths` / `policyDomains`。以 `repo.read_file`（`tools/builtin/repo.ts`）为模板，注意四点：
   - `risk` 只有 `read` / `workspace_write` / `command` / `external_side_effect` 四档，写错档位等于绕过审批分级；
   - `idempotency` 决定恢复时能否重跑：只读 `safe`，外部副作用 `non_idempotent`；
   - `isConcurrencySafe` 省略按 `false` 处理（fail-closed），确认只读且互不干扰才返回 `true`；
   - 命令类工具不自己起进程，把结构化请求交给执行上下文，由 runtime 转给 sandbox——`tools` 不许 import `sandbox`。
2. **注册**：`runtime/capabilities.ts` 的 `registerBuiltinTools()`，一般 `registry.register(...)`，需要 schema 长度守护的走 `registerWithLengthCheck`。要任务级状态（例如编辑引擎的已读表）时从 `ctx` 取：工具在构造期注册、任务在运行期创建，别把实例绑在注册期。
3. **同步策略**：新工具带来新的风险形状（新域名、新路径来源）时，`policy/` 的判定与 `settings.permissions` 的默认规则要跟着覆盖，否则等于留了个口。
4. **测试**：`tests/tools/tools.test.ts` 断言结果形状（`status` / `truncated` / `durationMs` / `error.code`）；涉及路径判定的补 `tests/policy/policy.test.ts`。

## 3. 加一个 Provider

协议适配与"品牌 / 模型档案"是两件事：品牌和端点是配置，适配器是协议实现。

1. `model/providers/<protocol>.ts` 实现 `ModelProvider`（`model/types.ts`）：`capabilities` / `generate` / `generateStream`。
2. 在 `model/adapter-registry.ts` 注册：`registerModelAdapter({ id, protocol, create })`，`create()` 只做"配置 → 客户端"的映射；重试、超时、记账都在 `model/gateway.ts`，不要重复实现。
3. 档案（协议、上下文窗口、价格）放 `shared/model-profiles.ts`；价格没有可靠来源就留空，`mod doctor` 会标"未核实"，比写一个假数字好。
4. 两条硬验收：**流式与非流式的最终响应逐字段相等**（复用同一段解析，不要各写一遍）；声明 `capabilities.streaming: true` 就必须真的提供 `generateStream()`。
5. 测试：`tests/model/model.test.ts` 覆盖消息映射、流式拼装与错误分类；不联网的端到端用 `model/scripted.ts` 的 `ScriptedProvider` 回放；需要真实 HTTP / SSE 链路时跑 `pnpm run eval:mock`。

## 4. 加一个事件

事件是跨层契约，改一处要动三处，少一处 `tests/shared/event-contract.test.ts` 会红。

1. `shared/contracts.ts`：`TASK_EVENT_TYPES` 加类型，`TaskEventPayloads` 加载荷。
2. 发送点：只在 `runtime/loop/` 里发，`loop/events.ts` 负责 seq 分配与失败事件脱敏。其他层不 emit，用返回值或回调表达事实，由 runtime 转成事件。
3. 终端展示：`cli/ui/render.ts` 补渲染；载荷类型在那一处集中收窄，不要另造一套平行类型。
4. 事件名一旦发布就是对外契约（`stream-json` 的使用方按它写脚本），改名按破坏性变更处理。

## 5. 调试一次任务

- **跑一次看清楚**：`pnpm run build && pnpm run cli -- --print "<需求>" --output-format stream-json`。`--print` 不进 REPL，`stream-json` 把事件流原样输出，适合管道、diff 与快照。
- **定位停在哪一步**：看事件序列里最后一个 `tool.started` / `approval.required` / `task.warning`。`task.warning` 带 `reason`：`context_compacted`（压缩发生，只在 turn boundary）、`output_truncated`（结果被裁）。
- **审批挂起后不动了**：这是设计行为——任务在 `approval.required` 处返回而不是阻塞等待。查 `approvals` 表与绑定的 `parameter_hash`，批准后从同一检查点恢复。
- **怀疑"参数没生效"**：`--provider` / `--base-url` / `--model` 三个覆盖只作用于本次进程，`mod doctor` 会回显实际生效值。
- **离线复现**：把当时的决策序列写成 `ScriptedProvider` 脚本。脚本被耗尽会抛 `script exhausted`——那说明循环没在该停的地方停，是 bug 不是测试写错。

## 6. 容易写错的地方

六条都是"实现不难、难想到"，完整论证在括号里的文档。

1. **`tool_use` 与 `tool_result` 的配对**：Anthropic 靠 `tool_use_id` 放在 user 消息里，OpenAI 靠独立的 `role: "tool"` 消息，格式不同、顺序要求相同（[model-gateway.md](../concepts/model-gateway.md) §1）。
2. **工具异常不要向上抛**：抛出去循环就断了，正确做法是转成 `is_error` 的 `tool_result` 回喂，让模型自己改（[agent-loop.md](../concepts/agent-loop.md) §2）。
3. **流式没结束不要执行写操作**：只读工具可以提前起跑，写文件和命令必须等响应完整、权限确认之后再执行。
4. **路径判定用 realpath**：目标不存在时也要解析最近存在的祖先，否则符号链接父目录就是写路径逃逸（[security.md](../security.md) §3）。
5. **裁剪按 token 不按字符**：英文约三字符一 token、中文接近一字符一 token，用字符数会同时犯两种错；超阈值先落盘留路径，再谈截断——不可逆的是截断，不是落盘。
6. **空输出要给固定文案**：空字符串是歧义的，模型分不清"成功无输出 / 工具崩了 / 权限被拒"三种情况（[tools-and-extensions.md](../concepts/tools-and-extensions.md) §2）。

## 7. 改完之后跑什么

按改动类型选，不必每次都全量。

| 改动                                     | 必跑                                        | 为什么                                                                                      |
| ---------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 单个模块的实现                           | `pnpm exec vitest run tests/<对应>.test.ts` | 迭代期最快的反馈                                                                            |
| 跨模块、或改动了契约                     | `pnpm run typecheck` + `pnpm run test`      | 类型与行为一起看                                                                            |
| `runtime/` `policy/` `sandbox/` `tools/` | 加 `pnpm run eval`                          | 39 个确定性场景是唯一覆盖"整条循环 + 审批 + 工作区产物"的回归网                             |
| 模型协议 / 网关                          | 加 `pnpm run eval:mock`                     | 真实 HTTP / SSE 的 provider 链路                                                            |
| 文档                                     | `pnpm run lint:links`，收尾 `pnpm run lint` | 断链与锚点是硬门禁                                                                          |
| 任何提交前                               | `pnpm run lint`                             | ESLint（类型感知）+ markdownlint + 链接 + AI 入口 + tsconfig / 类型逃逸 / 包契约 + Prettier |

测试一律离线：模型侧用 `ScriptedProvider` 回放，命令侧只跑跨平台命令，`pnpm test` 默认不调用真实模型 API。仓库协作（husky 钩子、Conventional Commits、squash merge）见根目录 `CONTRIBUTING.md` 与 `AGENTS.md`，本文不重复。

## 8. 各模块的自测口径

每行是"这个模块算改完了"的最小定义。

| 模块          | 最小可验证行为                           | 怎么测                                                                                      |
| ------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| `shared`      | 契约在编译期稳定                         | `pnpm run typecheck`；Zod schema 快照                                                       |
| `model`       | 给定请求产出结构化决策                   | 假 provider 脚本化；真 provider 用录制 fixture 断言 `tool_use` 分片拼装                     |
| `tools`       | 同输入得到同形状的结果                   | 断言 `status` / `truncated` / `durationMs` / `error.code` 齐全；临时目录真造文件            |
| `policy`      | 入参映射到三态                           | 回归表：每条规则一组 `match` / `not_match`，含 `&&` 串联与 wrapper 用例                     |
| `store`       | 只追加、replay 幂等                      | 断言 `replay(读回的事件) === messages`；重复投递撞 `(task_id, seq)` 唯一约束                |
| `runtime`     | 停在正确的位置                           | 状态迁移与审批挂起用例，见 `tests/runtime/loop.test.ts`、`tests/runtime/regression.test.ts` |
| `patch`       | 未读不可编、mtime 变则拒、匹配非一次则拒 | 临时 git 仓库里真改文件                                                                     |
| `sandbox`     | 起不来就拒绝执行                         | 注入不可用的后端，断言不降级裸跑                                                            |
| `context`     | 超预算只裁可裁的                         | 断言压缩只在 turn boundary 触发，`tool_use` 与 `tool_result` 的配对不被破坏                 |
| `validation`  | 坏改动真的被报出来                       | 故意引入一个类型错误与一个失败测试，退出码非零且报告能定位                                  |
| `cli` / `sdk` | headless 事件流可机读                    | `stream-json` 输出快照 + 退出码 0 / 非 0 断言                                               |
| `evals`       | 端到端不退化                             | 39 个确定性场景，prompt / 模型 / 工具 / 检索任一改动后自动跑                                |

`policy` 与 `store` 两行的用例要写满：这两处改起来最贵，回归最先烂掉。

## 9. 延伸阅读

| 想搞清楚什么                              | 去读                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| 模块划分、边界约束、ADR 的完整理由        | [architecture.md](./architecture.md)                                   |
| 每层能依赖谁、失败返回什么、发不发事件    | [architecture-layers.md](./architecture-layers.md)                     |
| 状态机全量、继续原因、停止与恢复语义      | [agent-loop.md](../concepts/agent-loop.md)                             |
| 工具生命周期、延迟加载、并行、MCP、Skills | [tools-and-extensions.md](../concepts/tools-and-extensions.md)         |
| 事件类型、表结构、一致性规则              | [data-and-events.md](../concepts/data-and-events.md)                   |
| 权限规则合并、判定管线、沙箱基线          | [security.md](../security.md)                                          |
| read-before-edit、mtime、编辑策略的取舍   | [code-editing.md](../concepts/code-editing.md)                         |
| 分层检索、上下文预算、压缩流水线          | [context-engineering.md](../concepts/context-engineering.md)           |
| Provider 契约、双后端流式差异、前缀缓存   | [model-gateway.md](../concepts/model-gateway.md)                       |
| 观测四层、评测与发布门禁                  | [observability-evaluation.md](../concepts/observability-evaluation.md) |
| 阶段目标、未完成事项与验收标准            | [roadmap.md](../roadmap.md)                                            |
