# Roadmap · 未完成事项与验收标准

> 本文只维护还没做的事：每项给所属阶段、验收标准与今天的现状。已完成阶段的实现史、当时的实跑记录与验收数字见 git 历史中的 [ROADMAP_2026-12-18_CLOSED_PHASES.md](https://github.com/OPQ741/mod-agent/blob/7f10608/docs/audit/ROADMAP_2026-12-18_CLOSED_PHASES.md)（已移出仓库，链接指向删除前提交）。
>
> 分工：能力缺口看本文；`src/` 内部的结构债看 [codebase-map.md](./development/codebase-map.md) §6；某层“该有但还没有的契约”看 [architecture-layers.md](./development/architecture-layers.md) §5。Phase 表示依赖顺序，不是发布日期；单条能力的机制设计在对应专题文档，本文不重复。

```mermaid
flowchart TB
    subgraph F["第一层：能跑通（地基）"]
        P0["Phase 0 基线与技术验证"] --> P1["Phase 1 纵向 MVP 闭环"]
        P1 --> P2["Phase 2 可靠性补齐"]
    end
    subgraph SM["第二层：变聪明"]
        P3["Phase 3 代码理解增强"] --> P4["Phase 4 Skills / MCP / 浏览器验证"]
    end
    subgraph AD["第三层：扩规模（可选）"]
        P5["Phase 5 团队与企业能力"] --> P6["Phase 6 选择性多 Agent"]
        P6 --> P7["Phase 7 自治与续跑"]
        P7 --> P8["Phase 8 工作流 / 团队 / 后台舰队"]
    end
    P2 --> P3
    P4 --> P5
    style F fill:#d4edda
    style SM fill:#e7f1ff
    style AD fill:#fff3cd
```

## 1. 阶段状态

| 阶段                            | 状态   | 说明                                                               |
| ------------------------------- | ------ | ------------------------------------------------------------------ |
| Phase 0 · 基线与技术验证        | 已完成 | Provider / Worktree / 命令沙箱 PoC 与最小评测集；沙箱证据见归档    |
| Phase 1 · 纵向 MVP 闭环         | 已完成 | MVP 清单 26 项中 25 项已勾，唯一缺口见 §2 第 1 条                  |
| Phase 2 · 可靠性补齐            | 已完成 | 检查点、租约、预算、暂停 / 恢复 / 取消、双后端流式、分层压缩已落地 |
| Phase 3 · 代码理解增强          | 部分   | 检索排序与影响分析（导入边 + 调用边）已落地；其余见 §2             |
| Phase 4 · Skills / MCP / 浏览器 | 部分   | Skills、MCP 客户端、插件 bundle 已落地；其余见 §2                  |
| Phase 5 · 团队与企业能力        | 未开始 | 全部在 §2                                                          |
| Phase 6 · 选择性多 Agent        | 未开始 | 只读子代理已有；对等编排需评测证明收益后再谈                       |
| Phase 7 · 自治与续跑            | 未开始 | 全部在 §2                                                          |
| Phase 8 · 工作流 / 团队 / 舰队  | 未开始 | 全部在 §2                                                          |

## 2. 未完成事项

只列还没有对应实现的能力。每条都要能被一条测试或一次实跑验证，不接受“写了文档就算做了”。

| 事项                             | 阶段    | 验收标准                                                                                                                         | 现状                                                      |
| -------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 无关文件变更的语义拦截           | Phase 1 | 改动与计划语义不符时能拦下，而不只是 `maxChangedFiles` / `maxChangedLines` 阈值                                                  | 只有阈值守卫                                              |
| 符号级跨文件回溯                 | Phase 3 | 影响分析能沿符号定义回溯到 barrel 重导出与 `this.method`                                                                         | v1 只有导入边 + 调用边                                    |
| 测试映射                         | Phase 3 | 从源码改动定位到该跑的测试文件，且漏报率可测                                                                                     | 未做                                                      |
| 符号增量索引                     | Phase 3 | 改文件后索引增量更新，失效不产生错误结论                                                                                         | 未做                                                      |
| 长期记忆（四类型 + 召回）        | Phase 3 | 跨会话能命中相关条目，召回不增加首 token 等待                                                                                    | 未做，落点见 layers §5                                    |
| FTS5 全文索引（条件触发）        | Phase 3 | 仓库 > 2 万文件或单次搜索中位 > 2s 时启用，召回不低于现状                                                                        | 未做，当前靠 `rg` + 排序                                  |
| Worktree 完整子能力              | Phase 4 | `.worktreeinclude` 跨 worktree 拷贝、`EnterWorktree` / `ExitWorktree` 工具、`WorktreeCreate` / `WorktreeRemove` hooks 四条硬拦截 | 只有创建 / 清理 / diff                                    |
| Playwright 页面验证              | Phase 4 | UI 复现、截图与 E2E 产物可归档，失败可回放                                                                                       | 未做                                                      |
| Advisor / 辅助模型封装（ADR-11） | Phase 4 | 三处调用点共用一处封装，且复用主模型 prompt cache                                                                                | 未做                                                      |
| 远程 marketplace                 | Phase 5 | 未声明 sha 锁定的远程 source 拒绝安装                                                                                            | 只有本地 bundle                                           |
| Artifact 四态可见性              | Phase 5 | 分享链接可撤销，`kind: "html"` 走独立子域 + CSP `sandbox`                                                                        | 只有本地私有产物                                          |
| Channels 事件驱动                | Phase 5 | CI / 消息 / 告警可推入运行中的会话，且不携带用户权威                                                                             | 未做                                                      |
| 团队与企业能力                   | Phase 5 | 跨租户隔离与审计通过安全测试；组织下发的白名单个人配置翻不了案                                                                   | 未做                                                      |
| 选择性多 Agent                   | Phase 6 | 相较单 Agent 基线有可测的成功率 / 成本收益                                                                                       | 未开工，ADR-1 要求先有评测                                |
| Mods 函数级扩展点                | Phase 6 | —                                                                                                                                | **已否决**（ADR 2026-12-11 决策 2：不做进程内函数级 mod） |
| `/goal` 目标追达                 | Phase 7 | 目标不可达时能 `impossible` 刹车，裁判不被主 agent 话术带走                                                                      | 未做                                                      |
| `/loop` 定时与自排程             | Phase 7 | cron 关闭时任务落盘，下次开机可续跑                                                                                              | 未做                                                      |
| Auto Mode 自动批准               | Phase 7 | 分类器拿不准一律回落确认，`deny` 不可绕过                                                                                        | 未做                                                      |
| Routines 三档触发                | Phase 7 | 三种触发都按发起者权限判定，部署者不能借道越权                                                                                   | 未做                                                      |
| `speedTier` / `planPhase` 别名   | Phase 7 | fast 模式击缓存有 UI 提示，降级可观测                                                                                            | 未做                                                      |
| Scheduler（同进程排队）          | 跨阶段  | 两个任务并发提交，租约互斥、事件 seq 不撞                                                                                        | 租约与单飞锁已就位，缺排队器                              |
| span 级 trace（OTLP）            | 跨阶段  | 一次任务能还原父子耗时并导出 OTLP                                                                                                | 只有计数型 metrics                                        |
| LSP 适配                         | 跨阶段  | 非 TS 仓库也能 definition / references                                                                                           | 符号能力只走 TypeScript Compiler API                      |
| Dynamic Workflows                | Phase 8 | 失败隔离成单点，不重做已完成前缀                                                                                                 | 未做                                                      |
| Agent Teams                      | Phase 8 | 跨会话通信不产生越权，跨机消息必经真人确认                                                                                       | 未做                                                      |
| Background Fleet                 | Phase 8 | 关掉终端仍能跑完并交付 draft PR                                                                                                  | 未做                                                      |

## 3. MVP 验收清单

### 产品闭环

- [x] 用户可选工作区、输入自然语言需求并创建任务；
- [x] TUI 实时展示状态、工具执行、计划、审批、diff、验证结果；
- [x] 支持 plan-only 与 edit 模式；
- [x] 最终报告列出改动、真实运行的命令、结果、未执行项与风险。

### Agent 与代码修改

- [x] 支持搜索、读文件、精确补丁、diff、项目规则加载；
- [x] 计划与工具参数均过 Schema 校验；
- [x] Agent 修改只作用于任务授权工作区；
- [x] 基准 hash 冲突时不静默覆盖新内容；
- [x] 未读文件不得编辑（read-before-edit 代码层强制）；文件在读取后被外部修改时写入被 mtime 校验拦下；
- [x] 工具错误（幻觉工具名、替换串未命中、命令非零退出）作为 tool_result 回喂，模型可自修复而非中断；
- [ ] 无关文件变更与异常大改动可触发策略拦截。

### 可靠性

- [x] 库中保存任务状态、事件、工具调用与检查点；
- [x] 取消、暂停、恢复与最长运行时间生效；
- [x] 模型/工具超时有明确错误码与重试策略；
- [x] 重启与重复投递不导致状态错乱；
- [x] 外部非幂等动作结果未知时不无条件重试。

### 安全

- [x] 沙箱非 root、资源限额、工作区挂载限制与网络策略已验证；
- [x] 默认阻止访问密钥与工作区外路径；
- [x] 高风险工具审批与参数 hash 绑定；
- [x] MCP 返回内容按不可信数据处理；
- [x] 审计日志不含明文密钥。

### 测试与评测

- [x] 至少 30–50 个内部任务用例，覆盖功能、bug、测试、重构与安全边界；
- [x] 每个改动记录实际运行的验证命令与退出码；
- [x] Prompt、模型、工具或检索更改后自动跑关键回归集；
- [x] 有 Task Success、First-pass Validation、Cost per Successful Task 等指标。

## 4. 各阶段的业界对照（2026-08 核实）

| 阶段             | 关键机制                                                                                                                                                                                               | 业界实证来源（已 fetch）                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1 规则加载 | 直接采用 `AGENTS.md`（就近覆盖、嵌套），不造私有文件                                                                                                                                                   | https://agents.md ；https://docs.devin.ai/cli/reference/configuration/config-file                                                                                                                             |
| Phase 1 产物     | 改动即 commit + 自动分支命名（`<工具名>/<基线>-<随机串>`），永不直接推 main                                                                                                                            | https://aider.chat/docs/git.html ；https://v0.dev/faq                                                                                                                                                         |
| Phase 2 检查点   | checkpoint 与 auto-approve 捆绑设计；三态恢复（文件 / 对话 / 两者）；命名快照 + 不可逆警示                                                                                                             | https://docs.cline.bot/core-workflows/checkpoints ；https://docs.windsurf.com/windsurf/cascade/cascade                                                                                                        |
| Phase 4 集成     | Skills 按需加载（SKILL.md ≤500 行 + 分包）；规则 frontmatter 激活矩阵；MCP 工具 = 任意代码执行、调用前显式同意                                                                                         | https://code.claude.com/docs/en/skills ；https://cursor.com/docs/rules ；https://modelcontextprotocol.io/specification/                                                                                       |
| Phase 5 团队     | Devin 三件套工作台（Shell / IDE / Browser）+ 可接管 + IM 派活；Copilot custom agents + Automations（定时 / 事件触发）；云端每任务独立 worktree + 每轮自动 commit/push                                  | https://docs.devin.ai/get-started/devin-intro ；https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-github ；https://kilo.ai/docs/code-with-ai/platforms/cloud-agent |
| Phase 5 安全     | 团队放权但「发起者不可自批」+「Actions 默认不自动跑」；fail-closed 沙箱 + 域名级网络过滤                                                                                                               | https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-github ；https://docs.devin.ai/cli/reference/configuration/config-file                                           |
| Phase 6 多 Agent | 子代理独立上下文 + 只回传结果；并行写文件用 detached-HEAD worktree；mission 并行要求自治等级先到 high；子 agent 默认后台、摘派生工具                                                                   | https://zed.dev/docs/ai/tools ；https://zed.dev/docs/ai/parallel-agents ；https://docs.factory.ai/droid-cli/cli-reference.md                                                                                  |
| Phase 8 前沿     | 确定性脚本编排（pipeline 默认无 barrier、StructuredOutput、journal 续跑）；对等团队（跨会话不携带用户权威、bridge bypass-immune、记忆跳过 secret）；后台舰队（on-demand daemon、commit/push/draft PR） | https://diwang.info/how-claude-code-works/#/ （Claude Code 架构深度分析，21 章；前沿见第 17–21 章）                                                                                                           |
| 跨阶段实现细节   | 工具延迟加载/并行、read-before-edit 与 mtime、分层压缩、双后端流式、前缀缓存、记忆语义召回、Skills inline/fork、/goal·/loop·Auto Mode 自治                                                             | https://diwang.info/claude-code-from-scratch/#/ （Claude Code 最小实现逆向教程，16 章）                                                                                                                       |
