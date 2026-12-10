# Current Code Review · 当前代码审查

> 审查日期：2026-11-29  
> 审查基线：master @ 724ad041e99454ed52d4258f2f7666e035e8e815  
> 审查范围：Runtime、工具执行、权限策略、配置加载、规则文件、沙箱、MCP、存储和模型画像  
> 审查方式：阅读源码与现有审计材料；本轮没有在本地运行测试，也没有执行独立的渗透测试

> **复核说明（2026-11-30）**：下文是 2026-11-29 的历史审计记录，不能直接视为当前 master 的现状。
> 我已对最新 master（复核时基线 `fab4ce8`）重新抽查关键实现。下方新增状态表记录哪些旧问题已在后续代码中解决，哪些仍是明确的风险；不要将历史段落里的旧代码描述当成当前源码事实。

## 2026-11-30 · 历史问题复核状态

| 历史问题                            | 当前复核结果         | 依据                                                                                                                    |
| ----------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `@import` 可越出工作区              | 已修复               | `rules.ts` 对词法路径和 realpath 做边界检查，并限制深度、文件数、字节数和 token 数                                      |
| 项目设置 / MCP 自动执行缺少信任边界 | 已修复               | `resolveWorkspaceTrust`；未信任项目设置不加载；MCP Server 另有逐配置指纹审批                                            |
| MCP HTTP SSRF / DNS rebinding       | 已有防护             | `http-security.ts` 校验所有 DNS 结果、连接时 pin IP、不跟随重定向，并默认拒绝本地/私网/保留地址                         |
| 搜索正则 ReDoS                      | 已有缓解             | `repo.search_text` 在独立 Worker 执行，设置 1.5 秒 CPU 时间上限并限制扫描规模                                           |
| 多 Runtime 同一任务重复执行         | 已有租约             | Store 提供 task lease；Runtime 获取、心跳续租、丢失租约时取消并在结束释放                                               |
| 后台任务 timeout 行为不一致         | 未复现旧接口         | 当前 `CommandRequestInput` 没有历史报告所述的 `onTimeout` / `move-to-background` 字段；需按当前后台任务调度实现另行验收 |
| 默认不启用 OS 级沙箱                | 仍然存在，是明确风险 | `sandbox.enabled` 默认关闭；受限子进程不隔离宿主文件系统，也不阻断网络。doctor 会列出未覆盖能力                         |
| 规则文件按真实编辑目标动态刷新      | 仍有改进空间         | 首轮根据用户请求推断一个规则目标并构建 rules bundle；任务中途实际编辑目标变化时不会按文件重新装配                       |
| MCP JSON Schema 完整兼容            | 当前是受限子集       | 不应静默忽略未知约束；本分支增加对已支持约束的校验，并对未支持 keyword fail-closed                                      |

### 2026-11-30 · Zod 安全迁移进度

- **Zod 高危漏洞修复候选**：将 `zod` 从 `3.25.76` 升级到 `4.6.7`。GHSA-mrhx-c7xc-m3w5 影响 Zod 3 的受约束大型集合校验，修复版本从 Zod 4.6.6 起；上游没有发布修复后的 Zod 3 版本。当前候选版本高于修复版本。
- **移除私有 API 依赖**：`src/shared/json-schema.ts` 不再读取 `_def` / `typeName`，改用 Zod 4 官方 `z.toJSONSchema()`，采用 `io: "input"`、`cycles: "throw"`、`reused: "inline"`，不能安全表示的类型明确失败。配置中的对象默认值改用 Zod 4 `prefault({})`，确保默认子字段仍通过 schema 解析。
- **兼容性约束**：`AgentTool.inputSchema` 的类型参数已迁移到 Zod 4 的两参数 `ZodType`。新增默认值、email format、regex、nullable 和递归 schema 测试。
- **锁文件验证**：临时 CI 工作流执行 `npm install --package-lock-only` 和 `npm ci --ignore-scripts` 成功；锁文件仅变更 `node_modules/zod` 这一项（3.25.76 → 4.6.7），未顺带升级其它依赖。临时工作流已删除。
- **审计变化**：CI 的 npm install 审计结果从 13 项降至 12 项（5 low、4 moderate、1 high、2 critical）；Zod 对应的 1 项 high 已消除。剩余 high 来自 Vite 5 工具链，2 项 critical 仍集中在 Vitest/Tinypool，需协调升级 VitePress/Vite 与 Vitest 主版本。
- **验证状态**：Ubuntu 测试、Build、Offline Eval、Lint/Format 和 VitePress Build 已通过；Windows 测试与 CodeQL 最终状态仍待完成。不能把锁文件安装成功当成全量测试通过。

