# AGENTS.md — mod-agent

本文件列出在 mod-agent 仓库中执行开发任务时需要遵守的约定。README.md 介绍项目；本文件说明如何定位代码、控制改动范围和验证结果。支持 AGENTS.md 的编码工具可读取本文件；工具专属配置放在对应的原生配置文件中。

## 工作流程

1. **确认状态**：检查当前分支、提交和 git status；保留已有改动，不覆盖无关文件。
2. **分析任务**：阅读相关文档、源码、调用方和测试，明确实现范围、依赖和风险。
3. **实施修改**：优先复用现有模块，只修改完成任务所需的文件。涉及不可逆操作或权限边界变化时，先取得用户确认。
4. **验证结果**：根据改动运行测试、类型检查、构建或文档检查。失败时定位原因，不要通过删除测试或跳过检查掩盖问题。
5. **交付说明**：检查 git diff，汇报变更范围、实际运行的检查、结果和未验证事项。

## 1. 项目当前阶段

TypeScript + Node.js 实现的 AI Coding Agent CLI，形态对标 Claude Code。**当前处于代码阶段**：`src/` 下已有可运行的 Agent Runtime（`runtime/loop/index.ts` 唯一主循环 → `tools/executor.ts` → `policy/` → `sandbox/` → `store/`），`tests/` 包含离线单元测试和集成测试（`pnpm test` 默认不调用真实模型 API）；`docs/` 中的文档与实现并行维护，部分页面描述当前实现，部分记录设计方案和待办事项。判断"某能力是否存在"一律以 `src/` 为准，不要只读文档下结论。

## 2. 开始任何任务前

- 先读 `README.md`；涉及架构决策时先读 `docs/development/architecture.md`；需要知道"根配置 / 脚本 / workflow 各自是什么、改它要跑什么"时读 `docs/development/repo-map.md`。
- 先跑 `git status` 与 `git rev-parse HEAD` 建立基线，保留用户已有的未提交改动，不覆盖无关文件。
- 修改文档标题前，先检查站内锚点和反向链接；调整标题后同步更新引用位置。不要为了文风优化随意改标题。
- 技术并列或择一中的斜杠 `/` 按原意保留；不要把技术选项改成含义不同的并列项。
- 编辑表格、Mermaid 图、代码块、交叉链接、数字和引用来源时，先核对技术含义与反向引用。

## 3. 常用命令（真实存在于 package.json scripts，可照抄运行）

