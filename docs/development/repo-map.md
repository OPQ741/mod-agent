# Repo Map · 仓库地图

> 基线口径：包管理器 pnpm（唯一），Node 22。下面的计数与清单由 `pnpm run repo:sync` 在推送前扫描生成，正文不写死提交号与扫描日期，生成块请勿手改；架构说明为人工维护。
>
> <!-- repo-stats:begin name="counts" -->
>
> 仓库 464 个受版本控制的文件，`src/` 179 个 TS 文件。
> <!-- repo-stats:end -->

这份文档回答三个问题：仓库里每个位置是什么、谁在消费它、改它要跑什么校验。

它和 [codebase-map.md](./codebase-map.md) 分工不同：codebase-map 深入 `src/` 内部（目录职责、真实依赖边、结构债与覆盖率），这里只管仓库这一层——根配置文件、脚本、工作流、文档集、生成物，以及它们之间的门禁关系。想知道"主循环怎么跑"看 codebase-map；想知道"改 `.github/` 要同步什么"看这里。

## 0. 仓库结构

```tree
mod-agent/
│
├── src/                         # 核心源代码
│   │
│   ├── cli/                     # CLI 命令行入口与交互
│   ├── runtime/                 # Agent Runtime 核心
│   │   └── loop/                # 唯一的 Agent 主循环
│   │
│   ├── model/                   # 模型抽象、适配与网关
│   ├── tools/                   # 工具注册与执行
│   ├── policy/                  # 权限策略
│   ├── sandbox/                 # 命令执行隔离
│   ├── patch/                   # 文件编辑与 Diff
│   ├── validation/              # 代码验证
│
│   ├── context/                  # 上下文、规则与压缩
│   ├── planner/                  # 任务规划
│   ├── store/                    # SQLite / 内存存储
│   ├── mcp/                      # MCP 接入
│   ├── skills/                   # Skills
│   ├── plugins/                  # 插件
│   ├── worktree/                 # Git Worktree
│   ├── observability/            # 日志与指标
│   ├── shared/                   # 公共契约、类型、Schema
│   ├── sdk/                      # SDK
│   └── index.ts                  # SDK / 包导出
│
├── tests/                        # 单元测试、集成测试
├── evals/                        # 端到端评测
├── docs/                         # 文档站：guide/ concepts/ development/ reference/ + audit/
├── scripts/                      # 构建、检查（verify/）、Benchmark（bench/）、ESLint 边界规则（eslint/）
├── .github/                      # CI/CD
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── AGENTS.md
└── README.md
```

## 1. 一张图看懂流动方向

```mermaid
flowchart LR
    A["src/ · tests/ · evals/"] --> B["scripts/build.mjs"]
    B --> C["dist/（三个单文件 + d.ts）"]
    A --> D["scripts/verify/verify-*.mjs<br/>门禁脚本"]
    D --> E["pnpm run lint"]
    A --> F["pnpm run verify<br/>typecheck + test"]
    C --> G["CI build job<br/>冒烟 + 体积预算"]
    E --> H["CI lint job"]
    F --> I["CI test job（Linux + Windows）"]
    C --> J["evals/run.mjs → CI eval job"]
    K["docs/"] --> L["VitePress → CI docs build<br/>→ deploy-docs → Pages"]
    M[".github/workflows"] --> H
    M --> I
    M --> G
    M --> J
    M --> L
```

一句话：源码经 `scripts/` 变成产物，产物和校验经 `.github/workflows/` 变成门禁，`docs/` 经 VitePress 变成站点。所有入口都用 pnpm，没有第二条命令面。

## 2. 根目录速查

各路径的实际数量由脚本生成（请勿手改），下表只写角色与消费方。

<!-- repo-stats:begin name="root-sizes" -->

