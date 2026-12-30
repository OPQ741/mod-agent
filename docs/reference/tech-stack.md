# 技术栈选型与落地

一句话结论：外部推荐的这套栈共 22 项，其中 15 项已经在代码里跑着（含 2026-12-30 采纳落地的 T-05 Ink 全屏 TUI），4 项判定为不替换（T-06 / T-15 的官方 SDK 不当 transport、T-12 Drizzle、T-18 Pino），1 项已定但未开工（T-17 Playwright），1 项基线判定后降级为条件触发（T-10 FTS5），1 项设了触发条件暂缓（T-19 OTel）。缺口优先级：先把已有的检索排序修对，再谈索引，最后才是浏览器、trace 与 PTY。

- 基线：`master` @ `42f891a`（2026-12-14）
- 运行时依赖事实：`package.json` 的 `dependencies` 只有 `commander`、`chalk`、`ink`、`react`、`typescript`、`zod` 六项（`ink` / `react` 仅服务全屏 TUI）
- 判断"某能力是否存在"以 `src/` 与 `tests/` 为准，不以本文为准；本文只做选型裁决与验收口径

本文与 [architecture.md](../development/architecture.md) §4 的关系：§4 是"现在用什么"的速览表，本文是"为什么用它、换不换、怎么验收"的决策记录。结论变化时两处同时改。

## 0. 判定方法

每个候选项问三个问题，第二问答不上就保留现状：

1. 现在的实现，解决了这个库想解决的那个问题吗？
2. 换这个库有可测量的收益吗？
3. 切换代价谁付：用户装环境、CI 加编译链，还是维护者背兼容？

一条总原则：这个仓库最稀缺的资产是"可审计的安全边界 + 零运行时依赖的分发形态"。任何新增依赖都要回答"它替我承担了哪部分我承担不了的责任"；答不上就不装。

## 1. 逐项裁决

"证据"列指向代码位置；"裁决"只有四种：保持（已在用）、新增（有缺口且值得做）、暂缓（设触发条件）、不做。