- `pnpm run docs` — 本地预览文档站（默认 `http://localhost:5173`）。
- `pnpm run docs:build` — 构建静态产物到 `docs/.vitepress/dist`。
- `pnpm run lint` — 本地全量校验：ESLint + markdownlint + 文档链接 + AI 入口 + tsconfig/类型逃逸/package 契约 + Prettier。**不包含** `lint:repo`，不会因为生成统计块变化而失败。
- `pnpm run lint:eslint` — 仅检查 JS/TS（含**类型感知**规则：`no-floating-promises`、`no-misused-promises`、`switch-exhaustiveness-check` 等）。
- `pnpm run lint:md` — 仅检查 Markdown。
- `pnpm run lint:links` — 按 VitePress 锚点规则校验 `docs/` 内文档的页内 / 跨页链接。
- `pnpm run lint:ai` — 校验 AI 入口没有漂移：`CLAUDE.md` 只是指针、`.claude/skills` 与 `.agents/skills` 一一对应、入口文件里的命令真实存在（`scripts/verify/verify-ai-config.ts`）。
- `pnpm run lint:tsconfig` — 守卫 `tsconfig.json` 的严格档位与 include 覆盖面（`scripts/verify/verify-tsconfig-guard.ts`）。
- `pnpm run lint:types` — 扫描 `@ts-ignore` / `@ts-nocheck` / 裸 `@ts-expect-error` / `any` 逃逸（`scripts/verify/verify-type-escapes.ts`）。
- `pnpm run lint:package` — 校验 `package.json` 入口字段、`engines` 与 `lint` 汇总（`scripts/verify/verify-package-contract.ts`）。
- `pnpm run lint:repo` — 仅校验 `docs/development/repo-map.md`、`docs/development/codebase-map.md` 的 `repo-stats` 生成块与仓库实际一致，且当前态段落里的仓库路径都存在（`scripts/repo/verify-repo-docs.ts`）。该命令留给 CI / 维护者在需要检查生成统计时运行，**AI 编码流程不要主动运行**。
- `pnpm run repo:sync` — 重新扫描仓库并更新两份仓库地图里的统计块（文件数、行数、依赖边、清单）；需要时手动运行（Git 钩子不会自动同步，CI 的 `pnpm run lint:repo` 校验漂移）。**AI 编码流程不要主动运行，也不要手改 `repo-stats` 生成块**；块外的人工说明仍需随改动维护。
- `pnpm run lint:fix` — 自动修复 ESLint / markdownlint / Prettier 问题。
- `pnpm run format:check` — 仅检查格式，不写文件。
- `pnpm run typecheck` — TypeScript strict 类型检查（`tsc --noEmit`）。
- `pnpm run build` — 只打 JS：三个自包含单文件 + sourcemap 到 `dist/`（`scripts/build.ts`，约 15s）。
- `pnpm run build:watch` — 监听 JS 源码并自动重打三个入口、重跑 JS 自检（不监听类型声明；Ctrl+C 退出）。
- `pnpm run build:types` — 只生成 `dist/index.d.ts`（api-extractor 展平，约 15s）；改过对外 API 后跑。
- `pnpm run build:all` — JS + 类型全量；CI 与 `prepack` 用这条。
- `pnpm test` — 运行 Vitest 全量测试；默认不调用真实模型 API。
- `pnpm run test:coverage` — 全量测试 + v8 覆盖率（阈值写在 `vitest.config.ts` 的 `coverage.thresholds`；基线来源见 `docs/audit/REVIEW_2026-12-18_STRUCTURE_DEBT.md`（已移出 master，历史版本见 https://github.com/OPQ741/mod-agent/blob/7f10608/docs/audit/REVIEW_2026-12-18_STRUCTURE_DEBT.md ；原 `docs/development/codebase-map.md` §6.5 已归档）；报告落在 `artifacts/coverage/`，整个 `artifacts/` 被 gitignore）。
- `pnpm run test:coverage:log` — 同 `test:coverage`，并把终端输出写入 `artifacts/coverage-run.log`。
- `pnpm run test:watch` — 监听模式，改一处跑相关用例时用。
- `pnpm run eval` — 构建后跑 `evals/` 端到端评测（39 个确定性场景，离线；JSON 摘要进 stdout，失败退出码 1）。
- `pnpm run eval:mock` — 构建后跑 Mock LLM 端到端场景（本地 HTTP 服务模拟 OpenAI 兼容 / Anthropic 协议，虚拟 Key 只走环境变量；离线，失败退出码 1）。
- `pnpm run cli` — 跑构建产物 `node --enable-source-maps dist/cli/main.js`（需先 `pnpm run build`）。
- `pnpm run verify` — `typecheck` + `test`；迭代期间不要用这条替代定向检查，任务收尾验证时再用。

跨语言协作者或脚本可以用根目录 `Makefile` 的统一目标：`make install` / `make docs` / `make lint` / `make typecheck` / `make check`（= lint + typecheck，CI 的最小子集）。

## 4. 任务→入口对照

拿到一条明确的修改请求时，先看这张表定位入口，再决定改动范围与必跑校验。表里没有的场景，回到 §2 与 §5 兜底。