| 路径                 | 实际数量                                   |
| -------------------- | ------------------------------------------ |
| `src/`               | 179 个 TS 文件                             |
| `tests/`             | 99 个测试文件（另有 2 个 fixture）         |
| `evals/cases/`       | 39 个端到端场景                            |
| `docs/`              | 31 篇正文 · 2 份档案 · 5 个 `public/` 文件 |
| `scripts/`           | 21 个 `.mjs` 脚本                          |
| `.github/workflows/` | 12 个 workflow                             |

<!-- repo-stats:end -->

| 路径              | 角色                                                                                                                                                                                                              | 谁消费                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `src/`            | 运行时实现（数量见上方生成块，结构见 [codebase-map](./codebase-map.md)）                                                                                                                                          | `scripts/build.mjs`、`tests/`、`evals/`             |
| `tests/`          | 测试文件（按模块分包，Vitest，离线）                                                                                                                                                                              | `pnpm test`、`pnpm run test:coverage`               |
| `evals/`          | `cases/`（端到端场景注册表，一条一个 JSON）、`run.mjs`、`lib/`（加载 / 筛选 / 基线对比）、`baselines/`、`mock-llm/`（Mock 模型 E2E）、检索基线数据集                                                              | `pnpm run eval`、`pnpm run eval:mock`、CI eval job  |
| `docs/`           | VitePress 文档站：正文分 `guide/`（使用）、`concepts/`（原理与设计）、`development/`（开发者指南）、`reference/`（技术参考）四目录，根下留 index / research / security / roadmap；`audit/`（不进构建）+ `public/` | `pnpm run docs`、`pnpm run docs:build`、deploy-docs |
| `scripts/`        | 构建 / 校验（`verify/`）/ 压测（`bench/`）/ ESLint 边界规则（`eslint/`）/ 仓库地图（`repo/`）脚本                                                                                                                 | `package.json` scripts、`.husky`、CI                |
| `infra/docker/`   | 沙箱镜像 `Dockerfile`（只服务 `sandbox.backend: docker`）                                                                                                                                                         | `docker-image.yml`、`pnpm run doctor` 提示          |
| `.github/`        | workflow + 复合 action + 模板 + release-please 配置 + CODEOWNERS（§5）                                                                                                                                            | GitHub Actions、issue / PR 表单                     |
| `.husky/`         | `pre-commit`（lint-staged）、`commit-msg`（commitlint）、`pre-push`（统计同步）                                                                                                                                   | 本地 `git commit` / `git push`                      |
| `.devcontainer/`  | Codespaces / 容器开发环境（Node 22 + pnpm 12）                                                                                                                                                                    | README 的 Codespaces 徽章                           |
| `.vscode/`        | 团队共享的 `settings.json` / `extensions.json`                                                                                                                                                                    | 编辑器                                              |
| `.mod/`           | 运行时产物（交付报告等）；只有 `.mod/settings.json` 入库                                                                                                                                                          | CLI 运行时                                          |
| `dist/`           | 构建产物（gitignore）                                                                                                                                                                                             | `bin` / `main` / `types`、evals、bench、CI 冒烟     |
| `artifacts/`      | 本地生成产物（覆盖率报告、运行日志等，gitignore）                                                                                                                                                                 | `pnpm run test:coverage`、CI 上传 `coverage-lcov`   |
| `node_modules/`   | pnpm 的虚拟存储与链接（gitignore）                                                                                                                                                                                | 所有工具链                                          |
| `docker-install/` | 本机装 Docker 时留下的日志（`*.log` 被忽略，未入库）                                                                                                                                                              | 无（可随时删除）                                    |

## 3. 根配置文件

改动这些文件等于改契约，每一行都有消费方。

