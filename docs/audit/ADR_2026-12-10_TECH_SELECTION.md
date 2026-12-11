# ADR · 2026-12-10 · 技术选型复核：原设计还是实际实现

- 基线：`master` @ `04022d2`（loop 两阶段拆分之后）
- 复核对象：`docs/architecture.md` §4 技术选型、§5 仓库结构 对 `src/` 实际实现的偏差
- 结论：**12 项里 10 项保留实际实现，1 项（词法检索）按原设计补，1 项（存储）加一层适配**。不把代码改回原设计。

## 背景

§4 的表头写的是"MVP 选型"，但其中 4 项从未落地：`better-sqlite3`、`ts-morph` / `tree-sitter`、MCP 官方 TypeScript SDK、`pino`。实际实现是另外一套。这留下一个二选一：

1. 把代码改回设计（引 4 个运行时依赖，其中 1 个是原生模块）；
2. 把设计改成代码，只对确实吃亏的地方动手。

选 2，理由是运行时依赖只有 `commander` / `typescript` / `zod` 三项这件事本身有价值：`npm ci` 不跑 `node-gyp`、CI 矩阵不用装编译工具链、Windows 用户第一个命令不会因为 MSVC 缺失而失败。原设计里那些依赖，多数是在补"没有生态时的空"，不是解决当前真实痛点。

## 判定方法

每一项问三个问题，答不上第二个就保留现状：

1. 现在的实现，解决了原选型想解决的那个问题吗？
2. 原选型有**可测量**的收益（不是纸面优点）吗？
3. 切换的代价与风险由谁付——用户装环境，还是维护者背兼容？

## 逐项判定

| 项            | 原设计                           | 实际实现                                   | 结论                     | 依据                                                              |
| ------------- | -------------------------------- | ------------------------------------------ | ------------------------ | ----------------------------------------------------------------- |
| 语言 / 运行时 | TS + Node                        | 同                                         | 保留                     | —                                                                 |
| CLI 框架      | Commander                        | `commander@14`                             | 保留                     | 一致                                                              |
| 终端渲染      | 原生 ANSI（备用屏幕 + 分区重绘） | 原生 ANSI，两套 IO                         | 保留，修正描述           | 实际是整屏重绘，没有分区重绘                                      |
| 数据校验      | Zod                              | `zod@4`                                    | 保留                     | v4 性能已够，换 TypeBox 无收益                                    |
| 本地存储      | `better-sqlite3`                 | `node:sqlite`                              | **保留 + 加适配层**      | 见决策 1                                                          |
| 代码解析      | TS API / ts-morph / tree-sitter  | TS API 按需加载                            | 保留                     | ts-morph 是 TS API 的封装，语义相同；tree-sitter 只在多语言时值钱 |
| 词法检索      | ripgrep                          | 自研 `walk()` + Worker 正则                | **按原设计补（探测式）** | 见决策 2                                                          |
| 向量检索      | 本地嵌入式（可选）               | 未实现                                     | 保留"不做"               | 索引生命周期与隐私成本 > 当前收益                                 |
| 沙箱          | Docker 默认 + 子进程降级         | 子进程默认 + Docker 显式                   | **保留实际默认值**       | 见决策 3                                                          |
| 协议扩展      | MCP 官方 SDK                     | 自研 Client                                | 保留 + 补契约测试        | 见决策 4                                                          |
| 观测          | `pino` + trace                   | 自研结构化日志（出口统一 `redactSecrets`） | 保留                     | 见决策 5                                                          |
| 浏览器验证    | Playwright（后期）               | 未实现                                     | 保留"不做"               | 两版都没做                                                        |

## 决策 1：存储继续用 `node:sqlite`，但抽一层驱动

`src/store/sqlite.ts:292` 直接 `import("node:sqlite")`，并用 `DatabaseSyncLike` 这个结构类型隔离。收益是真实的：零原生编译。

代价也真实：该模块仍是 experimental（启动会打 `ExperimentalWarning`），API 无 LTS 保证。**处置不是换回去，是把风险关在一个文件里**：

- 新增 `src/store/driver.ts`，只导出 `openDatabase(file)` 与 `DatabaseSyncLike` / `StatementSyncLike`；
- `sqlite.ts` 不再直接 `import("node:sqlite")`，改调 `openDatabase()`；
- 将来 Node 有破坏性变更或需要 `better-sqlite3` 的高级特性，只改 driver 一个文件。