| 任务                                                                       | 入口                                                                                                                                                                                                                                                                                                                                                            | 完成后必跑                                                                                                   |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 改某篇文档正文                                                             | `docs/` 下的 `guide/`（使用）、`concepts/`（原理与设计）、`development/`（开发者指南）、`reference/`（技术参考）或根下 `research.md` / `security.md` / `roadmap.md`；`docs/index.md` 是导航表                                                                                                                                                                   | `pnpm run lint:links` → `pnpm run lint`                                                                      |
| 改代码 / 脚本 / 文档导致仓库统计变化（增删文件、改行数、增删 workflow 等） | **AI 编码流程不要运行 `pnpm run repo:sync`，也不要改 `docs/development/repo-map.md`、`docs/development/codebase-map.md` 里的 `repo-stats` 生成块**；生成块由维护者在需要时手动运行 `pnpm run repo:sync` 同步（CI `lint:repo` 校验漂移），块外的人工说明（模块依赖 / 目录职责变化）仍需自己改                                                                    | 本地迭代不跑 `pnpm run lint:repo`；正常跑 `pnpm run lint`                                                    |
| 加 / 删 / 重命名一篇文档                                                   | 按职责放进 `docs/guide/`、`docs/concepts/`、`docs/development/`、`docs/reference/`（跨类才放 `docs/` 根下）；同步 `docs/.vitepress/config.ts` sidebar + `docs/index.md` 导航表 + `docs/public/llms.txt` 页面清单                                                                                                                                                | `pnpm run lint:links` → `pnpm run lint`                                                                      |
| 正文要引用 `docs/audit/` 里的档案                                          | 用 GitHub 绝对链接 `https://github.com/OPQ741/mod-agent/blob/master/docs/audit/<file>.md`；`audit/` 已在 `config.ts` 的 `srcExclude` 里，不参与站点构建，写相对链接会让 `docs:build` 报 dead link 或产出 404                                                                                                                                                    | `pnpm run lint:links` → `pnpm run docs:build`                                                                |
| 新增一份评审 / ADR（`docs/audit/`）                                        | 直接放进 `docs/audit/`，文件名带日期；**不进** sidebar / `index.md` 导航表 / `llms.txt`（它是档案，不是正文）                                                                                                                                                                                                                                                   | `pnpm run docs:build`（确认没被构建）、`pnpm run lint`                                                       |
| 改侧栏编号 / 顺序                                                          | `docs/.vitepress/config.ts`；侧栏按四目录分组，`text` 前缀使用全站连续两位数 `01`–`31`，不用 `03-1` 之类的连字符子编号                                                                                                                                                                                                                                          | `pnpm run lint:links` → `pnpm run lint`                                                                      |
| 改 VitePress 站点配置（主题、导航、构建）                                  | `docs/.vitepress/config.ts`；主题/静态资源在 `docs/public/`                                                                                                                                                                                                                                                                                                     | `pnpm run docs:build`                                                                                        |
| 改 AI 入口 / 技能（CLAUDE.md、`.agents/skills`、Copilot 指令）             | `AGENTS.md`（唯一手册）、`CLAUDE.md`（只放 `@AGENTS.md` 指针）、`.agents/skills/<name>/SKILL.md`（技能正文）                                                                                                                                                                                                                                                    | `pnpm run lint:ai`                                                                                           |
| 修 ESLint / Prettier / commitlint / markdownlint 规则                      | 分别对应 `eslint.config.ts`、`.prettierrc.json`、`commitlint.config.ts`、`.markdownlint-cli2.mjs`                                                                                                                                                                                                                                                               | `pnpm run lint`                                                                                              |
| 改 tsconfig 严格档位 / include                                             | `tsconfig.json`；档位是契约，必须同步 `scripts/verify/verify-tsconfig-guard.ts` 的期望值                                                                                                                                                                                                                                                                        | `pnpm run lint:tsconfig` → `pnpm run typecheck`                                                              |
| 改 package.json 入口 / scripts / engines                                   | `package.json`；新增本地子校验必须同时挂进 `lint` 汇总，`scripts/verify/verify-package-contract.ts` 会拦；`lint:repo` 例外，只留 CI / 手动校验                                                                                                                                                                                                                  | `pnpm run lint:package`                                                                                      |
| 改跨层依赖 / 新增跨目录 import                                             | `scripts/eslint/boundaries.ts` 里的分层规则表；方向依据见 `docs/development/codebase-map.md` §5                                                                                                                                                                                                                                                                 | `pnpm run lint:eslint`（探针文件验证规则确实会拦）                                                           |
| 改 Git 钩子                                                                | `.husky/pre-commit`、`.husky/commit-msg`；`lint-staged.config.ts` 决定哪些文件跑哪些命令                                                                                                                                                                                                                                                                        | 本地 `git commit` 空提交一次自测                                                                             |
| 改 CI / GitHub Actions                                                     | `.github/workflows/*.yml`；`.nvmrc` 决定 Node 版本；需要依赖的 job 一律调 `.github/actions/setup`（复合 action），不要把安装步骤再抄一遍；每个 workflow 声明最小 `permissions` 与 `timeout-minutes`；`dependabot.yml` 决定依赖更新节奏                                                                                                                          | `actionlint`（可选），推送后看 Actions                                                                       |
| 改包管理器 / 锁文件                                                        | `package.json` 的 `packageManager` / `engines.pnpm`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`（overrides）、`scripts/verify/verify-package-manager.ts`（`preinstall` 守卫）；npm / yarn 会在 preinstall 直接失败                                                                                                                                                 | `pnpm run lint:package` → `pnpm install` 更新锁文件                                                          |
| 改文档站的对外发布                                                         | `.github/workflows/deploy-docs.yml`（GitHub Pages），站点根 `https://opq741.github.io/mod-agent/`                                                                                                                                                                                                                                                               | 推送 `master` 后看 Pages 部署日志                                                                            |
| 改 Issue / PR 模板                                                         | `.github/ISSUE_TEMPLATE/*.yml`、`.github/pull_request_template.md`；表单字段变更影响 AI 生成信号采集                                                                                                                                                                                                                                                            | GitHub Settings → Issues 预览                                                                                |
| 改贡献者指引 / 治理文件                                                    | `README.md`、`CONTRIBUTING.md`、`SECURITY.md`、`CODE_OF_CONDUCT.md`、`AGENTS.md`、`CHANGELOG.md`                                                                                                                                                                                                                                                                | `pnpm run lint:md`                                                                                           |
| 改主循环 / 循环边界行为（截断、取消、预算、审批）                          | `src/runtime/loop/index.ts`（编排）+ 同目录 `state/context/model-call/tools/verify`（阶段）+ `events/stream/messages/delivery/plumbing/artifacts`（辅助）；状态迁移在 `src/runtime/state-machine.ts`，驱动在 `driver.ts`                                                                                                                                        | `pnpm run typecheck` → `pnpm run test`                                                                       |
| 新增 / 修改内置工具                                                        | `src/tools/builtin/*`；工具契约（`AgentTool` / `ToolExecutionContext`）在 `src/shared/contracts.ts`                                                                                                                                                                                                                                                             | `pnpm run test`（`tests/tools/tools.test.ts`）                                                               |
| 修改只读子 Agent                                                           | `src/tools/builtin/subagent.ts`；注册在 `src/runtime/capabilities.ts`                                                                                                                                                                                                                                                                                           | `pnpm run test`（`tests/tools/subagent.test.ts`）                                                            |
| 修改 AST 符号索引                                                          | `src/tools/builtin/symbols.ts`；注册在 `src/runtime/capabilities.ts`                                                                                                                                                                                                                                                                                            | `pnpm run test`（`tests/tools/symbols.test.ts`）                                                             |
| 改权限、路径守卫、命令判定                                                 | `src/policy/engine.ts`、`pathguard.ts`、`command.ts`、`rules.ts`；含符号链接与穿越用例                                                                                                                                                                                                                                                                          | `pnpm run test`（`tests/policy/policy.test.ts`）                                                             |
| 改编辑引擎 / read-before-edit                                              | `src/patch/edit.ts`（`EditEngine`）；已读表**按任务**装配，见 `src/runtime/turn.ts` 的 `run()`                                                                                                                                                                                                                                                                  | `pnpm run test`（`tests/patch/patch.test.ts`）                                                               |
| 改词法检索 / 搜索预算                                                      | `src/tools/builtin/repo.ts`（`repo.search_text`，含内置 walk 回退）+ `src/tools/builtin/ripgrep.ts`（rg 探测路径）；两条路的 `hits` / `capped` 语义必须一致                                                                                                                                                                                                     | `pnpm run test`（`tests/tools/repo-search-ripgrep.test.ts`）                                                 |
| 改模型适配 / 网关重试与记账                                                | `src/model/*`；统一契约在 `types.ts`，重试退避在 `gateway.ts`                                                                                                                                                                                                                                                                                                   | `pnpm run test`（`tests/model/model.test.ts`）、`pnpm run eval:mock`                                         |
| 改持久化 / 检查点 / 恢复                                                   | `src/store/sqlite.ts`、`memory.ts`、`types.ts`、`driver.ts`（唯一 `import("node:sqlite")` 的地方，换驱动只改它）                                                                                                                                                                                                                                                | `pnpm run test`（`tests/sandbox/sandbox-store.test.ts`、`tests/store/store-driver.test.ts`）                 |
| 改 MCP 协议 / 线格式                                                       | `src/mcp/client.ts`（握手与 `tools/*`）、`http-security.ts`；对端 fixture 在 `tests/fixtures/mcp-sdk-*.ts`，用的是官方 SDK，改协议先看契约测试是否变红                                                                                                                                                                                                          | `pnpm run test`（`tests/mcp/mcp-conformance.test.ts`、`tests/mcp/mcp.test.ts`）                              |
| 改计划工具 / 计划状态                                                      | `src/tools/builtin/plan.ts`（`PlanController`）、`src/shared/contracts.ts`（`ExecutionPlanSchema`、事件白名单）、`src/runtime/capabilities.ts` 的 `planController()`；步骤 `status` 由模型显式维护，不要按改动文件猜完成度                                                                                                                                      | `pnpm run test`（`tests/tools/tools.test.ts`、`tests/runtime/loop.test.ts`）                                 |
| 改技能加载 / 技能根                                                        | `src/skills/loader.ts`（project > user > `MOD_AGENT_SKILLS_DIR` > plugin，sha256 指纹去重）；`.mod/` 保持 gitignore，不要加 `!.mod/skills`                                                                                                                                                                                                                      | `pnpm run test`（`tests/skills/skills.test.ts`）                                                             |
| 改插件 bundle                                                              | `src/plugins/manifest.ts`（schema，`.strict()`）、`discovery.ts`（发现 / 合并）；只允许 `skills` + `mcpServers`，不要加 hook 或进程内代码执行                                                                                                                                                                                                                   | `pnpm run test`（`tests/plugins/plugins.test.ts`）                                                           |
| 改沙箱镜像                                                                 | `infra/docker/Dockerfile`、`.github/workflows/docker-image.yml`；镜像只服务 `sandbox.backend: docker`，不是 CLI 的发布物                                                                                                                                                                                                                                        | 本地 `docker build`（无 Docker 时以 Actions 的 smoke test 为准）                                             |
| 改沙箱加固 / 资源上限                                                      | `src/sandbox/docker.ts`（`buildDockerRunArgs`、env 转发、容器清理）、`src/sandbox/restricted.ts`、`src/sandbox/select.ts`、`src/config/settings.ts` 的 `sandbox.*`；改生命周期前先看 https://github.com/OPQ741/mod-agent/blob/51071b0/docs/audit/ADR_2026-12-12_SANDBOX_CONTAINER_REUSE.md （结论：不做长驻容器复用；该 ADR 已不在 master，链接指向删除前提交） | `pnpm run test`（`tests/sandbox/sandbox-store.test.ts`；Docker 真机用例需 `MOD_AGENT_DOCKER_INTEGRATION=1`） |
| 改离线评测集                                                               | `evals/cases/<name>.json`（用例注册表，一条一个文件，带 `category` / `tags`）、`evals/run.ts`（断言、筛选与报告）、`evals/lib/`（加载 / 筛选 / 基线对比）、`evals/baselines/`；每条用例独立临时工作区；`evals/mock-llm/` 是 Mock 模型端到端（`server.ts` + `run.ts`，覆盖真实 HTTP/SSE 的 Provider 协议链路）；行为有意变化后用 `--update-baseline` 更新基线    | `pnpm run eval`、`pnpm run eval:mock`                                                                        |
| 改构建 / 打包（入口、external、压缩、sourcemap、d.ts）                     | `scripts/build.ts`（四种模式 `build` / `build:watch` / `build:types` / `build:all`，三条 JS 自检 + 两条类型自检）；`vitest.config.ts` 的 `define` 必须与构建期注入的版本号保持一致；产物路径被 `package.json` 的 `bin`/`main`/`types`、`evals/run.ts`、`scripts/bench/bench-*.ts`、CI 冒烟命令同时消费                                                          | `pnpm run build:all` 后跑 `node dist/cli/main.js --version`、`pnpm run eval`、`pnpm run bench:agent`         |