| #    | 领域     | 外部推荐                     | 仓库现状（证据）                                                                                                                                                                                                                                                | 裁决                |
| ---- | -------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| T-01 | 运行时   | Node.js 22+                  | `engines.node >=22.12.0`、`.nvmrc` 22；`node:sqlite` 需 22.5+                                                                                                                                                                                                   | 保持                |
| T-02 | 语言     | TypeScript                   | `tsc --noEmit` strict，`verify-tsconfig-guard` 守门                                                                                                                                                                                                             | 保持                |
| T-03 | 参数校验 | Zod                          | `config/settings.ts`、`shared/contracts.ts`、全部工具入参                                                                                                                                                                                                       | 保持                |
| T-04 | CLI      | Commander                    | `cli/index.ts` 子命令注册 + `commands/`                                                                                                                                                                                                                         | 保持                |
| T-05 | TUI      | Ink                          | `cli/ui/tui/`：`fullscreen/io.ts` / `scrollback/index.tsx` 实现全屏与滚动历史 `TuiIo` + `terminal.ts` 输出流封装 + `fullscreen/model.ts` 视图模型 + `fullscreen/components/` 7 个 React Ink 组件 + `input/` 行编辑/按键模块；`cli/ui/tui/index.ts` 仅保留导出面 | 新增（已落地）      |
| T-06 | 模型     | Anthropic SDK、OpenAI SDK    | `model/providers/anthropic.ts`、`openai-compat.ts` 经 `provider-http` + `streaming` 手写 SSE；`@anthropic-ai/sdk` 仅在 devDependencies                                                                                                                          | 不作 transport      |
| T-07 | 流式     | AsyncIterable                | `model/providers/streaming.ts` + `runtime/loop/model-call.ts` 增量 flush                                                                                                                                                                                        | 保持                |
| T-08 | 代码分析 | TS Compiler API、Tree-sitter | `context/repo-map.ts`、`tools/builtin/symbols.ts` 用编译器 API                                                                                                                                                                                                  | TS 保持；语法制按需 |
| T-09 | 搜索     | ripgrep                      | `tools/builtin/ripgrep.ts` 探测式调用 + 自研 `walk()` 回退，响应带 `engine`                                                                                                                                                                                     | 保持探测式          |
| T-10 | 本地索引 | SQLite FTS5                  | 未实现；Node 22.23 实测 `CREATE VIRTUAL TABLE … USING fts5` 可用；T3.0 基线判定 `TOOLING_SUFFICIENT`，降级为条件触发                                                                                                                                            | 条件触发            |
| T-11 | 持久化   | SQLite                       | `store/sqlite.ts` 928 行 + 内建 `MIGRATIONS`；`store/driver.ts` 是唯一 `import('node:sqlite')` 的地方                                                                                                                                                           | 保持                |
| T-12 | ORM      | Drizzle（可选）              | 无                                                                                                                                                                                                                                                              | 不做                |
| T-13 | 沙箱     | Docker + OS Sandbox          | `sandbox/docker.ts` 与 `sandbox/restricted.ts` 双后端；`buildDockerArgs` 含 cap-drop / read-only / tmpfs / 限额；CI `docker-sandbox` job                                                                                                                        | 保持默认；补证据    |
| T-14 | 进程     | child_process / PTY          | `sandbox/process-runner.ts` 走 `spawn(executable, args[])`，不经 shell                                                                                                                                                                                          | 保持；PTY 可选      |
| T-15 | MCP      | 官方 TypeScript SDK          | `mcp/client.ts` 自研；官方 SDK 当对端跑 `tests/mcp/mcp-conformance.test.ts`                                                                                                                                                                                     | 不作 transport      |
| T-16 | 测试     | Vitest                       | 62 个测试文件；`--script` 离线回放，`pnpm test` 不烧 API                                                                                                                                                                                                        | 保持                |
| T-17 | E2E      | Playwright                   | `evals/` 39 个 CLI 子进程场景；无 Playwright                                                                                                                                                                                                                    | 新增（Phase 4）     |
| T-18 | 日志     | Pino                         | `observability/logger.ts` 自研，写入口统一过 `redactSecrets` + `Metrics`                                                                                                                                                                                        | 不引                |
| T-19 | Trace    | OpenTelemetry                | `LogRecord.traceId` 已透传；无 SDK                                                                                                                                                                                                                              | 暂缓（P2）          |
| T-20 | Diff     | 自定义 Patch Engine          | `patch/edit.ts` + `patch/diff.ts`；read-before-edit / mtime / hash 校验是核心                                                                                                                                                                                   | 保持                |
| T-21 | Git      | simple-git / Git CLI         | `worktree/index.ts` 用 `execFile('git', …)` + `--porcelain` 解析                                                                                                                                                                                                | 保持 CLI            |
| T-22 | 文档     | VitePress                    | `docs/` + `vitepress@2.0.0-alpha.21` + GitHub Pages 部署                                                                                                                                                                                                        | 保持                |

## 2. 落地批次与验收清单 {#batches}

批次按依赖关系排，不按"技术栈看起来该补哪块"排。每条的验收都是可以在 CI 或本地命令里判定真假的，不写"体验更好"这类断言。

### P0 · 沙箱证据闭环（挂到 roadmap Phase 2 验收）{#p0}

现状：Docker 硬化参数已经写死在 `buildDockerArgs`（`--cap-drop=ALL`、`no-new-privileges`、`--read-only`、三处有上限的 tmpfs、`--pids-limit`、`--memory`、`--cpus`、按属主传 `--user`），CI 的 `docker-sandbox` job 也真的跑 `tests/sandbox/sandbox-docker.integration.test.ts`（文件系统隔离、断网、掉能力、取消时回收容器）。

缺的是"证据能对上口径"这三处：

