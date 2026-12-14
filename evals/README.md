# evals

离线端到端评测。每个用例都在独立临时工作区中调用 CLI，并检查用户可观察的结果，包括退出码、文件变更、审批拒绝和 Git 提交。评测不联网，也不会读取真实 HOME。

```bash
pnpm run eval
```

- `cases.json`：数据集。`steps` 是 `--script` 的决策序列，字符串里的 `{{root}}` 会替换成该用例的临时工作区。
- `run.mjs`：runner。按 `expect` 断言；stdout 输出 JSON 摘要，stderr 输出人读结果；失败退出码 1。
- `index-baseline.json`：检索基线数据集（20 条查询 + 1 条负控）。每条目标文件都经机器校验包含全部查询词；负控期望 `src/` 零命中，防止检索器虚报。`pnpm run bench:search` 复跑，结果写 `index-baseline-result.json`，口径见 [tech-stack.md §P1](../docs/tech-stack.md#p1)。

新增用例时优先断言磁盘结果与退出码，而不是内部实现细节。用例之间必须彼此独立、可重复。