| 文件                                   | 管什么                                                                                    | 谁校验                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `package.json`                         | 唯一脚本面、`packageManager`/`engines`、`bin`/`exports`/`files` 发布契约                  | `pnpm run lint:package`                             |
| `pnpm-lock.yaml`                       | **唯一**锁文件（npm / yarn 会被 `preinstall` 拦下）                                       | CI `--frozen-lockfile`                              |
| `pnpm-workspace.yaml`                  | pnpm 设置（`overrides`）；pnpm 11 起设置只从这里读                                        | `pnpm run lint:package`                             |
| `tsconfig.json`                        | 15 项严格档位 + include 覆盖面（档位是契约，只许收紧）                                    | `pnpm run lint:tsconfig`、`typecheck`               |
| `eslint.config.mjs`                    | flat config（类型感知规则 + 全局忽略）；分层规则经 `...boundaryConfigs()` 展开            | `pnpm run lint:eslint`                              |
| `.prettierrc.json` / `.prettierignore` | 格式口径（100 列、无分号、单引号、LF）                                                    | `pnpm run format:check`                             |
| `.markdownlint-cli2.jsonc`             | Markdown 规则（中文长行、HTML、锚点等按需放宽）                                           | `pnpm run lint:md`                                  |
| `commitlint.config.mjs`                | 提交信息规范（Conventional Commits，header 120）                                          | `commit-msg` 钩子、`.github/workflows/pr-title.yml` |
| `lint-staged.config.mjs`               | 暂存文件跑什么命令                                                                        | `.husky/pre-commit`                                 |
| `vitest.config.ts`                     | 测试范围、超时、覆盖率阈值（全局 + 按模块 / 安全关键文件，只升不降）                      | `pnpm run test:coverage`                            |
| `Makefile`                             | 跨语言统一入口（`make install/lint/check`），目标与 scripts 一一对应                      | 人工；改 scripts 时同步                             |
| `.nvmrc`                               | Node 22；CI 用它装 Node                                                                   | `verify-package-contract.mjs`、CI                   |
| `.gitattributes`                       | 文本统一 LF（Windows 脚本除外）                                                           | 人工                                                |
| `.editorconfig`                        | 编辑器缩进 / 换行基线                                                                     | 编辑器                                              |
| `AGENTS.md`                            | 给 AI 编码代理的操作手册（任务→入口对照、硬性边界）                                       | `pnpm run lint:ai`                                  |
| `.agents/`                             | 团队技能正文 `skills/<name>/SKILL.md`（Claude Code / Codex / mod-agent 共用，随仓库分发） | `pnpm run lint:ai`                                  |
| `.claude/`                             | Claude Code 入口：`skills/` 下只有指向 `.agents/skills` 的短指针                          | `pnpm run lint:ai`                                  |
| `CLAUDE.md`                            | Claude Code 入口，只放 `@AGENTS.md` 引用与工具专属提示                                    | `pnpm run lint:ai`                                  |
| `CONTRIBUTING.md` / `SECURITY.md`      | 贡献流程 / 漏洞报告                                                                       | 人工                                                |
| `README.md`                            | 对外门面：能力、命令、CI、治理                                                            | 人工                                                |

## 4. `scripts/` 清单

