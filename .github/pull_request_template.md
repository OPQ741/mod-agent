# 变更说明

请围绕**一个**明确目标提交 PR，避免掺入无关改动。

## 这个 PR 做了什么

<!-- 简述改动内容与动机；关联的 Issue 用 "Closes #编号" -->

## 类型

- [ ] 新功能（feat）
- [ ] 缺陷修复（fix）
- [ ] 文档（docs）
- [ ] 重构 / 性能 / 构建 / CI / 其他

## 本地自检清单

提交前请确认（未勾选项请说明原因）：

- [ ] `pnpm run lint` 全绿（含 ESLint / markdownlint / 链接校验 / AGENTS 命令校验 / AI 入口校验 / Prettier）
- [ ] 若改动 `CLAUDE.md`、`.agents/skills`、Copilot 指令或根配置，已跑 `pnpm run lint:ai`
- [ ] 若改动 `src/runtime` / `src/policy` / `src/sandbox` / `src/tools`，已跑 `pnpm run eval` 并附摘要
- [ ] 已执行 `git status`，确认没有覆盖或丢失既有改动
- [ ] 如修改文档标题，已检查并更新页内锚点和跨页链接
- [ ] 未提交任何密钥、Token、密码等敏感信息

## 截图或输出示例

<!-- 若改动了文档站渲染或未来涉及 UI，请附截图/关键 diff -->