原则：能一次改一处就一次改一处，不掺入与任务无关的重构或格式化。真要跨多文件才能改对，走 PR 模板，把改动动机与影响面写清楚。

## 5. 硬性边界

以下约定适用于所有改动。能由脚本检查的项目会由 CI 或 Git 钩子验证；其余项目由代码审查确认。

- `docs/.vitepress/dist` 与 `docs/.vitepress/cache` 是构建产物，禁止手改。
- 文档分两层，不要混：`docs/` 下 `guide/`、`concepts/`、`development/`、`reference/` 四个目录与根下 `research.md` / `security.md` / `roadmap.md` 是随代码维护的站点正文（每篇进 sidebar / `index.md` 导航表 / `llms.txt` 三处同步）；`docs/audit/` 是带日期的档案（ADR、评审、审计），记录当时结论、不回改，由 `config.ts` 的 `srcExclude: ['audit/**']` 排除出构建。正文引用档案一律用 GitHub 绝对链接，不给档案补 sidebar 条目。
- `dist/` 是 Vite 打包产物，禁止手改；`src/` 内相对导入**不写文件扩展名**（`moduleResolution: bundler`），打包器负责解析与打平。
- 工具模块里 zod schema 常量与导出的输入类型不要同名（写 `const XxxSchema` + `export type Xxx`）：同名会被 api-extractor 展平成两条 `declare`，下游开 `skipLibCheck: false` 时报 TS2300。`pnpm run build` 的自检会拦这一条。
- 源码里不要再按 `import.meta.url` 找 `package.json`：打包后入口层级会变，这类写法会静默降级。需要版本号等构建期信息，走 `scripts/build.ts` 的 `define` 注入（`__MOD_AGENT_VERSION__`），并同步 `vitest.config.ts` 的 `define`。
- source map 的开关写在 `src/cli/main.ts`（`process.setSourceMapsEnabled(true)`），不要改成 `NODE_OPTIONS=--enable-source-maps`：那个环境变量会传给本 CLI 派生的每个子进程（命令执行、沙箱、测试），连别人的运行时行为一起改。
- 禁止用 `--no-verify` 跳过 Git 钩子、或注释掉失败的检查来「让 CI 变绿」。
- 禁止为了让类型检查通过而改小 `tsconfig.json` 的严格档位，或新增 `as any` / `@ts-ignore` / 裸 `@ts-expect-error`：前两者由 `scripts/verify/verify-tsconfig-guard.ts`、`scripts/verify/verify-type-escapes.ts` 拦截，确需放开时先改脚本并写明理由。
- 数组类型统一写简写 `T[]` / `readonly T[]`，不写 `Array<T>` / `ReadonlyArray<T>`；`@typescript-eslint/array-type` 会拦截并自动修复。`new Array<T>(n)` 是构造调用（需要预分配长度），不受此限。
- 事件类型与载荷以 `src/shared/contracts.ts` 的 `TASK_EVENT_TYPES` / `TaskEventPayloads` 为唯一来源：新增事件要同时登记类型、载荷与至少一个发送点，`tests/shared/event-contract.test.ts` 双向校验。
- 文本文件统一 LF（见 `.gitattributes`），不要修改 git 的 `core.autocrlf` 设置。
- 提交信息必须符合 Conventional Commits（`commit-msg` 钩子会拦，`release-please` 也依赖它）。
- 不要在生成的源码、提交信息、日志或测试报告中输出密钥、Token、密码等敏感数据（`secret-scan.yml` 会跑 gitleaks）。
- 不擅自升级依赖、不删除看似无用但未确认的代码、不直接向主分支推送。
- 文档里的 `repo-stats` 生成块（`docs/development/repo-map.md`、`docs/development/codebase-map.md` 中的文件数、行数、依赖边、清单）由 `pnpm run repo:sync` 手动维护，禁止手改统计数字；**AI 编码流程不要主动运行 `pnpm run repo:sync`，也不要修改任何 `repo-stats` 生成块**（包括 `docs/development/codebase-map.md` 的 `name="counts"` 块）。本地 `pnpm run lint` 已不包含 `lint:repo`，不要再为了让它变绿去同步统计。带基线日期的历史快照段落（`docs/development/codebase-map.md` 的 `historical-start` 之后、`docs/audit/`）不在校验范围。块外的人工说明（职责、结论、维护约定）仍需随改动维护。
- 修改范围应尽可能小，不做与任务无关的重构。
- 默认分支是 `master`（不是 `main`），PR 目标始终为 `master`，只允许 squash merge。

