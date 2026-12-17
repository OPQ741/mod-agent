# 更新日志

本项目所有值得记录的版本变更都写在这里，由 `release-please` 自动维护。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

机制：合入 `master` 的 Conventional Commits 会累积到一条 release PR，评审合入后自动生成版本 tag、GitHub Release 以及本文件里对应的段落。段落标题由 release-please 按 Conventional Commits 分组生成（`### Features`、`### Bug Fixes` 等，英文），维护者不需要手写 changelog，也不需要手工 bump 版本号。

首次发布时 release-please 会在文件顶部写入它自己的 `# Changelog` 头，本段人工说明会被保留在其下方。

## 当前状态

尚未发布任何版本。项目已进入代码阶段（`src/` 下有可运行的 Agent Runtime，`pnpm test` 可在离线环境跑全量用例），但还没有对外发布，因此 `package.json` 与 `.github/.release-please-manifest.json` 的版本基线定为 `0.0.0`。

首个正式版本计划直接发布 **1.0.0**。当前基线 `0.0.0` 叠加 `bump-minor-pre-major` 规则时，第一条 `feat` 只会开出 `v0.1.0`；到发布 1.0.0 时，在合入的提交正文里带一行 `Release-As: 1.0.0` footer（一次性覆盖），release-please 就会直接开出 `v1.0.0` 的 release PR。此后按 Conventional Commits 正常递增。

发布范围目前只到 GitHub Release（tag、Release 说明与本文件），`package.json` 保持 `private: true`，不发布到 npm。将来若要支持 `npm install mod-agent`，需要另行设计 npm 发布流程、权限与供应链安全策略。