**已落地（2026-12-10）**：`driver.ts` 56 行，`sqlite.ts` 928 行（少掉的 25 行是加载逻辑与目录创建）。契约细节：

- `openDatabase()` 失败返回 `{ reason }` 不抛异常——用户需要"该升级 Node 还是目录没权限"这种能行动的提示；迁移失败仍在 `SqliteStore` 构造期抛出，由 `open()` 补上库路径。
- 结构类型（`exec` / `prepare` / `close`）而非 `import type`：类型层也不绑 experimental 模块，旧 `@types/node` 上不会编译失败。
- 验证：`tests/store-driver.test.ts`（自动建父目录并读写、父路径是文件时给可读原因）+ `tests/sandbox-store.test.ts` 原样通过（SQL 语义未动）。

复核触发：Node 升到下一个 LTS 时 `node:sqlite` 仍 experimental，或出现无法绕开的 API 变更。

## 决策 2：词法检索加"探测式 ripgrep"，保留自研回退

自研实现的问题是可指的，不是口味问题：

- `src/tools/builtin/repo.ts:141` 只按 `excludeDirs` 的**目录名**过滤，不读 `.gitignore`；
- `src/tools/builtin/repo.ts:114` 上限 10,000 文件 / 2,000 目录，大仓库直接截断；
- 逐文件 `readFile(utf8)`，没有二进制跳过，没有 multiline / context。

后果：搜到 `coverage/`、`dist/` 里的产物会挤掉真结果；`node_modules` 之外的构建目录（如 `.turbo`）只要没写进 `excludeDirs` 就会被扫。

**处置：运行时探测 `rg --version`，可用则走 rg，不可用或输出异常则回退自研路径。** 不做硬依赖——`npm i -g mod-agent` 的用户不该被要求先装 ripgrep。实现落在 `src/tools/builtin/ripgrep.ts`，经 `ctx.runCommand` 执行（与 `repo.git_status` 同一条链路，不新开进程执行面），并保留 `MOD_AGENT_DISABLE_RIPGREP=1` 作为逃生阀。

**已落地（2026-12-10）**：

- `src/tools/builtin/ripgrep.ts`：`buildRipgrepArgs`（纯函数）、`parseRipgrepCounts` / `parseRipgrepLines`（不可解析时返回 `undefined`，绝不把垃圾输出当零命中）、`probeRipgrep`（要求 stdout 形如 `ripgrep <ver>`，普通命令输出不算探到）、`searchWithRipgrep`。
- `repo.search_text` 增加 `engine: "ripgrep" | "builtin"` 字段，两条路径的 `hits` / `totalMatches` / `capped` 语义一致；回退条件包括：探测失败、退出码非 0/1、超时、输出被命令层截断、解析失败。
- 两轮查询：`-c` 拿精确计数（便宜），`-n` 只对已命中文件跑（`--max-count 20`），不把整个仓库的命中行搬进内存。
- 可见范围对齐：`--hidden` + 排除 `**/.git` 与每个 `excludeDirs`（`!**/<dir>/**` 在任意深度生效，与内置 walk 的按目录名过滤一致）。
- 验证：`tests/repo-search-ripgrep.test.ts`（11 条，用 fake runner 回放 rg 输出，不依赖机器装没装 rg）+ 真机 `ripgrep 15.2.0` 手工核对（计数、正文、`.github/` 隐藏目录、`node_modules` 不被扫）。

复核触发：如果 CI 镜像与发行包都把 rg 预装成事实标准，就删掉自研路径，把 rg 变成显式依赖——两套实现并存只是过渡态，不该长期保留。

## 决策 3：沙箱默认值保持"受限子进程"，不回到 Docker 默认

原设计" Docker 默认"在安全上是更保守的一侧，但它把首次运行的门槛换成了"Docker Desktop 必须已装且 daemon 在跑"。mac / Windows 用户的第一个命令会失败，而这和"能不能跑起来"是同一件事。

现在的组合已经覆盖了安全诉求：`sandbox.backend` 默认子进程、`sandbox.requireIsolation` 可强制 Docker 且不可用即 fail-closed、后端必须声明 `capabilities` 且没隔离能力时不得宣称隔离（`src/sandbox/index.ts:70`）。**保留，且文档口径必须是"默认不隔离"**，不许写成"沙箱保护"。

## 决策 4：MCP 继续自研，补一条对端契约测试