## 6. 完成任何改动前

**验证节奏（保底）**：

- **迭代期间只跑定向检查**：改哪个文件就检查哪个文件——`pnpm exec vitest run tests/<对应测试>.test.ts`、`pnpm exec eslint src/<文件>.ts`、`pnpm exec prettier src/<文件>.ts --write`；需要类型反馈时在改完一批相关文件后跑一次 `pnpm run typecheck`。不要每改一个小点就重跑 `pnpm run lint`、`pnpm test`、`pnpm run format`、`pnpm run lint:fix` 或 `pnpm run verify`。
- **全部改完后再跑一次全量**：按改动类型收尾跑 `pnpm run lint`、`pnpm test`；动到 `src/runtime/`、`src/policy/`、`src/sandbox/`、`src/tools/` 等核心模块再补 `pnpm run eval`；需要构建产物时补 `pnpm run build` / `pnpm run build:all`。
- **不要自动维护生成文档**：不要运行 `pnpm run repo:sync`、`pnpm run lint:repo`，不要编辑 `docs/development/codebase-map.md` / `docs/development/repo-map.md` 的 `repo-stats` 生成块；需要更新统计时由维护者手动运行 `pnpm run repo:sync`。

- 文档改动：先跑 `pnpm run lint:links` 确认没断链，收尾跑一次 `pnpm run lint`。
- 代码改动：收尾跑 `pnpm run typecheck`、`pnpm test`、`pnpm run lint`；新增行为应有对应测试。
- 修缺陷时优先补一条**断言用户可观察结果**的回归用例（存库状态、磁盘内容、事件流、模型收到什么），而不是断言内部实现 —— `tests/runtime/regression.test.ts` 就是按这个规矩积累起来的。
- 检查 `git diff`，确认没有与任务无关的改动、没有覆盖用户已有修改。
- 汇报实际跑了哪些校验、结果如何；没跑的不要声称跑过。
- 无法验证的项，明确说明原因与剩余风险，不要留白。

