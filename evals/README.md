# evals

离线端到端评测：每个用例在独立临时工作区里真实调用一次 CLI，断言用户可观察的结果（退出码、文件、审批拒绝、Git 提交），不联网、不读真实 HOME。

```bash
npm run eval
```

- `cases.json`：数据集。`steps` 是 `--script` 的决策序列，字符串里的 `{{root}}` 会替换成该用例的临时工作区。
- `run.mjs`：runner。按 `expect` 断言；stdout 输出 JSON 摘要，stderr 输出人读结果；失败退出码 1。

新增用例时优先断言磁盘结果与退出码，而不是内部实现细节。用例之间必须彼此独立、可重复。
