# ADR 2026-12-11：扩展面收敛（计划状态 / bundle / 镜像 / 技能根）

- 状态：已采纳，决策 1–4 均已落地（2026-12-11）
- 基线：`master` @ `7e7b49b`（`refactor(store): 隔离SQLite驱动层…`）
- 相关：[ADR 2026-12-10 技术选型](./ADR_2026-12-10_TECH_SELECTION.md)、ADR-1（单主循环）、ADR-4（混合检索）、ADR-7（CLI-first）

## 背景

`docs/architecture.md` §5 长期有一节「设计稿里有、代码里没有」，列着 `planner/`、`tui/`、`plugins/`、`infra/`、`.agent/`。这五项不是"没做完"，而是**设计稿与实现的语义已经分叉**：要么换了个位置存在（plan 工具、TUI 单文件、`.mod/skills`），要么从没打算做（独立规划器）。

分叉本身不是问题，问题在于它一直是**只写在文档里的口头约定**。这次把四项都变成代码事实：能跑的补实现，不该做的写成决策与禁用面。

## 判定方法

沿用上一份 ADR 的三问：**它解决的可观测问题是什么？代价是什么？不做的代价是什么？** 三项里只要"不做的代价"说不清，就不做。

## 决策 1：不建 planner，把 `ExecutionPlan` 变成可执行状态

**问题**：`ExecutionPlan` 原本只在提交那一刻有意义 —— 计划落库、进检查点、进下一轮上下文，然后就**静止**了。执行到第几步、哪步卡住，模型下一轮只能靠翻历史里的那次工具调用自己回忆；人 review 时看到的计划文件永远停在"已提交"。

**处置**（`src/tools/builtin/plan.ts`、`src/runtime/runtime.ts`、`src/runtime/loop/*`）：

- `ExecutionPlanStepSchema` 增加 `status`（`pending` / `in_progress` / `done` / `blocked`）与 `note`；
- `PlanController.submit()` 统一两条入口：计划模式内提交 = 首次计划；**已有计划时再提交 = 修订**，不需要重回计划模式；
- 首次发 `task.plan_ready`，修订发 `task.plan_updated`（payload 同形，带 `revision` / `done` / `blocked`），消费端不必比对 payload 猜语义；
- 修订号写在计划体内（`ExecutionPlan.revision`），随检查点持久化，`--resume` 后接着数；
- 锚点与 `pending-steps` 只列未完成步骤，并给 `in_progress` / `blocked` 打标记；计划文件的勾选框直接反映状态；
- `saveCheckpoint` 的 `completedStepIds` 终于有真数据：从 `plan.steps` 里挑 `done` 的 id（此前一直是空数组、只做透传）。

**为什么不是独立规划器**：规划器的输入是"目标和代码"，输出是"计划"，而这两样在单主循环里本来就在手边。多一个进程意味着计划与执行的**事实来源**分裂：计划改了执行不知道、执行失败了计划不更新，又得发明一套同步协议。把状态放进同一个对象，修订就是一次工具调用。

**边界**：`exit_plan_mode` 在"没进计划模式且没有旧计划"时仍然拒绝 —— 否则它就成了不读代码直接拿写权限的捷径。依赖成环在 `validate` 里拦掉：跑不到"全部完成"的计划不算计划。

## 决策 2：plugins 只做声明式 bundle（skills + mcpServers）

**问题**：扩展面只有 MCP 与 `.mod/skills` 两条，但用户装第三个 MCP + 一组团队技能时，得改两处配置、记两种目录约定。

**处置**：`src/plugins/manifest.ts`（Zod 校验）+ `src/plugins/discovery.ts`（发现与合并）：

```jsonc
// <workspace>/.mod/plugins/<dir>/plugin.json   或   ~/.mod/plugins/<dir>/plugin.json
{
  "name": "team",
  "version": "1.0.0",
  "skills": ["skills"],
  "mcpServers": { "linear": { "command": "linear-mcp", "args": ["--stdio"] } },
}
```

- 发现顺序 project > user，同名 bundle 项目根胜出并留告警；
- `skills` 里的相对路径 realpath 之后必须落在 bundle 根内，`../..` 直接忽略并告警；
- `mcpServers` 与 settings 同 schema（`McpServerConfigSchema` 抽出来共用，避免两处漂移），合并规则是**只能补空**：settings 显式声明的同名 server 永远优先，bundle 覆盖用户配置属于提权路径；
- bundle 的 MCP server 一样要过 `approveMcpServer` 启动审批 —— bundle 不代替用户做决定。