## 7. AI 改动的验收标准

AI 编码代理（Claude Code、Codex、Copilot、Cursor、Windsurf）产出的改动，验收口径与人类贡献者一致，另外多三条：

- **事实源唯一**：手册只写在 `AGENTS.md`。`CLAUDE.md`、`.github/copilot-instructions.md`、`.cursor/rules/*` 只能是指针（`CLAUDE.md` 用 `@AGENTS.md` 引入），不允许复制正文。`pnpm run lint:ai` 会拦截数超限、正文标题混入、命令失效。
- **技能只放 `.agents/skills/`**：团队技能正文在 `.agents/skills/<name>/SKILL.md`，`.claude/skills/` 下只允许指向它的短指针（真软链也算，脚本两种形态都认）。不要用 `.mod/skills` 分发团队技能 —— 那是 gitignore 的本地目录。要让 mod-agent 自己加载这些技能，用 `MOD_AGENT_SKILLS_DIR=.agents/skills`。
- **核心模块改动必须附评测证据**：动 `src/runtime/`、`src/policy/`、`src/sandbox/`、`src/tools/` 时，除了 `pnpm run typecheck` 与 `pnpm run test`，还要跑 `pnpm run eval` 并在交付说明里贴出摘要（通过数 / 失败数）。这是唯一覆盖「整条循环 + 审批 + 工作区产物」的回归网，缺它不算验证过。
- **跨层改动先查契约表**：改动会碰到两层以上（给工具加风险标签、给事件加载荷、给某层加新依赖）时，先读 `docs/development/architecture-layers.md` 确认落点、失败语义与事件归属。边界结论以该文与 `scripts/eslint/boundaries.ts` 为准；两者不一致时改文档并同步规则表，不要反过来迁就 lint。