1. 限额只断言了参数，没断言生效：`--memory 2g` / `--cpus 1` / `--pids-limit 256` 写进了 argv，但容器内 cgroup 读数没人核对，镜像或 Docker 版本变化可能让上限落空。
2. 非 root 只在 Linux 宿主成立：`resolveWorkspaceOwner` 在 `win32` 直接返回 `undefined`，因而没有 `--user`，容器内是 root。这一条在代码注释里写明了，但没有进入用户可见的声明。
3. 验收项还是空的：[roadmap.md §3](../roadmap.md#_3-mvp-验收清单) 的"沙箱非 root、资源限额、工作区挂载限制与网络策略已验证"一直没勾，因为证据没落到那条上。

动作：集成测试补一条容器内 `/sys/fs/cgroup/memory.max`、`cpu.max`、`pids.max` 读数断言；Windows 宿主启用 Docker 时，在 `doctor` 与交付报告里显式写"容器内 uid=0（宿主无 uid 映射）"；`roadmap.md` §3 该项勾选并注明适用范围。

顺带修掉的真实缺陷（本机实跑才暴露）：Windows 客户端 + WSL 里的 Linux 守护进程，`C:\…:/workspace:rw` 会被 Docker 判成 `invalid volume specification`，容器根本起不来。加了 `resolveDaemonMountSource()`：Docker Desktop 用原路径，WSL/Linux 守护进程映射成 `/mnt/<drive>/…`，认不出守护进程时 fail-closed。解析放在构造后端这一步，不进每条命令，也不让每条命令前多跑一次 `docker info`。

验收：

- [x] 容器内 `memory.max` / `cpu.max` / `pids.max` 与 `--memory` / `--cpus` / `--pids-limit` 一致。本机 Windows + WSL2（cgroup v2）实跑通过：`536870912` / `50000 100000` / `128`；Linux 分支另在 WSL2 Ubuntu 22.04 以 uid 1000 实跑通过（同一组读数）
- [x] 网络档 `none` 时容器内连 127.0.0.1 之外的地址失败（本机实跑，`connect` 以 42 退出）
- [x] Windows 宿主跑 Docker 后端时 `mod doctor` 输出 `容器用户    root(no-uid-mapping)`，且 `挂载` 显示 `/mnt/c/…:/workspace:rw`（本机 Docker 档实跑）
- [x] 交付报告写同一份事实：`buildDeliverySummary` 接收 `sandboxFacts`，输出 `## Sandbox isolation`（Backend / Image / Mount / Network / Container user / Limits），取不到事实时明写 "Not reported — no sandbox backend was selected"，不留空让人默认有隔离。本机 Docker 档实跑产物 `delivery-report-*.txt` 已核对（见下）
- [x] 非 root 容器用户：Linux 宿主实跑 `--user <uid>:<gid>`，容器内 `process.getuid()` 等于工作区属主（见下方"非 root 宿主复跑"）
- [x] `roadmap.md` §3 安全项已勾选（2026-12-14）

产品级验证（2026-12-14，真实 Docker，走 CLI 而非测试夹具）：临时工作区写 `.mod/settings.json`（`sandbox.enabled` + `requireIsolation` + `search.priorityDirs`），用 `--script` 回放跑两个任务，读 `task_events` 与交付报告产物核对：

| 探针（`command.run`）           | 结果                     | 说明                                                        |
| ------------------------------- | ------------------------ | ----------------------------------------------------------- |
| `uname -s -m`                   | `Linux x86_64`           | 宿主是 win32，证明命令真在容器里跑                          |
| `id -u`                         | `0`                      | 与 `容器用户 root(no-uid-mapping)` 对得上，不是"看起来隔离" |
| `ls /workspace`                 | 列出工作区文件           | 挂载可见，`-w /workspace` 生效                              |
| `nslookup example.com`          | `Network unreachable`    | 网络档 `none` 在产品路径上也成立（不只是集成测试）          |
| `cat /sys/fs/cgroup/memory.max` | `2147483648`             | 与默认 `memory=2g` 一致，限额真生效                         |
| `node -e …`                     | `TOOL_PERMISSION_DENIED` | 内联求值被策略拦下，策略层在沙箱之外仍然生效                |

一个容易踩的坑：镜像自带的 entrypoint 会改写"不存在的命令"。`node:22-alpine` 的 `docker-entrypoint.sh` 在首个参数不是已知命令时，会 `set -- node "$@"`，于是执行 `rg --version` 得到的是 `MODULE_NOT_FOUND: /workspace/rg`，不是 `command not found`。排查"容器里为什么没有某个工具"时先看这条，别误判成我们拼错了 argv。

非 root 宿主复跑（2026-12-14，WSL2 Ubuntu 22.04 + Docker 29.10.2）：Windows 宿主没有 uid 映射，`resolveWorkspaceOwner()` 直接返回 `undefined`，所以"容器内非 root"这条只能换 Linux 宿主证。做法是在本机 WSL 里下一份临时 Linux node（`/opt/mod-verify/node22`，不装进系统）、把仓库复制到 ext4（`/mnt/c` 上跑不了：`node_modules` 里的 esbuild 是 win32 版）、`pnpm install --frozen-lockfile --ignore-scripts`，然后以 `uid 1000` 用 `setpriv` 换身份（不创建系统账号，Docker 走 daemon 已监听的 `tcp://127.0.0.1:2375`）跑同一个测试文件：

| 宿主身份                       | 工作区属主  | 事实里的 `containerUser`        | 容器内 `getuid:getgid` | 结果     |
| ------------------------------ | ----------- | ------------------------------- | ---------------------- | -------- |
| root（WSL 默认 `wsl -e bash`） | `0:0`       | `root(workspace-owned-by-root)` | `0:0`                  | 2/2 通过 |
| uid 1000                       | `1000:1000` | `uid 1000:1000`                 | `1000:1000`            | 2/2 通过 |

这轮暴露并修掉的声明漏洞：宿主以 root 运行时，工作区属主是 0，`--user 0:0` 与不传等价、容器内仍是 root，但原实现按 `owner` 存在就写成 `{kind:'uid', uid:0}`，`doctor` 会显示 `workspace-owner(0:0)` 且 root 警告不触发 —— 事实声明与真实隔离水平相反。修法是抽出纯函数 `containerUserFor(owner)`：`uid === 0` 归到 `root`，原因细分 `no-uid-mapping`（win32）与 `workspace-owned-by-root`（宿主自己是 root），`doctor` 与交付报告都按原因给出不同措辞。集成测试的断言也从"平台三元"改成"与真实属主一致"，root 宿主这一跑把新分支也压住了。

### P0 · 隔离声明可读化（挂到 roadmap Phase 2 验收）{#p0-doctor}

`doctor` 已经输出 `sandbox.backend` / `degraded` / `coverage`（`runtime/runtime.ts` 的 `DoctorReport`），但用户看不出"这一档到底隔离了什么"。`sandbox/select.ts` 头部那条纪律：不能让"跑了沙箱后端"被读成"全都隔离了"。

动作：`doctor` 在 Docker 档输出五项——镜像、workspace 挂载路径、network 档、容器 uid、限额；`rg` 探测失败时给出"回退内置索引，大仓库会慢"的可行动提示（不打包 rg 二进制，理由见 §4）。

验收：

- [x] `tests/cli/doctor.test.ts` 断言五个字段，并覆盖两条边界：宿主后端不假装有容器限额、容器内 root 必须触发警告
- [x] 未装 Docker 的机器上 `doctor` 不崩：沙箱选择失败转成 `formatSandboxUnavailableReport`（报原因 / 结论 / 两条修复路径），`exit=1` 表示环境不达标而不是解析崩
- [x] `rg` 缺失时 `repo.search_text` 响应 `engine: "builtin"`，`doctor` 的 `检索` 行同步提示"安装 ripgrep 后自动切回"
- [x] 本机实跑 `mod doctor`：restricted 档显示"宿主执行，无容器镜像 / 限额"，docker 档显示镜像 / `/mnt/c/…` 挂载 / `none` 网络 / `root(no-uid-mapping)` / 限额；`检索` 行在容器档如实报"内置 walk（容器里没有 rg）"

### P1 · 本地索引（Phase 3 前置）{#p1}

外部推荐"SQLite FTS5 做本地索引"。结论：能做的不是问题，值不值得做才是——所以先跑基线再决定。本机 Node 22.23.2 的 `node:sqlite` 确实支持 `CREATE VIRTUAL TABLE … USING fts5`，技术上零新依赖。

T3.0 基线（2026-12-14 实测，rg 15.2.0）：`evals/index-baseline.json` 20 条查询 + 1 条负控（期望 `src/` 零命中，防止检索器虚报）；多词 AND 取交集，排序按"命中行数"。`pnpm run bench:search` 可复跑，逐条明细写到 `evals/index-baseline-result.json`（本地生成、不入库）。

| 排序方式                                | @3  | @5  | @10  | MRR  |
| --------------------------------------- | --- | --- | ---- | ---- |
| V-C 字母序（改动前的出厂行为）          | 25% | 35% | 45%  | 0.21 |
| V-A 命中数降序（已落地）                | 80% | 90% | 90%  | 0.63 |
| V-B 命中数 × 路径权重（src>tests>docs） | 90% | 95% | 100% | 0.78 |
| V-D 严格目录分档（`priorityDirs` 语义） | 95% | 95% | 100% | 0.82 |

判定：召回@5 = 90%（门槛 85%）、精度@3 = 80%（门槛 75%）→ `TOOLING_SUFFICIENT`。本仓库不缺"能不能找到"，缺的是"先读哪份"；排序问题用一条排序规则就能从 25% 拉到 80%，再靠目录分档到 95%，FTS5 在这条轴上没有独立价值。

改道（D-4，2026-12-14）：

1. 已落地：`repo.search_text` 的 rg 路径与内置扫描路径统一按"目录分档 → 命中数降序 → 路径升序"返回。此前 rg 路径按路径名排序（`files.sort()`），基线 @3 只有 25%，这是真缺陷。
2. 已落地为可选配置：`settings.search.priorityDirs`（有序数组，按层替换而非并集，避免打乱声明顺序）。声明后靠前目录优先；不声明（默认空）保持纯命中数排序，对已有仓库零行为变化。基线里声明 `src > tests > docs` 得 @3 95%，高于加权版 90% —— 分档不会被测试文件的高计数翻盘。

   ```json
   { "search": { "priorityDirs": ["src", "tests", "docs"] } }
   ```

3. FTS5 降级为条件触发：仓库规模到 rg 不可接受（>2 万文件，或单次搜索中位 >2s）、或需要跨仓离线召回时才启动；届时用同一份 baseline 做前后对比，不改口径。

保留的验收（改道后仍有效）：

- [x] `repo.search_text` 按相关性排序而非字典序，且 rg 与内置扫描两条路形状一致（`tests/tools/tools.test.ts`、`tests/tools/tools-builtin-edges.test.ts` 各一例）
- [ ] 探测失败时整体降级为 `LIKE` / 自研倒排，并记 `index.backend`，不静默半失败（仅当真的引入索引时适用）
- [ ] `PRAGMA integrity_check` 或行数与文件数对不上时 drop 重建，且重建不阻塞主循环（同上）
- [x] 相对纯 `rg` 基线有可测提升（同一份 20 条：精度@3 25% → 95%，召回@5 35% → 95%）

复核触发：索引体积超过仓库本身的 3 倍，或建索引耗时超过每千文件 5 秒。

延迟备注：基线 20 条里每查询中位 760–850ms，但这是 Windows 上一次查询要起 2 个 rg 进程的代价（进程启动占大头），不是搜索本身慢；真实工具一次调用只起 1 个进程。延迟不能当作上索引的理由。

调用边增量（2026-12-14，`repo.impact` 升级）：原先 `repo.impact` 只做反向导入图——谁 import 了变更文件。本轮在 Repo Map 索引里加 AST 解析：导入绑定（具名 / 命名空间 / 默认，跳过 `import type` 与类型仅命名项）+ 调用点（`foo(...)`、`ns.foo(...)`、`obj.method(...)`），解析到导入绑定后建调用边。impact 的 BFS 同时走导入边与调用边，受影响文件带 `invoked`：`true` 表示真的调用了变更模块，`false` 表示只是 import / 引用。

- [x] 三种调用点（直接标识符、命名空间成员、具名对象方法）都建边，`tests/tools/repo-impact.test.ts` 覆盖
- [x] `import type` 不产生依赖边；纯类型使用者不出现在 `affected`
- [x] 传递调用链到达：`A → B → C` 变更时，C 的调用方也被标出（depth 递增）
- [ ] 符号级回溯（未开工）：barrel `export { x } from './core'` 上的调用，沿符号定义追到 `core` 定义文件；依赖符号索引的增量缓存，排到下一增量

当前边界（不做声明外的事）：v1 不做实例类型解析，`this.method`、原型方法、工厂返回对象上的方法不在调用边里；跨模块重导出尚未沿符号定义回溯；调用边只解析"对象名能对上导入绑定"的情况，对不上就漏掉，不猜一个目标。

### P2 · 按需触发的能力 {#p2}

这四项都不进 P0/P1，触发条件写清楚，避免"技术栈里列了就装一个"。

| 项                    | 触发条件                                    | 验收口径                                                                                                                              |
| --------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Playwright（T-17）    | 开始做 Phase 4 浏览器验证                   | 作为工具后端接入：trace 落 `artifacts/`、失败可复现、页面只读不写 workspace、取消即回收浏览器进程                                     |
| OpenTelemetry（T-19） | 出现"跨进程对账 / 外部看板消费"需求         | span 覆盖 turn / 工具调用 / 模型调用；未接 OTel 时用 noop api 保持零开销；退出 `forceFlush`；span 与 `task.*` 事件可对账              |
| node-pty（T-14）      | 需要交互式命令（REPL、watch、ssh）          | 以 optionalDependency + 运行时探测接入；未安装时 `pnpm install --frozen-lockfile`、构建、测试全绿；安装后 Ctrl-C 与超时能杀整棵进程树 |
| Tree-sitter（T-08）   | 出现非 TS 语言仓库，且编译器 API 给不出语义 | wasm + `worker_threads`，不进主线程；构建不引入 native 依赖，单文件产物形态不变                                                       |

## 3. 决策记录

按"外部推荐 → 现状 → 结论"记录，包括被撤回的提议。留痕与结论同等重要。

T-05 Ink 已于 2026-12-30 采纳并落地，随后统一覆盖全屏与滚动历史两种 TUI。2026-12-14 曾暂缓：当时判断替换成本全在重写渲染层、Ink 的 React reconciler 可能与审批抢占流式输出的时序打架、对高频 token 追加没有天然优势，要求先在 `TuiIo` 后加一层 view model。本轮按用户要求落地：`cli/ui/tui/index.ts` 拆出共享类型与纯函数到 `tui/shared.ts`，全屏渲染迁到 `cli/ui/tui/fullscreen/io.ts`——`fullscreen/model.ts` 纯函数把状态投影为 `ScreenModel`（含选择菜单行），`fullscreen/components/` 下 7 个 React Ink 组件只负责排版，`input/line-editor.ts` / `input/keys.ts` 收敛输入编辑，`terminal.ts` 抽出 `TerminalOutput` 与 raw mode 判断；`--scrollback` 滚动历史随后迁到 `cli/ui/tui/scrollback/index.tsx`，用单个带 key 的 `<Static>` 写已提交历史（每 180 行换 key 控制内存）、动态区渲染看板/流式半行/输入行与选择菜单，输入同样由 Ink `useInput` 接管，不再切备用屏幕或自绘 ANSI 擦行；`cli/ui/tui/index.ts` 仅保留稳定导出面。两种界面共用 `TuiIo` 契约，审批菜单仍抢占输入区、滚动模式 40ms 合并帧与 50ms resize 去抖保持一致；测试补 `ink-model` / `ink-components` / `ink-interaction`（含 scrollback 交互）并改造原 `tui.test.ts` 断言，`verify:tui-pty` 真实 PTY 验证同时覆盖 fullscreen 与 scrollback。构建侧把 `ink`、`react` 及传递依赖按生产模式一起打进 `dist/`，避免运行时解析 `es-toolkit/compat` 桶文件导致的 Windows 冷启动 15–30s 延迟（`scripts/check-bundle-size.mjs` 的 gzip 预算已按新基线调整）；全屏头部第二行改为长工作区路径只收窄尾部，固定引导文案不再被整行截断。

T-06 官方模型 SDK 不作 transport。真正的资产在 `provider-http` + `streaming` + `gateway`：重试要发成 `task/api_retry` 事件、`--base-url` 要能覆盖、出口要过 `mcp/http-security` 那套私网校验。SDK 自带 fetch / 超时 / 重试，等于把这三块的内部控制权交出去。要用就只取类型与工具 schema，或做可选 adapter 并用现成的 `--script` 回放通道跑行为一致性对比。

T-08 Tree-sitter 只在多语言时引。TS 项目里编译器 API 给的是语义（类型、导出、引用），语法树给不了；而 native addon 会破坏"单文件 bundle + 无原生模块"的分发形态。多语言真要做，用 wasm + worker（`tools/builtin/repo.ts` 已经在用 worker 跑重活）。

T-09 ripgrep 保持探测式，不打包二进制。`audit/ADR_2026-12-10_TECH_SELECTION.md` 决策 2 已定：探测 `rg --version`，可用则走 rg，不可用回退自研实现，`engine` 字段标注。曾提议"打包分发 rg 二进制"——撤回：与"不做硬依赖"的决策冲突，改成 doctor 给提示。复核触发：发行包把 rg 预装成事实标准时，删掉自研路径。

T-10 FTS5 新增；2026-12-14 降级为条件触发。见 P1：基线显示纯 `rg` 召回@5 已 90%，FTS5 的增量集中在排序，而排序缺陷用一行排序规则就修掉了（字母序 25% → 命中数降序 80%）。与 ADR-4（混合检索而非纯向量）一致：先把词法做对，再谈索引与向量。

T-11 SQLite 保持，风险关在一个文件里。`node:sqlite` 仍标 experimental（启动会打 `ExperimentalWarning`），所以 `store/driver.ts` 只暴露 `openDatabase` 与两个结构类型。复核触发：Node 升到下一个 LTS 仍 experimental，或出现绕不开的 API 变更。

T-12 Drizzle 不做。Store 是事件溯源 + 版本冲突重试（`runtime/task-write.ts`），写入密集、SQL 手写更可控；Drizzle 的 SQLite 驱动不基于 `node:sqlite`，等于把刚隔离掉的 experimental 依赖再焊死一遍。表只有五六张，查询构建的收益撑不起这个代价。

T-13 Docker 保持"默认子进程 + 显式 Docker"。ADR 决策 3 已定，不回到"默认 Docker"：那会把首次运行门槛换成"Docker Desktop 已装且在跑"。安全诉求用 `requireIsolation` + fail-closed 表达，不靠默认值。本次补证据时修掉一处平台缺陷：Windows 客户端 + WSL 里的 Linux 守护进程，挂载源必须映射成 `/mnt/<drive>/…`（`resolveDaemonMountSource()`），否则 `docker run` 直接报 invalid volume specification。

T-14 PTY 可选。当前 `spawn(executable, args[])` 不经 shell，生命周期与输出上限都有；PTY 只对交互式命令有价值，且是原生模块。做成 optionalDependency 比做成默认依赖更符合分发形态。

T-15 MCP 继续自研。`mcp/http-security.ts` 要先解析 DNS、核对私网段、pin 到 socket 的 `lookup`、且不跟随重定向；官方 SDK 的 transport 抽象表达不了"校验后 pin"。曾提议"用官方 SDK 替换 transport"——撤回：已用 SDK 起对端跑 `tests/mcp/mcp-conformance.test.ts`（4 条，锁线格式），这是更便宜的防漂移方式。复核触发：自研 Client 连续两个版本跟不上 spec。

T-18 Pino 不引。`logger.ts` 已在写入口统一过 `redactSecrets`，pino 的 `redact` 路径收益已被覆盖；剩下的 child logger 与 transport 现在没有多目标 sink 需求。曾提议"P1 换成 Pino"——撤回，理由与 ADR 决策 5 一致。触发条件：需要日志轮转、多路 sink、或采样降噪。

T-19 OTel 暂缓。`traceId` 已经在 `LogRecord` 和事件里透传，缺的是导出与看板消费者。等有外部消费方再引，否则只是把本地字段多包一层。

T-21 simple-git 不做。worktree 要 `--no-checkout`、detached HEAD、`--porcelain` 逐行解析，还要靠 stderr 判定失败原因；simple-git 是同一 CLI 的包装，错误对象反而会吞掉 stderr 细节。

T-20 自研 Patch / T-22 VitePress 保持。Patch Engine 的安全校验（read-before-edit、mtime 外部修改检测、参数 hash）是产品核心，第三方 diff 库不提供这些语义；VitePress 已在用，注意 `2.0.0-alpha.21` 是 alpha，锁版本。

## 4. 明确不做

- 不引 Drizzle：见 T-12。
- 不换 simple-git：见 T-21。
- 不引 Pino：见 T-18。
- 不把 官方模型 SDK 当 transport：见 T-06；只作类型来源与对端。
- 不把 MCP SDK 当 transport：见 T-15；只作对端测试。
- 不引 tree-sitter native binding：见 T-08。
- 不把 ripgrep 变成硬依赖或随包分发二进制：见 T-09。
- 不把 Docker 设为默认后端：见 T-13。

## 5. 与既有决策的关系

不与 `architecture.md` 的 ADR-1…ADR-11 冲突；与 `audit/ADR_2026-12-10_TECH_SELECTION.md` 的决策 1–5 一致（本次新增 T-10 FTS5 与 P0 证据闭环两条，均未推翻已落地决策；T-10 经 T3.0 基线后降级为条件触发，见 P1 的 D-4）。

本文新增的裁决只在两种情况下改动：外部推荐的库出现这个仓库真正缺的能力，或复现了现有实现解决不了的问题。改动时同步三处：本文、`architecture.md` §4、`docs/index.md` 的技术栈摘要。
