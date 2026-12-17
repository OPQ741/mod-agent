# evals

离线端到端评测。每个用例都在独立临时工作区中调用 CLI，并检查用户可观察的结果，包括退出码、文件变更、审批拒绝和 Git 提交。评测不联网，也不会读取真实 HOME。

```bash
pnpm run eval
```

- `cases.json`：数据集。`steps` 是 `--script` 的决策序列，字符串里的 `{{root}}` 会替换成该用例的临时工作区。
- `run.mjs`：runner。按 `expect` 断言；stdout 输出 JSON 摘要，stderr 输出人读结果；失败退出码 1。
- `index-baseline.json`：检索基线数据集（20 条查询 + 1 条负控）。每条目标文件都经机器校验包含全部查询词；负控期望 `src/` 零命中，防止检索器虚报。`pnpm run bench:search` 复跑，结果写 `index-baseline-result.json`（本地生成、不入库），口径见 [tech-stack.md §P1](../docs/tech-stack.md#p1)。

新增用例时优先断言磁盘结果与退出码，而不是内部实现细节。用例之间必须彼此独立、可重复。

## Mock LLM 端到端（`mock-llm/`）

`pnpm run eval` 走 `--script` 离线回放，不经过 HTTP 与 Provider 协议适配层。`mock-llm/` 用一个本地 HTTP 服务模拟大模型接口，覆盖这段链路：

```bash
pnpm run eval:mock    # 构建后跑 7 个场景；同样离线、不需要真实 API Key
```

- `server.mjs`：Mock 大模型服务，同时兼容 OpenAI（`/v1/chat/completions`）与 Anthropic（`/v1/messages`），支持 SSE 流式、非流式、工具调用分片、鉴权校验（错误 Key 返回 401）与 429 限流注入。按请求里已有的 assistant 轮次推进固定剧本：`repo.read_file` → `repo.edit_file` → 最终文本。可独立启动手动调试：`node evals/mock-llm/server.mjs --port 8787 --workspace <dir> --key <virtual-key>`。
- `run.mjs`：runner。逐场景真实执行 `node dist/cli/main.js`，虚拟 Key 只通过环境变量注入（与仓库安全约定一致，不走命令行参数），每个场景独立临时工作区与 HOME；断言退出码、stdout JSON、工作区文件以及 mock 收到的请求体/请求头。stdout 输出 JSON 摘要，stderr 输出人读结果，失败退出码 1。

新增场景时在 `run.mjs` 的 `scenarios` 数组里追加一项，断言用户可观察结果（退出码、文件、模型实际收到的内容），不要断言内部实现细节。