改完 AI 入口、技能或 Copilot 指令后跑 `pnpm run lint:ai`；新增/改名任何 `pnpm run` 脚本时，所有入口文件（本文件、`CLAUDE.md`、技能正文、PR 模板）一起同步，入口里的命令引用是否失效由 `lint:ai` 统一校验。

## 8. 代码阶段的硬约束

这些约束已经生效（不是"将来启用"）：

- 核心模块不得直接 import 具体模型 SDK，只能经统一的模型适配接口调用。
- 所有外部工具入参必须校验、返回必须处理错误与超时；有副作用的操作走权限分级。
- 高风险操作（写文件、执行 Shell、Git 推送）需要显式审批，不允许只靠 Prompt 约束模型。
- Git 写能力只开 `repo.git_stage` / `repo.git_commit` 两个口子：stage 只接受显式文件列表（拒绝整仓与通配），commit 只提交暂存区；不 push、不 amend；扩展它们必须先补审批绑定与回归测试。
- 策略判定必须发生在 PreToolUse 钩子**之后**：钩子能改写入参，先判定后执行会让"批准 A、执行 B"。
- 路径判定用 realpath，且目标不存在时也要解析最近存在的祖先 —— 否则符号链接父目录会变成写路径逃逸。
- 能力声明必须与实现一致：声明 `streaming: true` 就必须真的提供 `generateStream()`，且流式与非流式的最终 `ModelResponse` 逐字段一致（流式只负责拼回同形状的原始响应，复用同一段解析）。
- 流式的重试语义与其他请求不同且不可改回去：**一个增量都还没吐出来才允许重试**，吐过之后断流只能失败 —— 重放会让用户看到重复的半段文本。断流的补救只有一条：抛 `MODEL_STREAM_INTERRUPTED` 并把**参数已完整**的工具调用挂到 `details.toolCalls`，由主循环补配对后继续，且每任务最多恢复一次。
- 增量输出（`tool.progress`）必须**节流后落库**，且只对声明 `streamsOutput` 的工具开：逐块 emit 会把事件表写成日志流水，给只读调用挂定时器只是浪费调度。增量在离开内核前就脱敏（`redactSecrets`），因为这条路径直接通向终端与事件表。
- 沙箱后端必须声明 `capabilities`，命令的默认网络档位由能力位决定（默认写在 `defaultNetworkProfile`，不要在各处写死）：做不到真断网的后端默认 `inherit`，不要用「阻断」类错误码假装有隔离。
- 类型层面有三条硬约定：`exactOptionalPropertyTypes` 开着，接口写 `?: T`（不要写 `?: T | undefined`），"没有值"在赋值处用条件展开折叠；外部数据（DB 读回、MCP/SSE wire、JSON 列、`package.json`）先过 `src/shared/guards.ts` 或 Zod schema，不要用 `as` 把 `unknown` 直接说成某个接口；`is` 谓词只留在真做了运行时检查的地方，凭一个 `type` 字段就断言整个结构的写法要换成 `isRecord` + 逐字段取值。
- 任务状态持久化、错误重试上限、变更范围与验收证据链，见 `docs/development/architecture.md` 与 `docs/security.md`。