| 脚本                                                       | 入口                                                                                | 失败意味着                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `build.mjs`                                                | `pnpm run build` / `build:watch` / `build:types` / `build:all`                      | 打包或类型展平坏了；末尾另有 5 条自检                                                                |
| `check-bundle-size.mjs`                                    | CI `build` job                                                                      | 产物 gzip 体积超预算（先查 external 与新增依赖）                                                     |
| `verify/verify-doc-links.mjs`                              | `pnpm run lint:links`、pre-commit 的 `*.md`                                         | 文档页内 / 跨页锚点失效（按 VitePress slug 规则）                                                    |
| `verify/verify-ai-config.mjs`                              | `pnpm run lint:ai`                                                                  | AI 入口被复制正文、`.claude/skills` 与 `.agents/skills` 不一致、入口文件里的命令失效                 |
| `verify/verify-tsconfig-guard.mjs`                         | `pnpm run lint:tsconfig`                                                            | 严格档位被改小，或有源文件没进编译列表                                                               |
| `verify/verify-type-escapes.mjs`                           | `pnpm run lint:types`                                                               | 出现 `@ts-ignore` / `@ts-nocheck` / `src/` 里的 `any` 逃逸                                           |
| `verify/verify-package-contract.mjs`                       | `pnpm run lint:package`                                                             | 入口字段、engines、lint 汇总或 pnpm 契约不一致                                                       |
| `verify/verify-package-manager.mjs`                        | `preinstall`（任何包管理器装依赖时先跑）                                            | 不是 pnpm，或仓库里出现第二份锁文件                                                                  |
| `bench/bench-tui.mjs` / `bench-agent.mjs`                  | `pnpm run bench:tui` / `bench:agent`、tui-benchmark                                 | 事件分发或端到端链路性能回退                                                                         |
| `bench/bench-search.mjs`                                   | `pnpm run bench:search`                                                             | 检索排序 / 召回偏离基线（数据集在 `evals/`）                                                         |
| `eslint/boundaries.mjs`                                    | 被 `eslint.config.mjs` 通过 `...boundaryConfigs()` 展开                             | 分层依赖方向越界（谁不能 import 谁）                                                                 |
| `repo/scan-repository.mjs`                                 | 被 `generate-*` / `verify-repo-docs` / `pre-push-sync` 导入；直接运行打印 JSON 摘要 | 读不到仓库文件或 git 不可用                                                                          |
| `repo/markdown-blocks.mjs`                                 | 被 `generate-*` / `verify-repo-docs` 导入（标记块读写与 Prettier 格式化）           | 标记块缺少结束标记、重名，或与脚本维护的块集合不一致                                                 |
| `repo/generate-repo-map.mjs` / `generate-codebase-map.mjs` | `pnpm run repo:sync`（`pre-push` 自动调用）                                         | 文档缺少 `repo-stats` 标记块或出现未知块                                                             |
| `repo/verify-repo-docs.mjs`                                | `pnpm run lint:repo`、CI lint job                                                   | 生成块与仓库实际不一致，或当前态段落里的仓库路径不存在                                               |
| `repo/pre-push-sync.mjs`                                   | `.husky/pre-push` 调用                                                              | 统计落后时同步并 amend 当前提交（随后中止本次 push）；不适合改历史时只保留工作区并中止，提示手动提交 |

`scripts/repo/` 下各脚本的非空行清单由生成块维护：

<!-- repo-stats:begin name="scripts-inventory" -->

| 脚本                                         | 非空行 |
| -------------------------------------------- | ------ |
| `scripts/bench/bench-agent.mjs`              | 155    |
| `scripts/bench/bench-search.mjs`             | 250    |
| `scripts/bench/bench-tui.mjs`                | 94     |
| `scripts/build.mjs`                          | 295    |
| `scripts/check-bundle-size.mjs`              | 71     |
| `scripts/eslint/boundaries.mjs`              | 175    |
| `scripts/lib/term.mjs`                       | 48     |
| `scripts/repo/generate-codebase-map.mjs`     | 92     |
| `scripts/repo/generate-repo-map.mjs`         | 78     |
| `scripts/repo/markdown-blocks.mjs`           | 106    |
| `scripts/repo/pre-push-sync.mjs`             | 93     |
| `scripts/repo/scan-repository.mjs`           | 251    |
| `scripts/repo/verify-repo-docs.mjs`          | 187    |
| `scripts/verify/pty-tee.mjs`                 | 34     |
| `scripts/verify/verify-ai-config.mjs`        | 223    |
| `scripts/verify/verify-doc-links.mjs`        | 201    |
| `scripts/verify/verify-package-contract.mjs` | 135    |
| `scripts/verify/verify-package-manager.mjs`  | 73     |
| `scripts/verify/verify-tsconfig-guard.mjs`   | 121    |
| `scripts/verify/verify-tui-pty.mjs`          | 733    |
| `scripts/verify/verify-type-escapes.mjs`     | 86     |

<!-- repo-stats:end -->

