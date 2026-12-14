# GitHub 工程配置评审（2026-12-14）

> 基线：`master` @ 2026-12-14。评审范围：`.github/`（12 个 workflow、复合 action、模板、CODEOWNERS、dependabot）+ 与 CI 耦合的 `package.json` / `Makefile` / `.devcontainer/`。
>
> 参考：[Ant Design《你好，GitHub Actions》](https://ant.design/docs/blog/github-actions-workflow-cn)、GitHub Actions 安全加固文档（最小权限、`pull_request_target` 语义）、OpenSSF Scorecard 检查项。
>
> 说明：本机是 Windows 开发机，**没有跑过任何一次真实 Actions**。下面标记"已落地"的改动只经过 YAML 静态编写 + 仓库自身的格式化 / lint 校验，第一次推送后需要看一次 Actions 结果。

## 1. 结论

仓库的 CI 已经比多数同规模项目厚：双 OS 测试矩阵、覆盖率 ratchet 门禁、CodeQL、Scorecard、gitleaks、dependency-review、release-please、stale、Pages 部署一应俱全，`concurrency` 与 `fail-fast: false` 也都在。

缺的不是"再多几个 workflow"，而是四类**结构性**问题：

1. **权限与超时没有默认值**——`ci.yml` 不声明 `permissions`，就跟着仓库默认走（可能是 write-all）；所有 job 都没有 `timeout-minutes`，一次挂死能烧掉双 OS 全量时长。
2. **安装步骤复制了 6 份**——同一个"装 Node + 装依赖 + 配缓存"的动作在 6 个 job 里各写一遍，任何一处漏改就是静默漂移。
3. **合并入口没有门禁**——只允许 squash merge，但 PR 标题没有任何校验；而合并后的 commit subject 就是 PR 标题，release-please 正靠它算版本。
4. **产物体积无人看守**——发布物是三个压缩单文件，体积回退不会让任何测试变红。

## 2. 已落地（本轮）

| #   | 问题                                                                    | 改动                                                                                                                                      | 证据位置                                                                    |
| --- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 1   | `ci.yml` 无 `permissions`，跟随仓库默认权限                             | 顶层加 `permissions: contents: read`；需要写的 workflow 各自声明（本来就各自声明了）                                                      | `.github/workflows/ci.yml`                                                  |
| 2   | 所有 job 无超时上限                                                     | 按 job 实际耗时给 5–30 分钟上限（测试 25、构建 20、lint 15、安全类 10–15）                                                                | 12 个 workflow 全部                                                         |
| 3   | 安装步骤在 6 个 job 里重复                                              | 新增复合 action `.github/actions/setup`：pnpm（版本取 `packageManager`）→ Node（`.nvmrc`）→ store 缓存 → `pnpm install --frozen-lockfile` | `.github/actions/setup/action.yml`                                          |
| 4   | 包管理器只有 npm，无法用 pnpm 的硬链接安装，也没有"唯一包管理器"约束    | 迁移到 pnpm；`preinstall` 守卫让 npm / yarn / bun 直接失败；`lint:package` 把契约变成门禁                                                 | `package.json`、`pnpm-workspace.yaml`、`scripts/verify-package-manager.mjs` |
| 5   | PR 标题无校验，squash 后的 commit subject 可能不合 Conventional Commits | 新增 `pr-title.yml`（`pull_request_target` + type 白名单，与 commitlint 对齐）                                                            | `.github/workflows/pr-title.yml`                                            |
| 6   | 产物体积无门禁                                                          | 新增 `scripts/check-bundle-size.mjs`（gzip 预算），挂在 `build` job 末步                                                                  | `scripts/check-bundle-size.mjs`、`ci.yml`                                   |
| 7   | `dependency-review` 失败时 PR 里看不到原因                              | 加 `comment-summary-in-pr: on-failure`，并把 `pull-requests` 提到 write                                                                   | `.github/workflows/dependency-review.yml`                                   |
| 8   | PR 阶段拿不到构建好的文档站                                             | `docs-build` job 上传 `docs-site` artifact（保留 7 天）                                                                                   | `ci.yml`                                                                    |
| 9   | `dependency-audit` 的汇总步骤只认 npm v7 的 JSON 形状                   | 同时解析 `vulnerabilities`（npm）与 `advisories`（pnpm）；报告改名 `pnpm-audit.json`                                                      | `.github/workflows/dependency-audit.yml`                                    |

## 3. 暂不做（附理由）

按"收益 / 维护成本 / 当前阶段"排序，这些是**有意留白**，不是遗漏。

| 项                                                 | 为什么值得做                                            | 为什么现在不做                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| action 引用钉 SHA（40 位）                         | 防 tag 被移动；Scorecard `Pinned-Dependencies` 直接加分 | 可读性下降，每次升级要认 SHA；CONTRIBUTING 已写明一次性方法（`pnpm dlx pin-github-action`），等需要提安全等级时一次性做 |
| workflow 语法 lint（actionlint / zizmor）          | 能抓出表达式拼错、`${{ }}` 注入、权限过宽               | 本机无 Docker / Go，改完无法本地验证；首次引入大概率要先修一轮历史告警，适合单独开 PR 并观察一次                        |
| `paths-ignore` 降本（docs-only PR 不跑双 OS 测试） | 文档 PR 秒级完成，省 runner 分钟                        | 必需检查被 skip 会让分支保护卡在 pending，必须先确认 Settings 里的 required 名单再动                                    |
| 规则集（Rulesets）代码化                           | 分支保护可审计、可复现                                  | GitHub 目前只给 API / UI，`.github/` 里放不了规则文件；当前写在 CONTRIBUTING §分支策略                                  |
| PR 在线预览站（Ant Design 用 Surge）               | 评审时点开就能看站点                                    | 需要外部账号与密钥，把发布链路绑到第三方；当前用 `docs-site` artifact 兜底                                              |
| Dependabot `cooldown`                              | 降低新版本被投毒的时间窗                                | 需要确认当前 Dependabot 版本支持该字段，且会让安全更新滞后；先观察现有分组策略                                          |
| Merge queue                                        | 主干线性、避免并发合并冲突                              | 单人阶段没有排队冲突，收益为零                                                                                          |
| Issue 自动分诊 / 关键词自动回复                    | Ant Design 的做法，能显著降低维护噪音                   | 当前 issue 量小，模板已表单化收集复现信息，stale 兜底；开放社区后再上                                                   |

## 4. 与 Ant Design 那篇的逐项对照

| Ant Design 的做法               | 本仓库对应                                                  | 判断                      |
| ------------------------------- | ----------------------------------------------------------- | ------------------------- |
| Issue 质量检查 + 自动关闭       | Issue 表单模板（bug / feature）+ stale                      | 够用，暂不做自动关闭      |
| PR 预检（changelog 未填就提醒） | PR 模板自检清单 + 本轮新增的 PR 标题校验                    | 已覆盖主要风险            |
| lint / 测试 / 构建分 job        | `ci.yml` 的 lint / test / build / eval / docs-build         | 已有，且更细（双 OS）     |
| 矩阵策略做多环境测试            | `os: [ubuntu-latest, windows-latest]`                       | 已有                      |
| `size-limit` 检查产物体积       | `check-bundle-size.mjs`（gzip 预算，无新增依赖）            | 等价、更轻                |
| 缓存 pnpm store                 | `actions/setup-node` 的 `cache: pnpm`（复合 action 内统一） | 已有，比手写 cache 步骤稳 |
| PR 预览部署（Surge）            | `docs-site` artifact                                        | 折中，见 §3               |
| IM 通知（钉钉）                 | 无                                                          | 单人阶段不需要            |

## 5. 复现与验收

```bash
pnpm run lint          # 含 lint:package（pnpm 契约）、lint:md、prettier
pnpm run verify        # typecheck + test
pnpm run build:all && node scripts/check-bundle-size.mjs
```

推送后需要人工确认的四件事：

1. `ci.yml` 五个 job 全绿，且 lint job 的 `pnpm audit --prod` 没有新告警；
2. `pr-title.yml` 对一条故意写错 type 的 PR 标题报红；
3. `dependency-audit.yml` 的汇总步骤能打印出 advisory（输出形状变了也不会静默）；
4. `docs-build` job 的 `docs-site` artifact 能下载并本地起静态服务器打开。
