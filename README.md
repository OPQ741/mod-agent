# mod-agent

![mod-agent — AI Coding Agent CLI](./docs/public/social-preview.png)

[![CI](https://github.com/OPQ741/mod-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/OPQ741/mod-agent/actions/workflows/ci.yml)
[![Docs](https://github.com/OPQ741/mod-agent/actions/workflows/deploy-docs.yml/badge.svg)](https://opq741.github.io/mod-agent/)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-brightgreen.svg)](./.nvmrc)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/OPQ741/mod-agent/badge)](https://api.securityscorecards.dev/projects/github.com/OPQ741/mod-agent)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow.svg)](https://conventionalcommits.org)

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/OPQ741/mod-agent)

mod-agent 是一个基于 **TypeScript + Node.js** 的 AI Coding Agent CLI。它在本地仓库中读取代码、修改文件、执行检查，并把变更和验证结果交给开发者审阅。

推动一种新的软件工程实践：

1. AI Agent 不仅参与软件开发，还参与软件全生命周期的维护、治理、测试和性能优化。
2. 从 AI 辅助编程（AI-assisted Coding），走向 AI 驱动的软件持续治理（AI-driven Software Maintenance）。
3. 让 Agent 不只是完成开发任务，还能够主动发现项目问题、分析证据、提出改进、执行验证，并通过 PR 和人工审核形成持续改进闭环。

当前代码已包含 Agent Runtime、工具执行、权限策略、SQLite 持久化、命令执行后端和 CLI。`docs/` 同时记录已实现机制与后续设计；涉及当前行为时，以源码和测试为准。在线文档见 <https://opq741.github.io/mod-agent/>，仓库内入口见 [docs/index.md](./docs/index.md)；想知道每个目录、根配置文件、脚本与 workflow 各自负责什么，看 [仓库地图](./docs/development/repo-map.md)。

## 从源码运行

```bash
pnpm install                     # 唯一包管理器；npm / yarn 会被 preinstall 守卫拦下
pnpm run build                   # Vite(rolldown) 打包 → dist/（压缩 + sourcemap）
node dist/cli/main.js --version  # 冒烟：入口可启动
node dist/cli/main.js doctor     # 只读自检：配置 / 存储 / 沙箱 / 工具 / 凭证
```

首次交互运行会在终端里引导选择 provider、粘贴 API Key、填 Base URL（OpenAI 兼容）与模型 id。两个文件分工固定：`~/.mod/credentials` 只存 Key（`0600`，不回显，也可用 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 覆盖）；`provider` / `baseUrl` / `model` 写进 `~/.mod/settings.json`。

模型、后端与端点都可以在命令行临时指定，不必改配置文件：

```bash
node dist/cli/main.js --provider openai-compat --base-url https://api.deepseek.com/v1 --model deepseek-chat
```

三个参数只覆盖本次进程；API Key 仍然只从环境变量或 `~/.mod/credentials` 读取，**不作为命令行参数**（否则会进进程列表与 shell history）。想长期生效，把 `model` / `provider` / `baseUrl` 写进 `settings.json`。

不接真实模型也能跑：`--script <file>` 按文件里的决策序列离线回放，测试全部依赖这条通道，所以 `pnpm test` 不需要网络与 API Key。

`pnpm run eval` 是端到端评测：每个用例在独立临时工作区里真实调用一次 CLI，断言退出码、工作区文件、审批拒绝与 Git 提交结果；`evals/cases/` 是用例注册表（一条用例一个 JSON，可按 `category` / `tags` 筛选），`evals/run.ts` 是 runner，失败时退出码为 1。完整的场景矩阵、真实模型操作步骤和安全验收流程见 [测试指南](./docs/development/testing-guide.md)。

```bash
pnpm test          # vitest run，离线运行
pnpm run eval      # 构建后回放 39 个端到端评测场景，离线（JSON 摘要进 stdout）
pnpm run typecheck # tsc --noEmit（strict）
pnpm run build      # 只打 JS：dist/ 三个单文件 + sourcemap（约 15s）
pnpm run build:watch # 监听 JS 源码并自动重打三个入口（不重生成 d.ts，Ctrl+C 退出）
pnpm run build:types # 只生成 dist/index.d.ts（api-extractor 展平，约 15s）
pnpm run build:all   # 两者都跑；CI 与 prepack 用这条
```

`pnpm run build` 不带类型声明是刻意的：`.d.ts` 的展平是最慢的一步，日常改代码不需要它。改过对外 API 后再跑一次 `pnpm run build:types`；`pnpm publish` / `pnpm pack` 会由 `prepack` 自动执行全量构建。

产物是压缩后的单文件，栈里的行号靠同目录的 `*.js.map` 还原。CLI 入口启动时会自己调 `process.setSourceMapsEnabled(true)`，所以 `mod` 无论是 `pnpm link --global`、`pnpm dlx` 还是 `node dist/cli/main.js` 启动，未捕获异常的栈都直接指向 `src/` 的源码行。没有走 CLI 入口、只 `import` SDK 的程序需要自己开 `node --enable-source-maps`——库不该去改宿主进程的全局设置。

`package.json` 目前是 `private: true`，只通过 GitHub Release 发布版本，尚未作为 npm 包发布；`bin` 已声明 `mod` / `mod-agent` 两个入口，指向同一个 `dist/cli/main.js`。本地试用可先 `pnpm link --global` 再敲 `mod`。

## 环境要求

- Node.js >= 22.18.0（以 `package.json` 的 `engines.node` 为准；`.nvmrc` 固定 Node.js 22 主版本）
- pnpm >= 10

## 文档站

```bash
pnpm install         # 首次拉仓；触发 husky prepare 装 Git 钩子
pnpm run docs        # 本地预览（默认 http://localhost:5173）
pnpm run docs:build  # 构建静态产物到 docs/.vitepress/dist
```

也可以不装本地环境，点上面 Codespaces 徽章一键起云端工作区。

## 代码质量工具链

仓库使用 ESLint、Prettier、markdownlint 和自定义脚本检查代码与文档。提交时，Husky / lint-staged 会检查暂存文件；完整检查使用 `pnpm run lint`。跨语言协作者可用 `make help` 查看统一入口。

| 命令                     | 作用                                                               |
| ------------------------ | ------------------------------------------------------------------ |
| `pnpm run lint`          | 全量校验：ESLint + markdownlint + 文档链接 + AI/类型/包契约 + 格式 |
| `pnpm run lint:eslint`   | 仅检查 JS/TS（ESLint flat config）                                 |
| `pnpm run lint:md`       | 仅检查 Markdown（markdownlint）                                    |
| `pnpm run lint:links`    | 按 VitePress 锚点规则校验文档页内/跨页链接                         |
| `pnpm run lint:ai`       | 校验 AI 入口与技能一致性                                           |
| `pnpm run lint:tsconfig` | 守卫 tsconfig 严格档位与 include 覆盖面                            |
| `pnpm run lint:types`    | 扫描 `@ts-ignore` / `any` 等类型逃逸                               |
| `pnpm run lint:package`  | 校验 package.json 入口、engines 与 lint 汇总契约                   |
| `pnpm run lint:repo`     | 校验仓库地图的统计块与仓库实际一致、路径存在                       |
| `pnpm run repo:sync`     | 重新扫描仓库并更新两份仓库地图里的统计块                           |
| `pnpm run format`        | 用 Prettier 格式化全仓库                                           |
| `pnpm run format:check`  | 仅检查格式，不修改文件                                             |
| `pnpm run lint:fix`      | 自动修复 ESLint / markdownlint / Prettier 问题                     |
| `pnpm run typecheck`     | TypeScript 严格模式类型检查（`tsc --noEmit`）                      |

### Git 钩子

- **pre-commit**：对暂存文件运行 lint-staged
  - `*.{js,mjs,cjs,ts,mts,cts}` → `eslint --fix` + `prettier --write`
  - `*.md` → `prettier --write` + `markdownlint-cli2 --fix` + 文档链接校验
  - `*.{json,jsonc,yml,yaml,css,scss,html,xml}` → `prettier --write`
  - SVG 不在格式化范围内：Prettier 没有 SVG parser，显式传路径会报 `No parser could be inferred`
- **commit-msg**：commitlint 校验提交信息是否符合 [Conventional Commits](https://www.conventionalcommits.org/)。
- **pre-push**：推送前校验整个项目：`pnpm run lint` + `pnpm run verify`（类型检查与全量测试）。
- **不自动同步仓库统计**：`docs/development/repo-map.md` / `docs/development/codebase-map.md` 的 `repo-stats` 生成块不再由 `git push` 钩子自动更新；统计变化时手动运行 `pnpm run repo:sync`，CI 的 `pnpm run lint:repo` 校验漂移。

不要用 `--no-verify` 绕过检查。确有紧急情况需要跳过时，在 PR 描述中说明原因和补充验证方式。

### 提交信息规范

格式：`type(scope): 中文或英文描述`

常用 type：

| type       | 说明                   |
| ---------- | ---------------------- |
| `feat`     | 新功能                 |
| `fix`      | 缺陷修复               |
| `docs`     | 文档变更               |
| `style`    | 格式调整（不影响逻辑） |
| `refactor` | 重构                   |
| `perf`     | 性能优化               |
| `test`     | 测试相关               |
| `build`    | 构建/依赖调整          |
| `ci`       | CI 配置                |
| `chore`    | 杂项                   |
| `revert`   | 回滚提交               |

示例：

```text
feat(runtime): 新增任务状态机与预算守卫
docs: 修订 security 章节的沙箱基线描述
fix(tools): 修复并行工具执行的结果顺序错乱
```

### 换行符

仓库通过 `.gitattributes` 统一文本文件为 LF（Windows 脚本除外），请勿修改 git 的 `core.autocrlf` 设置。

## 持续集成

GitHub Actions 在推送和 PR 时自动运行。所有需要依赖的 job 都调用 `.github/actions/setup` 这个复合 action（装 pnpm → 装 Node → 恢复 store 缓存 → `pnpm install --frozen-lockfile`），安装步骤只维护一份：

| Workflow                | 作用                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`                | lint（含 `pnpm audit --prod`）/ **test（Linux + Windows）** / Docker 沙箱集成 / **build + CLI 冒烟 + 产物体积预算** / 离线评测 / 文档构建 |
| `pr-title.yml`          | PR 标题的 type 白名单；squash 后标题就是 commit subject，release-please 靠它算版本                                                        |
| `deploy-docs.yml`       | `master` 分支 push 时构建并发布 VitePress 站点到 GitHub Pages                                                                             |
| `codeql.yml`            | JS/TS 静态安全分析（security-extended）                                                                                                   |
| `scorecard.yml`         | OpenSSF Scorecard 周扫描 + 每次主干 push                                                                                                  |
| `dependency-review.yml` | PR 里拦截含已知 CVE 的新依赖、非白名单许可证；失败时在 PR 里留言                                                                          |
| `dependency-audit.yml`  | PR / 每周的全量审计报告（含 devDependencies）                                                                                             |
| `secret-scan.yml`       | gitleaks 扫 commit 历史与 diff                                                                                                            |
| `stale.yml`             | 60/45 天无活动的 Issue / PR 自动 stale，再 14 天关闭                                                                                      |
| `release-please.yml`    | 合入 `master` 的 Conventional Commits 累积成 release PR；合入后打 tag 并生成 GitHub Release                                               |
| `docker-image.yml`      | 打 tag 时构建沙箱镜像并推到 GHCR                                                                                                          |
| `tui-benchmark.yml`     | 相关路径变更时的 TUI 与端到端性能基准                                                                                                     |

CI 只声明 `contents: read`，写权限由需要写的 workflow 单独申请；每个 job 都有 `timeout-minutes`。设计取舍与已知缺口见历史评审 [GITHUB_ENGINEERING_REVIEW_2026-12-14.md](https://github.com/OPQ741/mod-agent/blob/51071b0/docs/audit/GITHUB_ENGINEERING_REVIEW_2026-12-14.md)（已移出仓库，链接指向删除前提交）。

## 分支与合并策略

- 默认分支：`master`（不是 `main`）。所有 PR 目标为 `master`。
- 只允许 **squash merge**，保持主干线性、每条 commit 对应一次可回滚变更。
- 禁止向 `master` 直接 push、禁止 `force push`。
- 必须通过 CI 全部必需检查；由 `CODEOWNERS` 指派的 reviewer 批准。
- 单人阶段可临时自审通过；引入协作者后强制外部 review。

上述策略由仓库 Settings → Branches → Branch protection rule 配置。文件层面无法完全强制，PR 模板与 `AGENTS.md` 已提醒贡献者不要试图绕过。

## 项目治理

| 文件                                                           | 作用                                       |
| -------------------------------------------------------------- | ------------------------------------------ |
| [AGENTS.md](./AGENTS.md)                                       | 给 AI 编码代理看的项目操作手册（跨工具）   |
| [docs/development/repo-map.md](./docs/development/repo-map.md) | 仓库地图：根配置、脚本、workflow 与门禁    |
| [CONTRIBUTING.md](./CONTRIBUTING.md)                           | 从本地跑起到提交 PR 的完整流程             |
| [SECURITY.md](./SECURITY.md)                                   | 安全漏洞私密报告方式与设计边界             |
| [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)                     | 社区行为准则                               |
| [CHANGELOG.md](./CHANGELOG.md)                                 | 版本变更日志（由 release-please 自动维护） |
| [.github/CODEOWNERS](./.github/CODEOWNERS)                     | 路径到 review 责任人的映射                 |
| [LICENSE](./LICENSE)                                           | ISC 许可证                                 |

依赖更新由 `.github/dependabot.yml` 自动开 PR；Issue / PR 模板位于 `.github/`；`.github/copilot-instructions.md` 是给 GitHub Copilot 的项目入口（指向 `AGENTS.md`，不重复内容）。
