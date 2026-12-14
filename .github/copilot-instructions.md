# mod-agent · GitHub Copilot 项目指令

这份文件只给 GitHub Copilot Chat 与 Copilot Coding Agent 看，不重复 `AGENTS.md` 的内容。
先读根目录 `AGENTS.md`，它才是这个仓库对 AI 编码代理的统一操作手册。

## 补充要点

- 仓库当前处于**代码阶段**：`src/` 下已有 Agent Runtime、工具执行、权限策略、持久化和 CLI。判断功能是否存在时，检查源码和测试，不要只根据设计文档推断。
- 分支：默认分支是 `master`（非 `main`），PR 目标始终为 `master`。
- 修改文档标题前，检查页内锚点和跨页引用；若标题变更，同步更新链接。技术术语按项目既有用法书写，避免改变 API 或配置项含义。
- 文档修改后运行 `pnpm run lint:links`；提交前运行 `pnpm run lint`。
- 不做的事：不擅自升级依赖、不注释掉失败的检查、不用 `--no-verify` 跳过 Git 钩子、不向 `master` 直接推送、不在源码 / commit message / 日志 / 测试报告中输出密钥或 Token。
- 团队技能正文在 `.agents/skills/`；Claude Code 的入口是根目录 `CLAUDE.md`（只放 `@AGENTS.md` 指针）。改这些文件后跑 `pnpm run lint:ai`。
