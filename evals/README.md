# evals

离线端到端评测。每个用例都在独立临时工作区中调用 CLI，并检查用户可观察的结果，包括退出码、文件变更、审批拒绝和 Git 提交。评测不联网，也不会读取真实 HOME。

```bash
pnpm run eval
```

- `cases/`：用例注册表，一条用例一个文件 `cases/<name>.json`。每条带 `name`（必须与文件名一致）、`category`、`tags`、`prompt`、`steps` 与断言字段；`steps` 是 `--script` 的决策序列，字符串里的 `{{root}}` 会替换成该用例的临时工作区。重复的 `name`、缺字段或 JSON 语法错误会在加载时报错。
- `lib/cases.mjs`：读取并校验 `cases/`，提供按 `category` / `tags` / 关键字筛选。
- `lib/results.mjs`：结果留档与基线对比，两个 runner 共用。
- `run.mjs`：runner。按 `expect` 断言；每个用例额外调用一次 `mod trace <taskId> --json`，把行为摘要（`steps` / `modelCalls` / `toolCalls` / `toolFailures` / `inputTokens` / `outputTokens` / `anomalies` 与 `configFingerprint` / `promptVersion`）写进用例结果的 `behavior`；stdout 输出 JSON 摘要（含 `selection`、`metrics`、`comparison`），stderr 输出人读结果；失败退出码 1。
- `baselines/e2e.json`：端到端评测基线（`version: 2`：每个用例上次是否通过 + `behavior` 行为摘要 + 顶层指标，兼容读取 v1 的布尔条目），随仓库提交。
- `index-baseline.json`：检索基线数据集（20 条查询 + 1 条负控）。每条目标文件都经机器校验包含全部查询词；负控期望 `src/` 零命中，防止检索器虚报。`pnpm run bench:search` 复跑，结果写 `index-baseline-result.json`（本地生成、不入库），口径见 [tech-stack.md §P1](../docs/tech-stack.md#p1)。

## 筛选用例

```bash
node evals/run.mjs --list                     # 只列出 name / category / tags（不需要先构建）
node evals/run.mjs --category=git,edit        # category 命中任意一个即可
node evals/run.mjs --tag=negative             # 必须同时具备列出的全部 tag
node evals/run.mjs --filter=json              # 对 name / category / tags / prompt 做子串匹配
```

`category`：`loop`、`read`、`write`、`edit`、`command`、`permission`、`plan`、`git`、`validation`、`subagent`。`--tag` 与 `--filter`、`--category` 可叠加；筛选用例只影响本次运行，不影响基线维护。

## 结果留档与基线对比

- 每次运行都把完整报告写到 `artifacts/eval-history/<suite>/<ISO 时间戳>.json`，并覆盖同目录 `latest.json`，保留最近 30 份（`artifacts/` 已 gitignore）。
- 默认与 `evals/baselines/<suite>.json` 对比，输出回归（基线通过 → 现在失败）、修复、新增用例、基线已移除用例、行为漂移与顶层指标变化；`--baseline=<file>` 可临时指定别的基线文件（例如从 CI artifact 下载的历史报告）。
- 行为漂移（`behaviorDrift`）：同一用例在通过状态不变的情况下，`steps` / `modelCalls` / `toolCalls` / `toolFailures` / `inputTokens` / `outputTokens` / `anomalies` 任一变化都会列出「行为漂移：`<case>`（字段 旧值 → 新值）」。`configFingerprint` / `promptVersion` 只入基线存档用于归因，不单独算漂移（改 Prompt 必然变）。e2e 顶层指标因此新增 `traceSteps` / `traceToolCalls` / `traceInputTokens` / `anomalyCount`。
- 行为有意变化后更新基线：`node evals/run.mjs --update-baseline`（只允许全量运行；`node evals/mock-llm/run.mjs --update-baseline` 同理，与 `--only` 互斥）。基线只记录通过状态、行为摘要与指标，不含时间戳，diff 稳定。

新增用例时优先断言磁盘结果与退出码，而不是内部实现细节。用例之间必须彼此独立、可重复。

## Mock LLM 端到端（`mock-llm/`）

`pnpm run eval` 走 `--script` 离线回放，不经过 HTTP 与 Provider 协议适配层。`mock-llm/` 用一个本地 HTTP 服务模拟大模型接口，覆盖这段链路：

```bash
pnpm run eval:mock                 # 构建后跑 45 个场景；同样离线、不需要真实 API Key
node evals/mock-llm/run.mjs --only=permission   # dist 已构建时只跑名称匹配的场景
node evals/mock-llm/run.mjs --concurrency=1     # 串行执行（默认并发 4）
node evals/mock-llm/run.mjs --update-baseline   # 全量重跑后更新 evals/baselines/mock-llm.json
```

`mock-llm/run.mjs` 同样接入结果留档与基线对比：报告在原有 `artifacts/eval-mock/report.json` 之外额外留档到 `artifacts/eval-history/mock-llm/`，并与 `evals/baselines/mock-llm.json` 对比回归；`--baseline=<file>` 可指定其他基线。

- `server.mjs`：Mock 大模型服务，同时兼容 OpenAI（`/v1/chat/completions`）与 Anthropic（`/v1/messages`），支持 SSE 流式、非流式、工具调用分片、鉴权校验（错误 Key 返回 401）与 429 限流注入。默认剧本按请求里已有的 assistant 轮次推进：`repo.read_file` → `repo.edit_file` → 最终文本；也可以用 `scenario`（独立运行为 `--scenario <file>`）传入自定义 turn 数组，逐轮返回 `{"tool":"...","input":{...}}` / `{"text":"..."}` / `{"type":"error","status":429,...}`，`{{root}}` 会替换成工作区绝对路径。支持 `routes` 按请求内容分流（子 Agent、上下文摘要等）：`[{ match(body, { assistantTurns }), scenario|turns, sequential? }]`，`sequential: true` 时按服务端计数推进剧本，适合历史被折叠后 assistant 轮次不再单调递增的场景。
- `mcp-stdio-server.mjs`：供 MCP 场景使用的轻量 stdio 对端（`initialize` / `tools/list` / `tools/call`，提供 `echo` 工具返回 `ECHO:<text>`），把收发消息记录到 `MCP_PROBE_FILE`，用于断言真实线协议往返。
- `run.mjs`：runner。逐场景真实执行 `node dist/cli/main.js`，虚拟 Key 只通过环境变量或临时 HOME 的 `~/.mod/credentials.json` 注入，每个场景独立工作区与 HOME；逐场景流式打印彩色进度（✔/✘、耗时、mock 请求数），失败时直接列出断言差异。所有产物（各场景工作区、CLI stdout/stderr、mock 请求日志、MCP 探针日志、`report.json`）统一落在仓库 `artifacts/eval-mock/`（已 gitignore）；加 `--json` 可把报告同时打到 stdout。
- 覆盖范围：前 7 个场景用命令行参数覆盖模型配置；第 8–45 个场景只写临时 `~/.mod/settings.json`（`activeProfile` + `profiles` 等）与 `credentials.json`，验证 mock 档案、`--settings` 分层覆盖、权限规则 `allow` / `deny` / `ask`、`default` / `acceptEdits` / `plan` / `ask` / `dontAsk` / `bypassPermissions`、计划模式与 `tool_search` 延迟工具、命令审批、路径逃逸、bypass-immune、只读工具组（list/search/symbols/definition/impact）、`write_file`、`edit_file`、`test.run`、Git 工具闭环、预算 `maxRounds`、`--max-cost`（`error_max_budget_usd`）、`models test --probe` / `models list` / `config validate` / `trust` / `untrust` 子命令、`--worktree` 隔离、`--resume` / `--continue` 任务恢复、`agent.spawn` 只读子 Agent、上下文压缩（折叠 + LLM 摘要）、项目技能（`.mod/skills`）与延迟激活、MCP stdio 服务（信任指纹放行 / 未信任拒绝）、插件 bundle（`plugin.json` 的技能与 MCP）以及 REPL 非 TTY 优雅退出。
- 不在本层覆盖：进程内 hooks API（无 settings 配置入口）由 `tests/tools/hooks.test.ts` 覆盖；真实 TTY 下的 REPL / TUI 交互由 `tests/cli/cli-repl.test.ts`、`tests/cli/tui.test.ts` 覆盖；Docker 沙箱后端（需要 Docker 守护进程）由 `tests/sandbox/` 的真机开关用例覆盖。
- `demo-scenario.json`：独立运行时的剧本示例（`read_file` → `edit_file` → 最终文本）。

### 配置到本机 `~/.mod/settings.json` 手动使用

把本地 mock 服务登记成模型档案（不改 `activeProfile`，需要时用 `mod models use mock` 切换）：

```json
{
  "profiles": {
    "mock": {
      "provider": "openai-compat",
      "model": "mock-gpt",
      "baseUrl": "http://127.0.0.1:8787/v1",
      "authRequired": true,
      "allowPrivateNetwork": true
    },
    "mock-anthropic": {
      "provider": "anthropic",
      "model": "mock-claude",
      "baseUrl": "http://127.0.0.1:8787",
      "authRequired": true,
      "allowPrivateNetwork": true
    }
  }
}
```

在 `~/.mod/credentials.json` 里给两个档案各写一个虚拟 Key（槽位名即档案 ID，值与 `--key` 一致，默认 `sk-mock-mod-agent-0000`），然后启动服务并指定工作区：

```bash
node evals/mock-llm/server.mjs --port 8787 --workspace <被操作的工作区> --scenario evals/mock-llm/demo-scenario.json
mod models use mock      # 或 mock-anthropic
```

新增场景时在 `run.mjs` 的 `scenarios` 数组里追加一项（`turns` + `settings` + `credentials` + `check`），断言用户可观察结果（退出码、文件、模型实际收到的内容），不要断言内部实现细节。
