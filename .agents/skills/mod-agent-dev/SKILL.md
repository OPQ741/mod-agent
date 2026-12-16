---
name: mod-agent-dev
description: 在 mod-agent 仓库里定位入口、控制改动面、按改动类型执行分级校验的操作流程。
when: 任务落在本仓库的 src/、tests/、docs/、scripts/ 或根配置上
---

# mod-agent 开发流程

`AGENTS.md` 讲规矩（任务→入口对照表、硬性边界、禁止事项）；本技能讲**怎么照着跑**：先定位，再收窄改动面，最后按类型跑对应校验。两者冲突时以 `AGENTS.md` 为准，因为门禁脚本校验的是它。

## 1. 定位（最多三步）

1. 把用户的一句话需求对到 `AGENTS.md` §4 的表格行上 —— 那一行同时给出入口文件和「完成后必跑」。
2. 表里没有：根配置 / 脚本 / workflow 查 `docs/repo-map.md`，`src/` 内部职责与结构债查 `docs/codebase-map.md`。
3. 不要靠文档判断"某能力是否存在"：一律看 `src/` 与 `tests/`，`docs/` 里混着已实现与设计稿。

## 2. 收窄改动面

- 一次只解决一个问题，不顺手改格式、不改无关文件、不重排 import。
- 改动会横跨 3 个以上顶层目录（`src/`、`docs/`、`scripts/`、`.github/`）时，先把方案讲清楚再动手。
- 用户已有的未提交改动先 `git status` 看一眼，不要覆盖。

## 3. 分级校验矩阵

| 改动类型                        | 必跑                                                     |
| ------------------------------- | -------------------------------------------------------- |
| 文档正文 / 标题                 | `pnpm run lint:links` → `pnpm run lint`                  |
| 单模块代码（`src/` 内一处）     | `pnpm run typecheck` → `pnpm run test` → `pnpm run lint` |
| 契约变更（`src/shared/`）       | 上一行 + 检查事件白名单 / 载荷是否双向登记               |
| 核心循环、策略、沙箱、工具执行  | 上一行 + `pnpm run eval`（39 个确定性场景，端到端）      |
| 模型适配、Provider 协议映射     | 上一行 + `pnpm run eval:mock`（Mock LLM，真实 HTTP/SSE） |
| 构建脚本、`package.json` 脚本面 | `pnpm run build:all` → `node dist/cli/main.js --version` |
| AI 入口、技能、copilot 指令     | `pnpm run lint:ai`                                       |

只读确认（没改文件）时不跑校验，但要说明"未运行校验"。

## 4. 已踩过的坑

- **zod schema 与导出类型同名**：写 `const FooSchema` + `export type Foo`，同名会让 api-extractor 展开成两条 `declare`，下游 `skipLibCheck: false` 直接 TS2300。
- **不要在源码里用 `import.meta.url` 找 `package.json`**：打包后入口层级变了，写法静默降级。版本号走 `scripts/build.mjs` 的 `define` 注入。
- **不要用 `NODE_OPTIONS=--enable-source-maps`**：它会传给本 CLI 派生的每个子进程（命令执行、沙箱、测试）。
- **`exactOptionalPropertyTypes` 开着**：接口写 `?: T`，不要写 `?: T | undefined`；"没有值"用条件展开折叠。
- **新增事件三件套**：`TASK_EVENT_TYPES`、`TaskEventPayloads`、至少一个发送点，`tests/shared/event-contract.test.ts` 双向校验。
- **`src/` 内相对导入不写扩展名**（`moduleResolution: bundler`），打包器负责解析。
- **`.mod/` 整体 gitignore**：团队技能放 `.agents/skills/`，不要指望 `.mod/skills` 能提交。
- **包管理器只有 pnpm**：脚本、文档、PR 模板里出现 npm 的 `run` / `ci` 子命令会被 `lint:package`、`lint:ai` 拦。

## 5. 不要做的事

- 不 `--no-verify`，不注释掉失败的检查，不删测试换绿。
- 不改小 `tsconfig.json` 严格档位，不加 `as any` / `@ts-ignore`。
- 不擅自升依赖，不向 `master` 直接推送，提交信息必须符合 Conventional Commits。
- 不在源码、日志、提交信息、测试报告里输出密钥或 Token。