自研的理由是硬的：`src/mcp/http-security.ts` 要先解析 DNS、核对私网段、pin 到 socket 的 `lookup`、且不跟随重定向。官方 SDK 的 transport 抽象表达不了"校验后 pin"，硬接只能在 SDK 内部打补丁，比维护 1,062 行更贵。

代价：协议演进要自己跟，且没有"官方实现作为对照"。**处置：加一条对端契约测试**——用官方 SDK 起一个 stdio server 和一个 Streamable HTTP server，让自研 Client 连上去跑完 initialize / tools/list / tools/call，锁住线格式。

**已落地（2026-12-10）**：

- `tests/fixtures/mcp-sdk-server.mjs` / `mcp-sdk-http-server.mjs`：用 `@modelcontextprotocol/sdk`（devDependency）起 server，`registerTool` 声明工具，外面套一层**透明 tap 传输**把两个方向的 JSON-RPC 逐条写进 JSONL 探针文件——测的是"我们实际发出去的线格式"，不是最终返回值。
- `tests/mcp-conformance.test.ts`（4 条）：握手参数（`protocolVersion: "2024-11-05"` + `clientInfo.name: "mod-agent"`）、`notifications/initialized` 必发、`tools/list` 的 params 为 `{}`、`tools/call` 为 `{name, arguments}`、多 block 正文按序拼接、工具级错误落到 `isError`。
- 顺带确认了两条**对端语义**，比断言返回值更有价值：官方 SDK 的工具 schema 带 `$schema` 与 `execution: { taskSupport }`，本地 `validateAgainstSchema` 必须容忍未知注解键；官方 SDK 把"未知工具"包装成 `isError: true` 的结果而非 JSON-RPC error，client 不能把它当正常输出。
- HTTP 分支用 `StreamableHTTPServerTransport`（`enableJsonResponse`、随机端口、`sessionIdGenerator` 发 session id），验证 `McpHttpClient` 能拿到并复用 session id；私网守卫需显式 `allowPrivateNetwork` 才连 127.0.0.1——这是**预期行为**，不是测试绕过。
- 未覆盖且本就无法用官方 SDK 覆盖的：`server/discover` 无状态路径（`2026-07-28` 草案，SDK 尚未实现），仍由 `tests/mcp.test.ts` 的手写对端守着。官方 SDK 当对端能防协议漂移，防不了我们**先于** spec 的扩展。

复核触发：MCP 协议发生破坏性变更，或自研 Client 连续两个版本无法跟上 spec。

## 决策 5：观测继续自研，但脱敏必须在出口

`src/observability/logger.ts:114` 已经在写记录时对字符串值过 `redactSecrets`，所以 pino 的主要卖点（`redact` 路径）已被覆盖；pino 剩下的收益是 child logger 与 transport，当前用不上。

保留的真实风险是"新增字段绕过出口"：只要有人直接 `process.stdout.write` 写日志，脱敏就断了。**处置：把"只能经 logger 输出"写进硬约束（已在 `AGENTS.md` §7 的密钥条款里覆盖一半），并在回归测试里断言日志文件不含已知密钥形态。**

## 明确不做

- 不引 `better-sqlite3`（原生编译换不来功能）。
- 不引 `ts-morph` / `tree-sitter`（没有多语言需求前是纯负担）。
- 不引向量库（词法 + 符号 + repo map 未证明不够用）。
- 不引 `pino`（出口脱敏已等价）。
- 不把 Docker 设为默认后端（首次体验换安全口径，安全用 `requireIsolation` 表达）。
- 不把函数级 mod（`plugins/mods`）做成计划（Node `vm` 不是安全边界）。

## 后果

- `docs/architecture.md` §4 表头改为"MVP 选型 = 代码里的实际选型，备选 / 升级才是没做的方向"，并逐行改成实际值。
- `docs/architecture.md` §5 增加"设计稿里有、代码里没有"一节，明确 `planner/`、`tui/`、`plugins/`、`infra/`、`.agent/` 不存在及其替代位置。
- `docs/codebase-map.md` §6 记录 rg 探测与 driver 抽取两项待办。
- 本文只做记录，不含实现；实现按上文"处置"逐条走，每条都要有自己的回归证据。

## 附：与既有 ADR 的关系

不与 ADR-1（单主循环）、ADR-4（混合检索而非纯向量）、ADR-7（CLI-first）、ADR-10（`query()` 与 CLI 同内核）冲突。决策 2 是 ADR-4 的加强——检索仍以词法为主，只是把词法做得更对。