**明确不做**：

- **函数级 mod**：Node 的 `vm` 不是安全边界，进程内加载第三方代码等于把权限模型交给对方；
- **命令型 hook**：hook 能改写入参、能跑任意命令，必须单独设计审批绑定，不能顺手挂在 bundle 上；
- **版本求解**：`version` 只做记录，冲突靠"同名不覆盖 + 告警"。

## 决策 3：infra 只缺镜像定义与发布，不缺代码

**问题**：`DockerBackend` 已经完整（`src/sandbox/index.ts`，含 rootless 探测、`--network none`、工作区属主传递），但没有任何入库的镜像定义，用户只能用 `node:22-alpine` 这类通用镜像 —— git 和 ripgrep 都不在里面，`repo.git_status` 与 rg 快速路径在容器里直接退化。

**处置**：`infra/docker/Dockerfile` + `.github/workflows/docker-image.yml`。

- 镜像 = `node:22-bookworm-slim` + `git` / `ripgrep` / `curl` / `python3` / `make` / `g++`，一层装完再清 apt 列表；`USER node`、`WORKDIR /workspace`；
- workflow 只在 **tag 或手动触发**时跑：镜像不是 CLI 的运行前提，塞进每次 PR 只换更慢的 CI；构建 amd64 + arm64 推 GHCR，推完 `docker pull` 回来 smoke test 一次（`node -v && git --version && rg --version`）；
- **镜像不是 CLI 的发布物**：CLI 走 npm；容器里跑的是被 Agent 调起的项目命令。默认后端仍是受限子进程，Docker 要显式启用并在 `settings.sandbox.image` 指定本镜像。

**未验证**：本机没有 Docker，镜像构建与 workflow 只在静态层面检查过（Dockerfile 语法、action 版本、权限），首次真实构建以 Actions 日志为准。

## 决策 4：`.mod/` 继续 gitignore，共享走多根 + 内容指纹

**问题**：`.mod/` 被忽略是**有意的**——克隆一个陌生仓库，不该让仓库里的 `SKILL.md` 正文直接变成你的指令集（技能正文会进上下文，等价于提示词注入面）。但"所以技能没法共享"是误读：它只是不该通过 `git add .mod` 共享。

**处置**（`src/skills/loader.ts`）：

- 四个根，优先级从高到低：`project`（`<workspace>/.mod/skills`）→ `user`（`~/.mod/skills`）→ `extra`（`MOD_AGENT_SKILLS_DIR`，`path.delimiter` 分隔多路径）→ `plugin:<name>`（bundle 贡献）；
- 同名技能先到先得，用正文 sha256 前 16 位做**内容指纹**：指纹相同 = 同一份内容被复制到多处（静默去重）；指纹不同 = 被影子覆盖，`logger.warn("skills.shadowed")` 记下 winner / shadowed —— 否则"我改了技能却没生效"无从查起；
- 工具结果返回 `source` 与**读取时重算**的指纹：技能正文可能在会话期间被改过，审计要看"读到的这一版"。

**不做**：不提供 `!.mod/skills` 之类的反向白名单。那会让"仓库自带技能自动生效"重新变成默认行为，等于用一个便利换掉一条安全边界。

## 后果

- `docs/architecture.md` §5 的「没有」叙述改成"现在对应什么"，并补 `plugins/`、`skills/`（多根）、`infra/` 的目录说明；
- `docs/data-and-events.md` 事件目录增加 `task.plan_updated`；
- `AGENTS.md` §4 增加计划 / 技能 / bundle 三行入口，改这些地方时先看对应测试；
- 新增测试：`tests/skills.test.ts`（5 条）、`tests/plugins.test.ts`（5 条）、loop / tools 里各补计划修订与 bundle 集成用例。

## 复核触发

- 计划：出现"跨任务的计划复用"或"计划与执行长期不一致且告警压不住"时，重新讨论是否需要独立规划器；
- bundle：出现"必须在进程内执行第三方代码"的真实需求时，先补沙箱与审批设计，再谈 mod；
- 镜像：首次真实构建暴露体积 / 启动时间问题，或用户报"容器里命令 127"；
- 技能根：出现团队共享目录的稳定需求，再考虑把 `extra` 升级为配置项（而非环境变量）。