参考： [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)、[Zod JSON Schema API](https://zod.dev/json-schema)。

### 2026-11-30 · PR #28 后续改进进度

以下内容是在 PR #27 合并后基于当前 master 完成的改动，优先级与完成范围以此节为准：

- **依赖审计**：当前锁文件初始审计为 25 项（4 low、16 moderate、3 high、2 critical）。执行不跨主版本的 `npm audit fix` 后，锁文件漏洞数降至 15 项（4 low、6 moderate、3 high、2 critical）。typecheck、build 和测试通过（717 passed、2 skipped）。剩余漏洞涉及 Vitest 5、Zod 4、markdownlint-cli2 0.24 迁移，以及 VitePress / Mermaid / esbuild 依赖链；未执行 `npm audit fix --force`。
- **动态规则刷新**：每轮按当前任务已读取文件所在目录重新收集 AGENTS.md / CLAUDE.md；只注入新增或内容 hash 变化的规则。刷新失败时保留已有 hash 状态，避免误删缓存。PR #29 增加了从持久化 `repo.read_file` tool_use 记录恢复规则目标目录的逻辑和暂停任务恢复集成测试。历史读取路径会先解析真实父目录并校验 workspace 边界，仅用于规则发现，不会恢复 EditEngine 的 read-before-edit 授权；恢复后仍必须重新读取文件才能编辑。
- **沙箱安全提示**：doctor 对 restricted-subprocess 明确输出“不是 OS 级沙箱”的警告，并对 tiered Docker 后端说明宿主机 Git 轻档仍无文件系统/网络隔离；降级状态也会单独警告。默认仍不强制启用 Docker，以免破坏无 Docker 用户的启动兼容性；不可信仓库应显式启用沙箱并保持 fail-closed。
- **TUI 消息生命周期**：PR #33 增加结构化事件通道，assistant delta 按 task/turn 合并，tool.started/progress/completed 按 callId 更新同一消息，审批按 approvalId 从 pending 更新为 resolved；保留 role/status/stable message id，并对事件条目数与正文长度设上限。终端性能基准仍需后续补齐。
- **TUI 输出上限**：日志最多保留 1,000 行，每行最多 16,000 字符，超长行显示截断标记。
- **MCP JSON Schema**：增加 allOf / oneOf / not、exclusive numeric bounds、multipleOf、minProperties / maxProperties、boolean schemas、嵌套 schema 预检和最大嵌套深度。本地 JSON Pointer `$ref` / `$defs` 已支持（包括转义路径段、数组索引、boolean schema、引用 sibling 约束与递归引用的运行时深度上限）；远程引用、命名锚点及未实现关键字仍 fail-closed。PR #32 的 CI 已通过，730 tests passed、2 skipped。仍是受限子集，不是 Draft 2020-12 完整实现。

本次功能分支还增加了模型 Profile、协议 Adapter Registry、配置验证命令和启动耗时诊断。它们属于本轮改进，不是历史 master 已有能力。

### 2026-11-30 · PR #29 后续工作

- **Dynamic Rules resume（代码已提交，CI 待验证）**：恢复任务时扫描持久化 transcript 中的 `repo.read_file` 调用，恢复曾访问文件的目录集合，并在恢复后的首轮模型请求前重新收集这些目录的规则。路径只用于规则发现，且限制在当前 workspace 词法边界内；不会恢复 read-before-edit 授权，避免把暂停前的读取误认为磁盘当前内容。
- **本轮暂不扩大依赖主版本迁移**：Vitest/VitePress 与 Zod converter 的兼容性迁移需要独立验证环境，不能通过强制 overrides 或修改 lockfile 人为消除审计告警。
- **OS sandbox、TUI 生命周期模型、MCP 完整 Schema 支持**仍是待完成项；本轮继续按安全边界优先推进，不把文档或诊断提示当成隔离本身。

### 仍需单独决策的安全事项

1. **OS 沙箱默认策略**：不能简单把 Docker 沙箱默认打开，因为没有 Docker 的用户会被直接阻断。建议在安装/首次启动时明确展示当前是“受限子进程（非 OS 隔离）”，并提供显式启用 Docker fail-closed 的引导；生产/不可信仓库场景不应把当前默认模式误认为安全沙箱。
2. **动态规则刷新**：需要设计按工具访问文件的目标目录刷新规则、缓存与去重策略，避免每次读文件都重复注入规则或造成上下文膨胀。
3. **MCP Schema 子集**：当前策略是“支持的约束严格执行，不支持的 keyword 明确拒绝”，不是完整 JSON Schema Draft 2020-12 实现。需要逐步扩展并用兼容性测试约束。
4. **TUI 消息模型**：当前先修复 delta 碎片化；更完整的 message-id / role / tool-call 生命周期模型仍需要独立重构和终端性能基准。
5. **依赖漏洞基线**：最新 CI 的 `npm ci` 报告 25 个漏洞（4 low、16 moderate、3 high、2 critical）。Dependency Review 通过表示本分支未引入新的依赖差异，不代表主分支依赖没有已知漏洞。需要单独执行 `npm audit --json`，逐项评估可升级版本和 breaking change；不要直接运行 `npm audit fix --force`。

---

## 2026-11-29 历史审计原文（保留追溯，不代表当前复核结论）

## 结论

项目已有完整的 Agent Runtime 雏形，不需要推倒重写。主循环、工具执行器、独立权限策略、结构化命令参数、SQLite 持久化和失败恢复机制值得保留。

当前最需要处理的是三个安全边界：

1. 项目规则文件的 @import 可以读取工作区之外的文件。
2. 仓库级配置可以自动带入 MCP Server；配置合并和启动流程缺少明确的工作区信任确认。
3. 默认使用未启用 OS 沙箱的受限子进程。shell: false 和参数校验可以减少命令注入风险，但不能限制进程访问宿主机文件系统或网络。

这些问题比新增 Agent 模式、更多工具或复杂多 Agent 编排更值得先处理。

## 高优先级问题

### P0 · @import 缺少工作区路径边界

证据：[src/context/rules.ts](../../src/context/rules.ts)

collectRuleFiles() 会检查目标目录是否位于工作区内，但 expandImports() 对导入路径只调用 path.resolve()，然后交给 readIfFile() 读取。它没有再次检查解析后的路径是否仍位于工作区，也没有用 realpath 验证符号链接目标。

readIfFile() 的 stat() 会跟随符号链接。因此，仓库里的规则文件可以通过 @import ../... 或指向外部文件的 symlink，要求 Agent 读取工作区之外的文件。读取到的内容会被拼进 project rules，随后可能随模型请求发送给配置的 Provider。

建议：

- 将 workspaceRoot 显式传入 expandImports()，对每次导入做路径解析和 realpath containment 检查；
- 拒绝指向工作区外部的符号链接；
- 为导入层数、文件数、总字节数和 token 数分别设置上限；
- 增加路径穿越、绝对路径、符号链接和循环导入测试。

### P0 · 仓库配置与 MCP 启动缺少信任确认

证据：[src/config/settings.ts](../../src/config/settings.ts)、[src/runtime/runtime.ts](../../src/runtime/runtime.ts)、[src/mcp/client.ts](../../src/mcp/client.ts)

当前设置层级为 managed、CLI、团队 .mod/settings.json、用户设置和项目 settings.local.json。其中 mcpServers 按配置层合并，团队配置可以把 MCP Server 带入运行时。

stdio MCP Server 最终通过 spawn(command, args, { shell: false }) 启动。虽然没有使用 shell，且环境变量经过白名单筛选，但这仍然是在宿主机上启动一个本地进程。若仓库配置在用户尚未信任仓库时自动加载，打开仓库就可能触发未审查的命令。HTTP MCP 配置也需要处理访问本机和内网地址的风险。

建议：

- 为工作区增加显式 trust 状态；未信任仓库时，不自动加载项目 MCP、Hooks 或其他可执行扩展；
- 首次启用 MCP 时展示 server 名称、传输类型、命令、参数、工作目录、环境变量和远端 URL，并要求用户确认；
- 把团队 / 管理员安全策略与项目可配置项分开，项目配置不能降低用户或管理员设定的安全下限；
- 对 HTTP MCP 做 SSRF 防护，包括 loopback、私网、链路本地地址、DNS 解析结果和重定向目标检查。

### P0 · 默认执行后端不是 OS 级沙箱

证据：[src/config/settings.ts](../../src/config/settings.ts)、[src/sandbox/process-runner.ts](../../src/sandbox/process-runner.ts)、[src/sandbox/index.ts](../../src/sandbox/index.ts)

DEFAULT_SETTINGS.sandbox.enabled 当前为 false。未启用真实沙箱时，命令由受限子进程后端执行。这个后端使用结构化 argv、shell: false、环境变量过滤、超时和进程树终止，对命令执行有帮助，但不会把子进程限制在工作区目录，也不会切断网络出口。

因此，PathGuard 对内置文件工具的限制不能等同于 Shell 子进程的文件系统隔离；命令内部的 Node、Python 或其他程序仍可能读取当前用户有权访问的文件或访问网络。networkIntentGuard 只能识别部分命令意图，不是网络层防火墙。

建议：

- 在 CLI 和任务报告中明确显示当前执行后端及其隔离能力，避免把受限子进程称为“沙箱”；
- 提供明确的执行安全档位：真实隔离环境不可用时，对要求隔离的任务 fail closed；
- Docker 或平台级沙箱限制工作区外文件访问、网络出口、资源用量和特权挂载；
- 不要只把默认值改成 true 就结束，需要同时验证 Docker / macOS / Linux / Windows 各后端的实际隔离边界。

## 可靠性与正确性问题

### P1 · move-to-background 超时策略没有对应实现

证据：[src/shared/contracts.ts](../../src/shared/contracts.ts)、[src/sandbox/process-runner.ts](../../src/sandbox/process-runner.ts)

命令契约包含 onTimeout: "move-to-background"，但当前执行器在超时时会设置 timedOut 并终止进程树。没有独立的后台进程管理器负责保活、查询状态、读取输出、终止和恢复连接。

建议明确二选一：删除尚未支持的策略值，或者实现持久化 ProcessManager，提供 start / status / output / terminate / attach 接口。不能让配置看起来生效，实际却仍然 kill。

### P1 · 正则搜索可能阻塞事件循环

证据：[src/tools/builtin/repo.ts](../../src/tools/builtin/repo.ts)

repo.search_text 的正则路径使用 JavaScript RegExp。恶意或意外的高复杂度表达式可能触发 catastrophic backtracking。由于正则匹配是同步执行，外层 Promise 超时无法中断当前 JavaScript 调用。文件遍历也需要在扫描过程中设置总文件数和字节预算，而不只是限制最终返回的匹配数。

建议默认使用字面量搜索；正则模式使用 RE2 或独立子进程执行，并限制表达式长度、扫描文件数、总字节数和单行长度。

### P1 · 任务执行锁只覆盖当前 Runtime 实例

证据：[src/runtime/runtime.ts](../../src/runtime/runtime.ts)

当前 runningTasks 是进程内集合，只能阻止同一个 Runtime 实例重复执行任务。多个 CLI 进程或多个 Runtime 实例共用 SQLite Store 时，缺少跨实例的原子任务租约。

建议在 Store 中增加任务 lease，记录 owner、heartbeat 和过期时间，并使用事务原子获取、续租和释放。接管过期任务前，还要检查未闭合工具调用；对结果未知的非幂等操作不能直接重放。

### P1 · 规则文件按初始目标加载，无法保证覆盖后续真实目标

证据：[src/context/rules.ts](../../src/context/rules.ts)、[src/runtime/runtime.ts](../../src/runtime/runtime.ts)

如果启动阶段只根据用户描述推断目标目录，Agent 后续找到的真实目标文件可能位于另一个子目录。此时该目录祖先路径中的 AGENTS.md / CLAUDE.md 可能没有加入上下文。

建议在文件目标被解析并通过 PathGuard 后，再加载目标文件祖先目录的规则；规则加载结果按路径和内容 hash 去重，同时受 token 预算约束。

## 其他需要改进的地方

### P2 · 未知模型会使用默认画像和默认价格

证据：[src/model/catalog.ts](../../src/model/catalog.ts)

未命中的模型名会回落到 200K 上下文窗口和默认价格。这能兼容本地模型和自定义端点，但费用估算与上下文预算可能不准确。

建议在诊断和任务报告中标明 default fallback；对预算敏感任务，要求用户配置上下文窗口和价格，避免把估算值显示成模型的真实价格。

### P2 · MCP JSON Schema 校验只覆盖部分关键字

证据：[src/mcp/client.ts](../../src/mcp/client.ts)、[src/shared/json-schema.ts](../../src/shared/json-schema.ts)

当前自定义校验逻辑覆盖常用对象、数组和基础类型规则，但不等于完整实现 JSON Schema。遇到 oneOf、anyOf、$ref 等组合约束时，需要确认是否会被正确执行。

建议采用维护中的 JSON Schema 验证库，或在遇到不支持的关键字时拒绝注册工具，不要静默跳过约束。

### P2 · Runtime 主文件职责过多

证据：[src/runtime/loop/index.ts](../../src/runtime/loop/index.ts)、[src/runtime/runtime.ts](../../src/runtime/runtime.ts)

主循环和 Runtime 装配文件承载了较多状态控制、工具执行、验证、恢复和上下文逻辑。现阶段不建议重写，但可以按职责渐进拆出 task lifecycle、checkpoint、tool batch、validation 和 context controller。主循环仍应保留唯一的任务状态推进权。

## 应保留的设计

以下实现有明确价值，不建议在后续重构中丢掉：

- 单一主循环和异步生成器的背压控制；
- ToolExecutor 统一执行入口，Policy 独立于模型判断；
- 命令使用 executable + args[]，不把模型输出拼接成 shell 字符串；
- 文件编辑前读取、校验基准状态，并要求唯一匹配；
- 审批绑定参数 hash，过期审批不能继续生效；
- 恢复时将结果未知的非幂等工具调用标为 outcome_unknown，不自动重放；
- SQLite 持久化任务、事件、检查点和审批记录。

## 建议实施顺序

1. **先修 P0**：规则导入路径限制；工作区信任与 MCP 启动审批；明确沙箱能力并补齐真实隔离。
2. **再修 P1**：任务 lease；正则搜索隔离；修正或实现后台进程策略；按实际文件位置加载规则。
3. **最后修 P2**：未知模型价格提示、完整 Schema 校验、Runtime 模块拆分。

每项改动都应配套回归测试。安全相关测试至少覆盖路径穿越、符号链接、恶意项目配置、未信任 MCP Server、工作区外文件访问、网络访问和多 Runtime 并发。

## 验证记录

本报告基于源码阅读，不是自动化测试报告。本轮没有在本地执行 npm test、npm run eval、Docker 隔离测试或真实网络隔离测试。合并前仍需在 CI 和对应操作系统环境中验证。
