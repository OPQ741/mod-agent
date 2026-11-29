# Current Code Review · 当前代码审查

> 审查日期：2026-11-29  
> 审查基线：master @ 724ad041e99454ed52d4258f2f7666e035e8e815  
> 审查范围：Runtime、工具执行、权限策略、配置加载、规则文件、沙箱、MCP、存储和模型画像  
> 审查方式：阅读源码与现有审计材料；本轮没有在本地运行测试，也没有执行独立的渗透测试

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

证据：[src/runtime/loop.ts](../../src/runtime/loop.ts)、[src/runtime/runtime.ts](../../src/runtime/runtime.ts)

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