## 9. 参考

- AGENTS.md 开放规范由 Agentic AI Foundation（Linux 基金会）维护，官方站点 `agents.md`，源码仓库现为 `agentsmd/agents.md`（原 `openai/agents.md` 已迁移）。注意加载顺序与就近覆盖的条款只在站点正文里，仓库 README 只有最小示例。
- 详细文档索引见 `docs/index.md`；架构见 `docs/development/architecture.md`；分层契约（每层能依赖谁、失败语义、已知借道）见 `docs/development/architecture-layers.md`；仓库级资产（根配置、脚本、workflow）见 `docs/development/repo-map.md`；`src/` 内部结构与结构债见 `docs/development/codebase-map.md`；编码规范见 `CONTRIBUTING.md`（如存在）。
- 面向 GitHub Copilot 的项目入口在 `.github/copilot-instructions.md`，只指向本文件，不重复内容。
- 面向 Claude Code 的项目入口是根目录 `CLAUDE.md`，只有一行 `@AGENTS.md` 引用加几条工具专属提示；路径级指令放 `.github/instructions/*.md`（用 `applyTo` 限定目录）。
- 团队技能（Claude Code / Codex / mod-agent 共用）正文在 `.agents/skills/<name>/SKILL.md`；`.claude/skills/<name>/SKILL.md` 只是指向它的短指针。自托管加载用 `MOD_AGENT_SKILLS_DIR=.agents/skills`。以上四条入口的一致性由 `pnpm run lint:ai` 守护。
- 面向外部 AI 检索的项目自述在 `docs/public/llms.txt`，站点上线后可通过 `https://opq741.github.io/mod-agent/llms.txt` 访问。
