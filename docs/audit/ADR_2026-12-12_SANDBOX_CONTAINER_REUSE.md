# ADR 2026-12-12：不做长驻容器复用（sandbox 每条命令一个容器）

- 状态：已采纳（2026-12-12）
- 基线：`master` 之后的工作区改动（P0–P2 沙箱加固批次）
- 相关：[security.md §3](../security.md)、[architecture.md §4](../architecture.md)、`src/sandbox/index.ts`

## 背景

P2 的候选项之一是"长驻容器复用"：把 `docker run --rm -i <image> <cmd>` 换成一次性创建
`docker run -d --name mod-sbx-warm-<uuid> --init <image> sleep infinity`，之后每条命令改走
`docker exec -w /workspace/<rel> <name> <cmd>`；取消/超时时用 `docker kill` 终止整个容器，
`Runtime.close()` 时统一 `docker rm -f`。

动机是真的：容器冷启动（含 PID 1 init、镜像层挂载）在热镜像上也要几十到几百毫秒，
一个回合里连续跑 `npm test`、`git diff`、`node -e` 时，这部分开销会重复支付。

## 判定

沿用仓库既有三问：**解决的可观测问题是什么？代价是什么？不做的代价是什么？**

### 1. 收益不覆盖主要路径

分层沙箱已经把只读 Git 检查留在宿主（`sandbox/tiered.ts`），真正进容器的只剩
"需要真隔离"的命令。这部分命令本身就以秒计（测试、构建、安装），
复用省下的百毫秒级冷启动在回合总时长里不可观测 —— 没有可测量的目标，就没有优化的锚。

### 2. 代价是安全边界与生命周期复杂度的双重后退

- **容器存活期 = 会话时长**：`-v <workspace>:/workspace:rw` 的挂载不再是"一条命令期间"，
  而是整个会话。任何在容器里跑起来的后台进程（`npm run dev`、`make watch`）都能在
  命令返回后继续持有工作区写权限，直到会话结束。
- **`--pids-limit` / `--memory` 变成"整段会话共享"**：一条命令泄漏的僵尸体或后台任务会
  持续占用下一批命令的配额，失败表现为"越跑越容易 fork 失败"，且难以复现。
- **取消语义失真**：`docker exec` 客户端被杀后远端进程仍活，只能靠 `docker kill` 杀 PID 1
  连带清场；一旦 kill 失败（daemon 抖动）或 CLI 被 SIGKILL，容器就带着 rw 挂载残留，
  需要 `process.once('exit')` 同步清理 —— 这是当前"每条命令 `--rm` + 异常路径 `rm -f`"
  已经解决的问题，复用会把它重新引入。
- **镜像兼容面变窄**：长驻进程需要容器内有 `sleep`（或 `sh`）。distroless / scratch 基础镜像
  （不少团队的安全基线）直接起不来，必须回退到 per-command 模式 —— 两套路径、两套超时语义。

### 3. 不做只损失冷启动

不做的代价是一条命令一次容器创建。它换来的确定性是：
命令结束 = 容器结束（`--rm`）、取消即清场（`rm -f`）、资源上限按命令重置。
这些正是 `tests/sandbox-store.test.ts` 与 `tests/sandbox-docker.integration.test.ts` 当前
在断言的性质。

## 决策

**不实现长驻容器复用**。容器生命周期保持"一条命令一个容器"，失败路径继续 `docker rm -f`。

如果未来冷启动成为真实瓶颈（可观测：同一回合里容器命令的 p50 启动耗时 > 1s，
或单回合容器命令数 > 50），重开此议题的前提是：

1. 有 Docker 真机基准数据（当前开发机无 Docker，无法测量，等于盲改）；
2. 复用实现必须让每条命令的资源配额独立（例如 `docker exec` 前先检查容器内进程数，
   或每条命令仍用独立容器、只复用"镜像预热"）；
3. 残留清理有可验证的兜底（`exit` 钩子 + 下次启动按 `mod-sbx-` 前缀 GC），
   并且有对应的集成用例。

## 影响

- `settings.sandbox` 不新增 `reuseContainers` 键，配置面保持"启用/镜像/资源上限"三项；
- `DockerBackend.exec` 保持单一执行路径，取消/超时清理逻辑不需要分支；
- 沙箱加固批次（P0-1、P1-4、P1-5、P2-11）的测试基线继续有效。