约定：新增本地校验脚本必须挂进 `package.json` 的 `lint` 汇总，否则 `verify/verify-package-contract.mjs` 会拦——"有脚本没人跑"等于没有；生成块校验 `lint:repo` 例外，只在 CI / 手动维护仓库统计时运行。仓库统计数字（文件数、行数、依赖边、清单）一律由 `pnpm run repo:sync` 写入 [repo-map.md](./repo-map.md) 与 [codebase-map.md](./codebase-map.md) 的 `repo-stats` 生成块，不要手改；AI 编码流程不要主动运行 `repo:sync` 或修改这些生成块，`pnpm run lint:repo` 在 CI 拦截漂移。

## 5. `.github/`

workflow 按"拦住什么"分类（实际清单由脚本生成）：

<!-- repo-stats:begin name="workflows-inventory" -->

共 12 个 workflow：`ci.yml`、`codeql.yml`、`dependency-audit.yml`、`dependency-review.yml`、`deploy-docs.yml`、`docker-image.yml`、`pr-title.yml`、`release-please.yml`、`scorecard.yml`、`secret-scan.yml`、`stale.yml`、`tui-benchmark.yml`。
<!-- repo-stats:end -->

| Workflow                | 触发                                | 作用                                                                                                                            |
| ----------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`                | push → `master`；PR（不限目标分支） | 七个 job：lint、typecheck、test（Linux+Windows）、docker-sandbox、build（冒烟 + 体积预算）、eval、docs-build（含站点 artifact） |
| `pr-title.yml`          | PR 标题变化                         | 标题的 type 白名单；squash 合并后它就是 commit subject，release-please 靠它算版本                                               |
| `deploy-docs.yml`       | push `master` / 手动                | 构建并发布 VitePress 到 GitHub Pages                                                                                            |
| `codeql.yml`            | push / PR / 每周                    | JS/TS 静态安全分析（`security-extended`）                                                                                       |
| `dependency-review.yml` | PR                                  | 拦截含已知 CVE 的新依赖、非白名单许可证（失败时在 PR 里留言）                                                                   |
| `dependency-audit.yml`  | PR（不限目标分支）/ 每周 / 手动     | 全量审计报告（含 devDependencies）；`pnpm audit --prod --audit-level high` 在 PR 与非 PR 一律强制                               |
| `secret-scan.yml`       | push / PR                           | gitleaks 扫历史与 diff                                                                                                          |
| `scorecard.yml`         | 每周 / 主干 / 分支保护变化          | OpenSSF Scorecard，结果进 code scanning                                                                                         |
| `release-please.yml`    | push `master`                       | 累积 Conventional Commits 生成 release PR 与 CHANGELOG；合入后打 tag 并建 GitHub Release                                        |
| `stale.yml`             | 每日                                | 60/45 天无活动标 stale，再 14 天关闭                                                                                            |
| `docker-image.yml`      | tag `v*` / 手动                     | 构建并推沙箱镜像到 GHCR（amd64 + arm64），推完做冒烟                                                                            |
| `tui-benchmark.yml`     | 相关路径的 PR / 每周                | TUI 与端到端 Agent 性能基准，结果存 artifact                                                                                    |

配套：

- `.github/actions/setup/action.yml` —— 复合 action：装 pnpm（版本取自 `packageManager`）→ 装 Node（`.nvmrc`）→ 恢复 pnpm store 缓存 → `pnpm install --frozen-lockfile`。所有需要依赖的 job 都调它，避免六份安装步骤各自漂移。
- `codeql/codeql-config.yml` —— CodeQL 的路径与查询配置。
- `ISSUE_TEMPLATE/*.yml`、`pull_request_template.md` —— 表单化收集复现信息与自检清单。
- `.github/release-please-config.json`、`.github/.release-please-manifest.json` —— release-please 的版本规则与当前版本锚点，`release-please.yml` 显式传入这两个路径。仓库 Settings → Actions → General 必须开启 "Allow GitHub Actions to create and approve pull requests"，否则 `GITHUB_TOKEN` 开不出 release PR；另外 `GITHUB_TOKEN` 创建的 PR / tag 不会再触发其他 workflow，release PR 上不会跑 `ci.yml`，`v*` tag 也不会自动触发 `docker-image.yml`。
- `.github/CODEOWNERS`、`.github/dependabot.yml`、`.github/copilot-instructions.md` —— review 指派、依赖更新、Copilot 入口（只指向 AGENTS.md）。
- AI 入口四件套：`AGENTS.md`（唯一手册）、`CLAUDE.md`（`@AGENTS.md` 指针）、`.agents/skills/`（技能正文）、`.claude/skills/`（短指针），一致性由 `pnpm run lint:ai` 校验。

## 6. `docs/` 文档集

文档集与配套计数由脚本生成（`public/` 放 logo、favicon、`llms.txt` 与社交预览图）：

<!-- repo-stats:begin name="docs-inventory" -->

`docs/**/*.md` 正文 31 篇 · `docs/audit/*.md` 档案 2 份 · `docs/public/` 文件 5 个。
<!-- repo-stats:end -->

`docs/` 里有两层东西，边界由 `config.mts` 的 `srcExclude: ['audit/**']` 强制执行：

| 层   | 范围                                                                                                                                                       | 是否进站点 | 维护方式                                                |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------- |
| 正文 | `docs/` 下的 `guide/`、`concepts/`、`development/`、`reference/` 与根下 4 篇（`docs/index.md`、`docs/research.md`、`docs/security.md`、`docs/roadmap.md`） | 是         | 随代码同步改；进 sidebar、`index.md` 导航表、`llms.txt` |
| 档案 | `docs/audit/*.md`                                                                                                                                          | 否         | 写定即冻结，不回改；正文引用用 GitHub 绝对链接          |

目录按"读者要做什么"分，不按文件名堆在根下：

| 目录                | 放什么                                                                                           | 页面                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `docs/guide/`       | 使用者先读的：产品边界、怎么用、项目记忆                                                         | overview、usage、project-memory                                                             |
| `docs/concepts/`    | 机制与设计：主循环、上下文、提示词、工具、编辑、验证、自治、工作流、团队、舰队、事件、模型、观测 | 13 篇专题                                                                                   |
| `docs/development/` | 改代码时要查的：架构、分层契约、改动手册、测试、两份地图                                         | architecture、architecture-layers、development-guide、testing-guide、codebase-map、repo-map |
| `docs/reference/`   | 查资料用的：选型裁决、来源、对标产品图鉴与教程                                                   | tech-stack、references、coding-agents、claude-code-guide                                    |
| 根下                | 首页、领域调研、安全边界、路线图                                                                 | index、research、security、roadmap                                                          |

三处必须同步，少一处就会出现"文档站点了没有"：

1. `docs/.vitepress/config.mts` 的 `sidebar`（分组 + 全站连续两位数编号 `01`–`30`；链接写 `/guide/overview` 这样的目录路径）；
2. `docs/index.md` 的「文档导航」表；
3. `docs/public/llms.txt` 的页面清单与命令段。

`scripts/repo/scan-repository.mjs` 统计正文篇数时按 `docs/` 下递归 `.md` 计（排除 `docs/audit/`、`docs/public/`、`docs/.vitepress/`）；`scripts/repo/*` 里 `CODEBASE_MAP_PATH`、`REPO_MAP_PATH`、`pre-push-sync.mjs` 的 `DOCS` 都指向本目录下的两份地图，移动它们要一起改。

`audit/` 的约定：文件带日期，记录当时的结论与当时的命令写法，后续不回改内容；引用其中数字前先核对基线日期。所以历史页里的 `npm run` 字样是存档，不是现在的命令面。档案不需要登记到上面三处——它不是站点页面，只在 [index.md 的「评审存档」](../index.md#评审存档) 里按目录整体指过去。

## 7. 不入库的生成物

| 路径                              | 来源                           | 为什么不入库                                  |
| --------------------------------- | ------------------------------ | --------------------------------------------- |
| `dist/`                           | `pnpm run build`               | 构建产物，可重建                              |
| `artifacts/`                      | `pnpm run test:coverage` 等    | 覆盖率报告/运行日志，CI 以 artifact 保存 7 天 |
| `docs/.vitepress/{cache,dist}`    | `pnpm run docs` / `docs:build` | VitePress 缓存与站点产物                      |
| `node_modules/`                   | `pnpm install`                 | 依赖                                          |
| `.mod/*`（除 `settings.json`）    | CLI 运行时                     | 会话产物、交付报告                            |
| `*.log`、`**/.tmp/`、`.research/` | 各类本地过程文件               | 临时                                          |

## 8. 改动 → 门禁矩阵

| 你改了什么                               | 本地必跑                                               | CI 会在哪拦                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `src/` 代码                              | `pnpm run verify`（typecheck + test）→ `pnpm run lint` | `test`（双 OS）、`build`、`eval`                                                                                    |
| `tests/` / `evals/`                      | `pnpm test` / `pnpm run eval`                          | `test`、`eval`                                                                                                      |
| `docs/**/*.md`                           | `pnpm run lint:links` → `pnpm run lint`                | `lint`、`docs-build`                                                                                                |
| 新增 / 删除文档页                        | 上面三条 + sidebar / index / llms.txt 三处同步         | `lint`（链接）、`docs-build`                                                                                        |
| `docs/audit/` 新增档案                   | 只跑 `pnpm run docs:build`（确认没产出对应的 html）    | `docs-build`                                                                                                        |
| 根配置（tsconfig / eslint / scripts）    | 对应 `lint:*` 子命令                                   | `lint`                                                                                                              |
| `.github/workflows/*`                    | 无法本地验（无 actionlint）；推送后看 Actions          | 自身；见 [评审](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/GITHUB_ENGINEERING_REVIEW_2026-12-14.md) |
| `package.json` 脚本 / 依赖               | `pnpm run lint:package` → `pnpm install` 更新锁文件    | `lint`、`dependency-review`、`dependency-audit`                                                                     |
| 命令面（README / AGENTS / CONTRIBUTING） | `pnpm run lint:ai`、`pnpm run lint:md`                 | `lint`                                                                                                              |

## 9. 维护这份地图

- **统计数字**（文件数、行数、依赖边、脚本 / workflow / 文档清单）→ 不要手改：AI 编码流程不要主动运行 `pnpm run repo:sync` 或编辑 `repo-stats` 生成块；`pre-push` 钩子会在推送前自动同步生成块并把它 amend 进当前提交，CI 的 `pnpm run lint:repo` 兜底。本地 `pnpm run lint` 不包含 `lint:repo`，不会触发统计同步。带基线日期的历史快照段落（[codebase-map.md](./codebase-map.md) §6 之后）不受校验；
- **新增 / 删除顶层目录或根配置文件** → 改 §2 §3；
- **新增脚本** → 改 §4，并挂进 `lint` 汇总（会被 `lint:package` 拦）；
- **新增 workflow** → 改 §5，并考虑是否需要 `permissions` 最小化与 `timeout-minutes`；
- **新增文档页** → 改 §6 的三处同步点；
- **命令面变化**（换包管理器、改脚本名）→ 本文件 §2–§8、README、AGENTS.md、CONTRIBUTING.md、`docs/public/llms.txt` 一起改，入口文件里的命令引用由 `pnpm run lint:ai` 校验。

GitHub 侧的加固取舍、已知缺口与"为什么现在不做"，单独记在 [GITHUB_ENGINEERING_REVIEW_2026-12-14.md](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/GITHUB_ENGINEERING_REVIEW_2026-12-14.md)。
