# CLAUDE.md — Claude Code 入口

> 本文件只是入口指针，不是手册。下面这行把根目录 `AGENTS.md` 整体引入，正文一律写在那里。
> 复制正文会漂移，`pnpm run lint:ai` 会拦（行数上限、正文标题、命令有效性）。

@AGENTS.md

## Claude Code 专属

- **技能**：团队技能正文在 `.agents/skills/<name>/SKILL.md`；`.claude/skills/` 下只有指向它们的短指针，改技能改 `.agents/` 那份。
- **子目录里的约定**：`src/` 内按 `AGENTS.md` §4 的「任务→入口」表定位，不要凭目录名猜职责。
- **校验顺序**：代码改动 `pnpm run typecheck && pnpm run test`，再 `pnpm run lint`（含 `lint:ai`）；动核心循环、策略、沙箱、工具执行还要跑 `pnpm run eval`；动模型适配 / Provider 协议映射加跑 `pnpm run eval:mock`。
- **绝对不做**：`--no-verify`、注释掉失败检查、改小 tsconfig 严格档位、`as any`、直接推 `master`。
- **提交**：Conventional Commits，squash merge 进 `master`（不是 `main`）。
