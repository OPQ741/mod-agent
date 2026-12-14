# 贡献指南

本文说明如何安装项目、运行检查并提交 PR。CI 和 Git 钩子会自动执行其中一部分检查；其他约定由代码审查把关。

## 环境要求

- Node.js >= 22（`.nvmrc` 与 `package.json` 的 `engines` 为准）
- pnpm >= 10

## 本地开发

```bash
git clone https://github.com/OPQ741/mod-agent.git
cd mod-agent
pnpm install        # 触发 husky prepare，安装 Git 钩子
pnpm run docs       # 本地预览文档站（默认 http://localhost:5173）
```

不想配本地环境，点 README 顶部的 "Open in GitHub Codespaces" 徽章一键起云端工作区，或用 `.devcontainer/` 在本地 Docker 里跑。跨语言协作者可用 `make help` 查看统一入口。

## 提交前的检查

先根据改动类型运行相应检查。修改代码时，至少执行：

```bash
pnpm run verify
pnpm run build
```

`pnpm run verify` 会运行 TypeScript 类型检查和测试。涉及 Agent 执行流程、工具行为或提示词时，再运行 `pnpm run eval`。修改文档时，运行 `pnpm run lint:md`、`pnpm run lint:links` 和 `pnpm run format:check`；需要完整检查时执行 `pnpm run lint`。

`pnpm run lint` 串联以下检查，可单独运行来定位问题：

| 命令                    | 作用                                              |
| ----------------------- | ------------------------------------------------- |
| `pnpm run lint:eslint`  | ESLint 检查 JS/TS（flat config）                  |
| `pnpm run lint:md`      | markdownlint 检查所有 Markdown                    |
| `pnpm run lint:links`   | 按 VitePress 锚点规则校验 `docs/` 页内 / 跨页链接 |
| `pnpm run lint:agents`  | 校验 `AGENTS.md` 里引用的 `pnpm run` 命令真实存在 |
| `pnpm run format:check` | Prettier 检查格式                                 |

自动修复：`pnpm run lint:fix`。

## Git 钩子

通过 husky + lint-staged 在提交时自动执行。

- **pre-commit**：对暂存文件跑 `eslint --fix`、`prettier --write`、`markdownlint-cli2 --fix` 与文档链接校验。
- **commit-msg**：commitlint 校验提交信息符合 Conventional Commits。

禁止用 `--no-verify` 绕过钩子；紧急场景在 PR 描述里说明原因由维护者裁定。

## 提交信息规范

格式：`type(scope): 中文或英文描述`

常用 type：`feat` / `fix` / `docs` / `style` / `refactor` / `perf` / `test` / `build` / `ci` / `chore` / `revert`。

示例：

```text
feat(runtime): 新增任务状态机与预算守卫
docs: 修订 security 章节的沙箱基线描述
fix(tools): 修复并行工具执行的结果顺序错乱
```

Conventional Commits 是发布自动化的输入：`release-please` 会累积合入 `master` 的 `feat` / `fix` 等提交生成 release PR 与 `CHANGELOG.md` 段落。写乱 type 会让下一次版本发布跳错档位。

## 编辑文档站

- 修改标题前先检查站内链接。标题会生成页面锚点，改动后要同步更新引用位置。
- 保留代码块、命令、配置项、表格、Mermaid 图和来源链接的技术含义；确需调整时，逐项核对。
- 术语、路径和命令保持项目内一致，不为追求文风统一而改写 API 名称或技术标识。
- 文案以准确、直接为主：删掉重复结论和没有信息量的过渡句；不要把规划写成已实现能力。
- `docs/.vitepress/dist` 与 `docs/.vitepress/cache` 是构建产物，禁止手改。

## 换行符

仓库通过 `.gitattributes` 统一文本文件为 LF（Windows 脚本除外），请勿修改 git 的 `core.autocrlf` 设置。

## GitHub Actions 依赖更新

`.github/workflows/*.yml` 里的 action 用版本 tag 引用（如 `uses: actions/checkout@v4`）。tag 指向哪个版本由 `.github/dependabot.yml` 的 `github-actions` 生态自动开 PR 维护，日常升级不需要手工改。

将来若要把供应链强度提上去（例如满足 OpenSSF Scorecard 的 Pinned-Dependencies 检查项），可把引用改钉到 commit SHA（`uses: actions/checkout@<40 位 sha> # v4`）。一次性用社区工具即可，不必往仓库里塞脚本：

```bash
pnpm dlx pin-github-action .github/workflows/*.yml
```

钉完之后同样交给 Dependabot bump SHA。是否钉 SHA 是安全强度与可读性的取舍，当前阶段保持 tag 引用。

## 分支与合并策略

- 默认分支是 `master`（不是 `main`），所有 PR 目标为 `master`。
- 只允许 **squash merge**，保持主干线性。
- 禁止向 `master` 直接 push、禁止 `force push`。
- 必须通过 CI 全部必需检查（`ci.yml` 与 `dependency-review.yml`、`codeql.yml`、`secret-scan.yml` 中的安全类 workflow 都是 required checks），由 `CODEOWNERS` 指派的 reviewer 批准。
- 单人阶段可自审通过；引入协作者后强制外部 review。

上述由仓库 Settings → Branches → Branch protection rule 配置。分支名与大格式化 commit 的 blame 归属通过 `.git-blame-ignore-revs` 隔离，本地一次性配置：

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

## 提出 PR 的流程

1. 从 `master` 切出分支，一个 PR 只围绕一个明确目标，保持改动小而独立。
2. 本地跑 `pnpm run lint` 全绿。
3. 填写 PR 模板里的自检清单，指明实际运行了哪些验证。
4. 保持单一改动、不掺入无关重构，便于审查与回滚。
5. 涉及依赖新增或跨模块取舍时，在 PR 描述里写清备选方案与取舍理由，评审后再合入。

## 行为准则

参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

## 安全漏洞

请勿公开提 Issue。发现安全问题请按 [SECURITY.md](./SECURITY.md) 私密报告。
