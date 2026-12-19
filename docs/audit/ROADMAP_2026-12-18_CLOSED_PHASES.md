# Roadmap 快照 · 2026-12-18 归档

> 本文是 roadmap 原有“阶段实现史”部分的归档副本：Phase 0–8 的实现清单与状态叙述、建议优先开发顺序、以及沙箱证据结清的实跑记录。内容保持原样、不回改。
>
> 归档原因：这些段落是完成史——每段都以“已落地 + 当时的验收数字”结尾，留在正文里会让“下一步做什么”淹没在过去里。仍然没做的能力已迁回 roadmap 的“未完成事项”表，那张表才是需要维护的部分。
>
> 唯一的后处理：相对链接按仓库约定改成 GitHub 绝对链接（`audit/` 不参与站点构建，相对链接会失效），其余文字未改。

---

## 1. 开发路线

### Phase 0 · 基线与技术验证

产出：需求边界、威胁模型、模型 Provider PoC、Git Worktree PoC、命令沙箱 PoC、最小评测集。
验收：能在测试仓库安全读文件、调用一次模型、返回结构化工具调用，并在隔离工作区成功跑一个项目测试命令。

### Phase 1 · 纵向 MVP 闭环

实现：任务创建、状态机、事件流、仓库扫描、规则加载、精确搜索、读文件、补丁编辑、git diff、命令执行、基础审批、类型检查/测试、交付报告；静态/动态系统提示词组装（见 [system-prompt.md](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/system-prompt.md)）、编辑安全（read-before-edit、mtime 外部修改检测、引号容错）、工具错误作为 tool_result 回喂的自修复。成本极低的输入净化也放这一期：不可见字符剥离（零宽、双向控制、Unicode Tag 段）与提示"Removed N invisible characters"（见 [security.md §1](https://github.com/OPQ741/mod-agent/blob/master/docs/security.md)、[context-engineering.md §6](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/context-engineering.md)）；CLI 与 SDK 共用同一 runtime 内核的骨架（ADR-10，见 [architecture.md §2](https://github.com/OPQ741/mod-agent/blob/master/docs/development/architecture.md)），Phase 1 就先把 `sdk.query()` 走同一 loop 的实现路径定死，后期不再有"SDK 与 CLI 行为漂移"的债。
验收：覆盖"改一个组件""修一个 bug""补一个测试"三类端到端任务；失败与取消可观察；用户可审 diff；工具执行有审计；未读先编辑、文件被外部改动等场景能被代码层拦下；复制粘贴含不可见字符的 prompt 被剥离并提示。

### Phase 2 · 可靠性补齐

实现：SQLite 检查点、执行租约、幂等工具执行、分层超时、失败分类、有限重试、暂停/恢复/取消、资源预算、用户原有变更保护；流式双后端适配与前缀缓存（[model-gateway.md](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/model-gateway.md)）、分层压缩流水线（大结果持久化 → 裁剪 → 去重 → 摘要，[context-engineering.md §5](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/context-engineering.md)）、工具延迟加载与只读并行执行、Plan 模式只读契约与四选项审批（[agent-loop.md §3.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/agent-loop.md)）。Phase 2 一并交付：Output Style 作为一等子系统（[system-prompt.md §6.1](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/system-prompt.md)，与权限档正交的行为轴）；`dontAsk` 权限档进入判定管线（[security.md §4.2](https://github.com/OPQ741/mod-agent/blob/master/docs/security.md)，CI/headless 未显式给档时的默认回落）；`startup_failure_reason` 枚举与 `system/api_retry` 独立事件、`permission_denials` 收尾数组（[data-and-events.md §1.3](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/data-and-events.md)）；会话消息队列 vs 中断的 TUI 契约（[agent-loop.md §2.5](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/agent-loop.md)）与权限模式跨 resume 的恢复矩阵（[agent-loop.md §5.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/agent-loop.md)）。
P0-1 · 沙箱证据闭环（2026-12-14 增补）：Docker 硬化参数已写死在 `buildDockerArgs`（cap-drop / no-new-privileges / read-only / tmpfs 限额 / `--pids-limit` / `--memory` / `--cpus` / 按属主 `--user`），CI 的 `docker-sandbox` job 也已经真跑 `tests/sandbox/sandbox-docker.integration.test.ts`（文件系统只读、断网、掉能力、取消回收容器）。要收口的是两处证据：容器内 cgroup 限额读数断言（现在只断言 argv 有参数，没断言容器里真的生效）、Windows 宿主无 uid/gid 因而容器内为 root 的显式声明。

P0-2 · 隔离声明可读化（2026-12-14 增补）：`doctor` 从 `sandbox.backend` / `degraded` / `coverage` 扩到五项可读字段（镜像 / 挂载 / 网络档 / uid / 限额）；`rg` 探测失败时给"回退内置索引，大仓库会慢"的可行动提示，不打包 ripgrep 二进制（依据 [ADR](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-10_TECH_SELECTION.md) 决策 2）。逐项验收清单见 [tech-stack.md](https://github.com/OPQ741/mod-agent/blob/master/docs/reference/tech-stack.md)。

状态（2026-12-14 更新）：P0-2 已落地并复核——`SandboxIsolationFacts` + `describeIsolation()` 三档实现、`doctor` 五项输出、`rg` 检索行、"沙箱选择失败时仍出诊断"（`formatSandboxUnavailableReport`）。P0-1 已在本机 Windows + WSL2（cgroup v2）真实 Docker 上实跑通过：`tests/sandbox/sandbox-docker.integration.test.ts` 两条全绿（文件系统只读、断网、掉能力、cgroup 限额读数 512m / 0.5 CPU / 128、取消回收容器），并顺带修掉 Windows + WSL 守护进程的挂载源映射（`C:\…` → `/mnt/c/…`，修前 docker run 直接报 invalid volume specification）。交付报告也已接上同一份事实（`## Sandbox isolation` 段），并用 `--script` 回放做了产品级验证：容器内 `uname -s -m` = `Linux x86_64`、`id -u` = `0`、`nslookup` 报 Network unreachable、`memory.max` = 2147483648。非 root 分支已在本机 WSL2 Ubuntu 22.04 上以 uid 1000 实跑证掉（同一测试文件 2/2 绿，容器内 `getuid` = 工作区属主 = 1000），并用 root 宿主对照跑了一次，顺手修掉「工作区属主为 0 时被写成 uid 映射」的事实漏洞（`containerUserFor`，见 [tech-stack.md](https://github.com/OPQ741/mod-agent/blob/master/docs/reference/tech-stack.md) 验证表）。另外把测试里的临时目录清理统一收进 `tests/helpers.ts` 的 `removeTempDir`（`fs.rm` + `maxRetries`）：62 worker 并行时 Windows 会偶发 `EBUSY: resource busy or locked`（刚退出的 git 子进程或杀毒扫描还握着句柄），一次全量因此红 8 条、单跑即绿 —— 这是环境抖动，不该让人怀疑被测逻辑。

验收：在模型超时、工具超时、崩溃、重复投递、审批过期等故障注入下，任务状态与文件变更一致且可追踪；压缩只在 turn boundary 触发、不破坏工具调用配对；缓存命中率可观测；重试过程可回放（`retry.api` 事件齐全）；`--resume` 跨高危模式（bypass / root / `--restricted`）不静默继承；沙箱证据：Linux CI 上容器内 `memory.max` / `cpu.max` / `pids.max` 读数与 `--memory` / `--cpus` / `--pids-limit` 一致，网络档 `none` 时容器内出不去，非 Linux 宿主启用 Docker 时 `doctor` 与交付报告都明确写"容器内 root、无 uid 映射"，`mod doctor` 打出镜像 / 挂载 / 网络档 / uid / 限额五项（[tech-stack.md](https://github.com/OPQ741/mod-agent/blob/master/docs/reference/tech-stack.md)）。

### Phase 3 · 代码理解增强

实现：TS 符号索引、依赖关系、测试映射、影响分析、增量索引；按评测收益再补 Embedding/混合检索；长期记忆的四类型分类、语义召回（sideQuery）与异步预取（[context-engineering.md §5.4](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/context-engineering.md)）。
验收：相比只用 `rg` 的基线，目标文件召回率、上下文相关性或成功率有可测提升；索引失效不导致错误结论；记忆召回零额外等待、命中条目相关且可判定时效。

状态（2026-12-14）：P1 的前置基线已跑完（`pnpm run bench:search`，20 条查询 + 1 条负控，数据集 `evals/index-baseline.json`），判定 `TOOLING_SUFFICIENT`——纯 `rg` 召回@5 = 90%，不缺召回，缺排序。据此改道（[tech-stack.md](https://github.com/OPQ741/mod-agent/blob/master/docs/reference/tech-stack.md) 的 D-4）：`repo.search_text` 两条引擎路径统一按"目录分档 → 命中数 → 路径"返回，字母序 @3 只有 25%，修后 80%，再由 `settings.search.priorityDirs`（默认空）声明 `src > tests > docs` 拉到 95%。FTS5 全文索引降级为条件触发（>2 万文件或单次搜索中位 >2s），不再排进本期。

调用链影响分析（2026-12-14 增量）：`repo.impact` 从纯反向导入图升级为两层边——导入边 + 调用边（AST 解析导入绑定与调用点，`import type` 不入边），受影响文件带 `invoked` 标记区分"真调用"与"只引用"。边界：v1 不做实例类型解析，`this.method` / 原型方法不在调用边里；跨模块重导出（barrel）尚未沿符号定义回溯。剩余未开工：跨文件依赖图的符号级回溯、测试映射、符号增量索引。

### Phase 4 · Skills、MCP 与浏览器验证

实现：Skill 加载/版本、inline / fork 执行模式与双触发路径（[tools-and-extensions.md §6.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）、Skill listing 预算（1% 窗口 + 单条 1,536 字符 + 从最少调用先丢，见 [tools-and-extensions.md §6.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）、MCP Client（按 2026-07-28 无状态规范实现：stdio / Streamable HTTP、三段式命名、工具名 128 字符显式校验不静默丢、凭据名模板变量例外、懒加载与失败隔离、列表缓存、MRTR 交互、错误码 `-32602`，见 [tools-and-extensions.md §1.1](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)、[tools-and-extensions.md §1.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）、外部文档/代码托管集成、Playwright 页面验证与截图产物。Worktree 完整子能力也在这一期：`.worktreeinclude` 跨 worktree 拷贝 gitignored 文件、`EnterWorktree` / `ExitWorktree` 一等工具、`WorktreeCreate` / `WorktreeRemove` hooks（任何非零退出即失败）、`--worktree` CLI flag 与 `isolation: worktree` 子代理配置、四条硬拦截（[code-editing.md §3.3](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/code-editing.md)），把 worktree 从"我们建了个目录"升级为"我们拦得住回流"。Advisor / 辅助模型统一封装（ADR-11，[model-gateway.md §2.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/model-gateway.md)）同期落地，供 Phase 6 多 Agent 与 Phase 7 自治复用。Plugin 声明式打包同期落地（[tools-and-extensions.md §7.1](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）：清单 schema 一次定死三种覆写语义（追加 / 替换 / 合并）、本地 marketplace + `github` / 仓库相对路径两档 source、`mod plugin details` 审计入口，Phase 4 不做在线 marketplace。
验收：MCP 工具调用带权限与审批信息；恶意工具描述不能绕过策略；单个 MCP server 挂起不影响其余工具；worktree 隔离会话期间任何写主检出、`git -C` 逃逸、`cwd` 落回主检出都被拦下且审计事件带 `bypass-immune` 标签；浏览器结果可复现并归档；plugin 装前 `mod plugin details` 打出 Component inventory，未声明 sha 锁定的远程 source 拒绝安装。

### Phase 5 · 团队与企业能力

实现：多租户、RBAC、组织级策略、费用限额、仓库级配置、审计导出、团队评测看板、PR 工作流、可控模型路由（含 Web 控制台 + BFF + PostgreSQL + 队列）。企业 managed 键集合同步落地：`allowManagedPermissionRulesOnly` / `allowManagedHooksOnly` / `allowManagedMcpServersOnly` / `availableModels`（组织级模型 allowlist，见 [model-gateway.md §2.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/model-gateway.md)）/ `requiredMinimumVersion` / `requiredMaximumVersion` / `blockedMarketplaces` / `strictKnownMarketplaces`（组织 marketplace 白名单，与 `allowManagedMcpServersOnly` 同级；见 [tools-and-extensions.md §7.1](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）；managed 文件解析失败即拒绝启动这条 fail-closed 行为也在此期定死（[security.md §6](https://github.com/OPQ741/mod-agent/blob/master/docs/security.md) 验收清单）。Artifact 分享与 Channels 事件驱动同期落地：Artifact 从 MVP 的"本地产物 + 私有"扩到四态可见性（组织内 / 分享链接 / 公开）与 `<artifact-reply>` 交互回灌（[tools-and-extensions.md §3.1](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）；Channels 把 CI 结果 / chat 消息 / 监控告警从外部推入正在跑的会话（[agent-loop.md §2.6](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/agent-loop.md)），与 Artifact 一起构成"团队从会话外看进来 + 团队从会话外喊进来"两条通路。远程 marketplace（`npm` / `archive` 两档 source，强制 sha 校验）同期落地。
验收：跨租户隔离与审计通过安全测试；团队可追踪成本、成功率、审批与模型版本；组织侧下发的模型 allowlist、hooks 白名单、MCP 白名单、marketplace 白名单在个人配置里翻不了案；Artifact 分享链接可撤销、`kind: "html"` 走独立子域 + CSP `sandbox`；Channels 事件不携带用户权威、未宣告的事件类型丢弃,不崩溃。

### Phase 6 · 选择性多 Agent

基于评测决定是否引入只读分析、测试分析、diff Review 子 Agent；上线前验证相较单 Agent 基线的效果、成本与延迟收益。子 Agent 用同一 Agent 类配置化实现，落实四层工具过滤（只读、禁递归、权限继承、白名单）、独立上下文与输出捕获（见 [verification-and-multiagent.md §5.5](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/verification-and-multiagent.md)）。Mods 函数级扩展点同期落地（[tools-and-extensions.md §7.2–§7.3](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/tools-and-extensions.md)）：`register(on, options)` 与 `($, e, next)` 三参中间件、事件分组、能改写别的扩展点向模型呈现的内容（`prompt.section` / `skill.prompt` / `tool.describe` / `command.describe`）、每个 API 方法同时是同名事件；策略 mod 与 mods 同批上（对应 Claude Code `sec-default`），最先加载、managed 与 deny 规则优先、用户关不掉，不留"装了 mods 但没策略 mod"的裸奔窗口。Mods 只在 §6.5 hook 事件清单已经收敛稳定之后启用，否则改事件名就要重跑一遍 mod 兼容性。

### Phase 7 · 自治与续跑

在权限、沙箱、验证、子代理全部可靠后，再做长时自治（见 [autonomy.md](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/autonomy.md)）：`/goal` 目标追达（Stop hook 封装、独立评估器 JSON 三形状、判决走 API 层 schema、`impossible` 防死循环、停止条件回灌、迭代/成本上限）、`/loop` 定时与自排程续跑（解析三规则、`CronCreate` 固定间隔 7 天过期、Jitter 完整规则（recurring ≤ 半间隔 30 分钟、`*/5` 特例提前 15 秒、one-shot 遇 `:00`/`:30` 提前 ≤ 90 秒）、`ScheduleWakeup` 缓存感知 + `stop: true` 主动收尾、Esc 撤 wakeup、`CLAUDE_CODE_DISABLE_CRON` 与 `scheduled_tasks.json` 落盘、无新变化即停、headless 日志）、Routines 三档触发（`/loop` 会话内、`/schedule` 一次性脱离会话、Routines 支持定时 + API + GitHub 事件三种触发，权限按发起者而非部署者，见 [autonomy.md §2.5](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/autonomy.md)）、Auto Mode 动作自动批准（四规则桶、两段式 64/4096 裁决、reasoning-blind、不对称意图门槛、fail-closed、拒绝上限、权限传子代理）。模型路由的两个正交轴同期补齐：`speedTier: standard | fast`（fast mode 击缓存代价与限流自动降级，见 [model-gateway.md §2.2](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/model-gateway.md)）与 `planPhase / executePhase` 双阶段别名（`opusplan` 语义，规划用强、执行用弱）。
验收：评估器与执行分离、目标不可达时能 `impossible` 刹车、裁判不被主 agent 话术忽悠；循环有硬性上限且幂等；分类器拿不准一律回落确认、deny 不可绕过、子代理权限不被提权、只读工具不触发分类器；cron 关闭时任务落到 `scheduled_tasks.json` 下次开机可续跑；Routines 三种触发路径都按发起者权限判定、部署者不能借道越权；会话内切 fast / model 击缓存有 UI 提示，切 advisor / effort 无提示。

### Phase 8 · 工作流、团队与后台舰队

在 Phase 6 多 Agent 与 Phase 7 自治之上，再做三类高协作能力（均为可选项，按真实需求与评测驱动）：

- Dynamic Workflows（[dynamic-workflows.md](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/dynamic-workflows.md)）：确定性 JS 脚本编排，`agent/pipeline/parallel`、StructuredOutput、四道上限（并发 `min(16,CPU-2)` / 4096 item / 1000 agent / stall 重试 5 次）+ 25 agent / 1.5M token 软性警告、预算、worktree 隔离、journal 断点续跑；先做最小版（3 个 hook + 1 道并发）；
- Agent Teams（[agent-teams.md](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/agent-teams.md)）：对等组队、共享任务/记忆/产出、`SendMessage` 四种寻址；安全规则随通信一起上：跨会话消息不携带用户权威、转发被拒动作即权限洗白、跨机 bridge 为 bypass-immune 必问人、团队记忆跳过 secret；先做同进程对等，再跨会话；
- Background Fleet（[background-fleet.md](https://github.com/OPQ741/mod-agent/blob/master/docs/concepts/background-fleet.md)）：会话内子 agent 后台化（Phase 6 已含）、`/bg` 脱终端、`claude agents` 表、commit/push/draft PR 收尾；daemon 健康检查/重生/孤儿收养最后做，且 on-demand 不常驻。

验收：工作流失败被隔离成单点、不重做已完成前缀；团队成员间通信不产生越权、跨机消息必经真人确认、共享记忆无密钥；后台任务关掉终端仍能跑完并交付 draft PR，且不直推主干/force-push/merge。

```mermaid
flowchart LR
    P0["Phase 0<br/>技术验证"] --> P1["Phase 1<br/>纵向 MVP 闭环"]
    P1 --> P2["Phase 2<br/>可靠性补齐"]
    P2 --> P3["Phase 3<br/>代码理解增强"]
    P3 --> P4["Phase 4<br/>Skills / MCP / 浏览器"]
    P4 --> P5["Phase 5<br/>团队与企业"]
    P5 --> P6["Phase 6<br/>选择性多 Agent"]
    P6 --> P7["Phase 7<br/>自治与续跑"]
    P7 --> P8["Phase 8<br/>工作流 / 团队 / 后台舰队"]
```

箭头只往右走、不允许跳级。每个阶段都有文末 [§3](https://github.com/OPQ741/mod-agent/blob/master/docs/roadmap.md) 那套可勾选的验收清单，过不了就不进下一阶段。

## 2. 建议优先开发顺序

一个熟悉 TypeScript 的工程师主导时，按此顺序推进，不先搭完整多 Agent 架构：

1. 先做 CLI/Worker 纵向原型：传入仓库与需求，完成"读 → 计划 → 补丁 → 测试 → diff 报告"，先不做漂亮 UI；
2. 加安全工作区：Git Worktree、受限命令运行器、路径与命令策略；没有沙箱就别对陌生仓库开放自动命令执行；
3. 做任务持久化与状态机：SQLite 状态、事件、检查点，支持暂停 / 恢复 / 取消；
4. 接 TUI 控制台：任务创建、事件流、审批、diff 与验证报告（自研 ANSI 布局 + Chalk 着色，不引 TUI 框架）；
5. 把能力模块化：Model Gateway、Tool Registry、Context Builder、Skills、MCP Client；
6. 搭评测与观测：先取基线数据，再按失败分类优化上下文、工具与模型；
7. 最后加高级能力：语义索引、浏览器自动化、多 Agent、自治续跑（/goal、/loop、Auto Mode）、工作流/团队/后台舰队、PR/Issue、团队权限。

沙箱那条已在 2026-12-14 结清：本机 Windows + WSL2 实跑 `tests/sandbox/sandbox-docker.integration.test.ts`（只读根、断网、掉能力、cgroup 限额、取消回收容器全绿），用 `--script` 回放跑过产品级探针（容器内 `uname` = Linux、`id -u` = 0、`nslookup` 报 Network unreachable、`memory.max` = 2g、`ls /workspace` 可见挂载），交付报告与 `doctor` 都写出同一份五项事实；「非 root」则在同一台机器的 WSL2 Ubuntu 22.04 里以 uid 1000 非 root 宿主 实跑同一测试证掉（临时 Linux node + ext4 副本，容器内 `getuid` 与工作区属主一致，2/2 绿），不再依赖等 CI 复跑。这轮还顺带修掉一个事实声明漏洞：宿主以 root 运行时工作区属主是 0，`--user 0:0` 等于没降权，原先会被写成 `workspace-owner(0:0)` 让 doctor 的 root 警告漏报，现在按 `workspace-owned-by-root` 照实报 root。验收口径见 [tech-stack.md](https://github.com/OPQ741/mod-agent/blob/master/docs/reference/tech-stack.md)。「无关文件变更」目前只有 `maxChangedFiles` / `maxChangedLines` 阈值守卫，没有按计划语义判定哪些文件无关，所以对应条目仍留空。离线评测已扩到 39 条。其余条目以 `src/` 实现与 `tests/` 离线用例为准。
