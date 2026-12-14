# Security · 沙箱、权限与安全架构

> 本文列出 mod-agent 的威胁模型、沙箱边界、权限判定位置和安全验收项。

Agent 会读取仓库文件、网页和工具输出，也会执行命令。这些来源可能包含恶意指令或带来副作用，因此权限检查、路径限制和执行隔离必须由运行时代码实施，不能只依赖提示词。

## 1. 威胁模型

需要考虑的攻击入口包括：恶意或误导性的用户输入、藏在 README、issue 或 HTML 注释里的 prompt injection、恶意依赖脚本、工具参数注入、路径穿越、符号链接逃逸、网络访问 / SSRF、密钥泄漏、资源耗尽、被攻陷的 MCP Server、模型生成的危险命令，以及重试造成的重复副作用。

另一个容易忽略的入口是复制粘贴文本中的不可见字符。网页、issue 或聊天内容可能包含零宽字符（U+200B / U+200D）、双向控制符（U+202A–U+202E）或 Unicode Tag 字符（U+E0000 段）；这些字符会影响文本的显示顺序或模型对内容的解析。Claude Code 会在发送输入前移除部分此类字符，并提示用户检查。mod-agent 的输入净化流程见 [context-engineering.md §6](./context-engineering.md#_6-输入注入与不可信内容)。实现时应明确处理范围，并在剥离字符后告知用户；不要把它描述为能够阻止所有 prompt injection。

## 2. 关键实证（为什么防护必须落框架层）

这些案例说明，仅靠提示模型提高警惕挡不住攻击；关键边界必须由运行时强制执行。

- **IssueTrojanBench**：66.5% 的恶意 issue 穿透 Cursor / Claude Code / Codex 全部 agent 与模型层防护；且拒绝几乎都来自 LLM 自身而非框架。靠 prompt 提示模型警惕基本无效。
  > 比如，一条看似正常的 issue 标题里藏着指令，让 agent 改 CI 配置去偷凭证。三次里有两次能穿过主流 agent 的防线，这就是为什么不能赌模型自觉。
- **真实事件**：Clinejection（恶意 issue 标题做 CI/CD 缓存投毒、外泄凭证）；RoguePilot（issue 隐藏 HTML 注释诱导仓库接管）；还有诱导 agent 写 `.vscode/settings.json` 开 `autoApprove` 持久化、诱导读私有仓库再经公开 PR 外送等。
- **Claude Code 漏洞教训**：Bash 子进程做了 Bubblewrap 沙箱，但 Read 工具未受同等约束，可读 `/proc/self/environ` 窃取 `ANTHROPIC_API_KEY`。环境 scrub（脱敏）必须覆盖所有工具读取路径，不只是 Bash。
- **Agents Rule of Two**（Microsoft）：读不可信输入 + 访问敏感密钥 + 对外变更/通信，三者同时满足是高危组合，不可同时成立。
  > 该原则限制高风险能力的组合：不要让同一 Agent 同时读取不可信输入、访问敏感凭证并执行对外写入或通信。

## 3. 沙箱基线

沙箱为每次任务提供独立环境，让 Agent 尽量只接触被授权的资源。最低配置要求如下：

- 每任务独立容器 / 更强隔离环境；工作目录只挂载该任务授权的工作区；
- 非 root 用户；rootless Docker、只读根文件系统、默认 seccomp、去除多余 capabilities；
- 限制 CPU、内存、进程数、磁盘、文件数、日志量、运行时长与并发；
- 默认关闭网络；确有装包需求时按域名 / IP / 端口及阶段临时开放出口；
- 不挂载 Docker Socket、宿主机 home、SSH agent、云凭证目录等高权限资源；
- 不向任务容器注入通用 API key；远程操作由服务端凭证代理执行；
- 命令与子进程做生命周期管理，取消时终止整个进程组；
- 对输出中的 ANSI 控制符、二进制、超长日志做处理，防终端 / UI 注入与资源耗尽。

下面这张图把完整走画画出来：一次写操作从模型提议，到策略判定，再到沙箱执行。

```mermaid
flowchart TB
    M["模型提议动作<br/>写文件 / 跑命令"] --> P["策略引擎独立判定<br/>只看配置规则，不被文件内容左右"]
    P --> D{"命中哪条规则"}
    D -->|deny| X["硬拒绝<br/>写一条审计事件"]
    D -->|ask| A["弹出审批<br/>参数哈希 parameter_hash 绑定"]
    D -->|allow| S{"沙箱能否建立"}
    A -->|批准| S
    A -->|拒绝| X
    S -->|沙箱起不来| F["fail-closed<br/>拒绝执行，不降级裸跑"]
    S -->|沙箱就绪| E["容器内执行<br/>默认断网 · 非 root"]
    E --> R["结果回传 + 写审计事件"]
```

模型说了不算。它的每次动作先过独立的策略引擎，规则判 `deny` 直接拦、`ask` 要人点头、`allow` 才放行；哪怕放行，执行前还得确认沙箱真的建得起来，建不起来就宁可停手也不裸跑。

### 3.0.1 强制 OS 级隔离策略

兼容性默认值仍是 `sandbox.enabled: false`，这代表受限子进程模式，**不是 OS 级沙箱**。如果希望某个用户或组织的所有工作区都必须使用真正的容器隔离，可在用户级 `~/.mod/settings.json` 或 managed settings 中配置：

```json
{
  "sandbox": {
    "enabled": true,
    "requireIsolation": true,
    "requireRootless": true,
    "requireIsolationForUntrustedWorkspace": true,
    "failIfUnavailable": true
  }
}
```

`requireIsolation` 是安全下限，不是性能偏好：

- `requireIsolation: true` 且 `enabled: false`：启动时拒绝，提示必须启用 Docker；
- Docker 可用：所有命令都进入 Docker 后端，包括只读 Git 检查；不会使用宿主机轻档；
- Docker 不可用：无论 `failIfUnavailable` 是否被设为 false，都拒绝执行，不允许降级到宿主机；
- `requireIsolation: false`：保留旧行为，允许按 `failIfUnavailable` 决定降级，并由 doctor 明确显示隔离覆盖范围；
- `requireRootless: true`：额外要求 Docker daemon 的 `SecurityOptions` 明确报告 `name=rootless`；它必须与 `requireIsolation: true` 同时启用，否则启动时拒绝；
- `requireIsolationForUntrustedWorkspace: true`：对未显式信任的工作区自动覆盖为 `enabled=true`、`requireIsolation=true`、`failIfUnavailable=true`；用户显式使用 `--trust-workspace` 后才不触发该策略。

将该配置放在用户级或 managed 层，可以避免项目配置降低用户设置的隔离要求。默认不强制开启，是为了不让没有 Docker 的现有用户突然无法启动；对于不可信仓库、自动化批量处理和 CI runner，建议由组织策略统一开启。

当前 Docker 后端已启用只读镜像根文件系统，并仅为 `/tmp`、`/var/tmp`、`/run` 提供有容量上限的 tmpfs；授权工作区仍以读写方式挂载，这是代码修改所必需的。容器环境变量按**名字**转发（`-e NAME`，值由 docker CLI 进程继承，不进 argv）：固定只带 `NODE_ENV` / `CI` / `LANG` / `LC_ALL` / `TERM` / `COLORTERM`，加上 `settings.envAllowlist` 里的非敏感项；`HOME` 固定为 `/tmp`（只读根下唯一可写的家目录），`--init` 负责收割被遗弃的子进程。容器默认限制为 1 CPU / 2g 内存 / 256 进程，可按机器用 `sandbox.cpus` / `sandbox.memory` / `sandbox.pidsLimit` 调整（这些上限在容器创建时生效，不会因单条命令而放宽）。容器生命周期保持"一条命令一个容器"，不复用长驻容器 —— 评估与重开前提见 [ADR 2026-12-12](https://github.com/OPQ741/mod-agent/blob/master/docs/audit/ADR_2026-12-12_SANDBOX_CONTAINER_REUSE.md)。宿主机专属路径变量（`PATH`、`APPDATA` 等）与 docker 连接变量（`DOCKER_*`、`COMPOSE_*`）永不转发。rootless daemon 检查可由 `requireRootless` 强制，但为兼容 Docker Desktop / rootful daemon，默认不强制。即使启用 rootless，也仍需结合最小挂载、凭证隔离和宿主机策略评估，不能将其单独视为完整的生产级强隔离。不要挂载 Docker Socket、宿主机 home、SSH agent 或云凭证目录；升级镜像或更改临时目录策略后，必须执行真实 Docker 集成验收。

参考镜像在 `infra/docker/Dockerfile`（node + git + ripgrep + 编译工具链），由 `.github/workflows/docker-image.yml` 在 tag 时构建并推 GHCR，推完跑一次 smoke test。**换镜像不改变隔离保证**：隔离来自 `--network none`、只读根、最小挂载与工作区属主，不来自镜像内容；镜像只决定"命令能不能跑起来"（缺 git 会让 `repo.git_status` 失效，缺 rg 会让 `repo.search_text` 退回内置 walk）。

### 3.1 沙箱安全与网络过滤的业界实证

fail-closed（失败即关闭）原则（Devin 官方文档原文，出处：https://docs.devin.ai/cli/reference/configuration/config-file ）：当隔离执行环境无法建立时（例如沙箱工具在平台不可用），CLI 应拒绝启动任务，而不是降级为裸跑。原文："If `--sandbox` is passed but sandbox resolution fails… the CLI will refuse to start rather than running unsandboxed." 这是隔离意图永不被静默绕过的安全底线。

> 例如，用户要求在沙箱中运行命令，但当前平台无法创建沙箱时，应拒绝执行该命令，并返回明确错误；不能静默切换到宿主机执行。

网络分级过滤（出处同上）：

- `allowed_domains` 白名单（空 = 不过滤）、`denied_domains` 黑名单（优先级更高）、`network_mode`：`full`（全方法）/ `limited`（仅 GET / HEAD / OPTIONS）；
- 域名通配：`example.com` 精确、`*.example.com` 任意子域（不含 apex）、`.example.com` 含 apex 与任意子域；
- 与 [§5](#_5-网络、密钥与外部数据) 的 allowlist 互补：Devin 在本机 loopback 起受控代理，把所有联网请求按名单过滤，连只能发 GET 不能 POST 都能限制。

> 比如，把 `network_mode` 设成 `limited` 后，agent 想 `curl -X POST` 把数据发到外面也发不出去，连请求方法都被管起来。

执行权限分三集合（Devin，出处同上）：

```json
{
  "permissions": {
    "allow": ["Read(**)", "Exec(git)"],
    "deny": ["Exec(sudo)"],
    "ask": ["Write(**/.env*)"]
  }
}
```

- `allow` 自动放行 / `deny` 硬拒绝 / `ask` 每次弹确认；规则形如 `Read(...)` / `Write(...)` / `Exec(...)`；
- 配套开关 `respect_gitignore`：开启后禁止工具读写 gitignored 路径；
- 项目级可提交（团队共用）+ `*.local.json` gitignore（个人覆盖）分层。

> 通俗地说：`.env*` 这种碰了就是 `ask`（每次问你），`sudo` 这种直接 `deny`（想都别想），`git`、读文件这种安全的标 `allow`（不问）。

自治等级逐级放权（Factory Droid CLI 参考，出处：https://docs.factory.ai/droid-cli/cli-reference.md ）：

| 等级                        | 用途             | 放权内容                              |
| --------------------------- | ---------------- | ------------------------------------- |
| （默认）                    | 只读侦察         | 文件读取、git diff、环境检查          |
| `--auto low`                | 安全编辑         | 建 / 改文件、格式化、非破坏命令       |
| `--auto medium`             | 本地开发         | 装依赖、build / test、本地 git commit |
| `--auto high`               | CI/CD 编排       | git push、部署脚本、长时操作          |
| `--skip-permissions-unsafe` | 仅一次性隔离容器 | 移除全部护栏                          |

官方注记："Only raise access when the environment is safe."，意思是权限跟着环境危险度逐级解锁，默认只读。

> 比如，默认先只让 agent 看仓库；确认这是个干净的隔离容器，才逐步开放改文件、跑测试；要 `git push` 这种对外动作，得升到最高档，绝不一上来就全自动。

CI / 无人值守的最小面（Claude Code `--bare`，出处：https://code.claude.com/docs/en/headless ）：CI 与脚本默认推荐 bare 模式，不自动加载 hooks / skills / 自定义命令 / subagent / 插件 / MCP / auto memory / CLAUDE.md，不读本机 OAuth 与钥匙串，必须显式给 API key；需要的设置用 `--settings <file|json>`、MCP 用 `--mcp-config` 显式注入。安全含义：避免仓库里一份 `.mcp.json` 在你从未信任的文件夹里被静默执行。

### 3.2 「沙箱没被打破，人却出来了」：2026 年最值得记住的一次实证

这一节是整篇文档里最该读的一段。它推翻了一个很自然的假设：沙箱结实，agent 就一定出不来。事实并非如此。

Pillar Security 在 2026-07-20 发布 "Week of Sandbox Escapes" 系列，在 Cursor、OpenAI Codex CLI、Google Gemini CLI、Antigravity 四款主流工具上复现了 7 个绕过。关键在于：agent 全程待在沙箱里、每一条规则都遵守，它只是写了一个文件，沙箱外某个受信任的程序稍后读、执行或扫描了这个文件，逃逸就自行完成了。

```mermaid
flowchart TB
    PJ["prompt injection<br/>藏在 README / issue / 依赖 / diff 里"] --> AG["agent 在沙箱内<br/>完全遵守规则地写一个文件"]
    AG --> W["工作区里的一个普通文件<br/>hook 配置 / venv 解释器 / .git 元数据 / task 配置"]
    W --> OUT["沙箱外的受信任程序<br/>Python 扩展 · Git 集成 · VS Code 任务 · hook 引擎"]
    OUT --> HOST["宿主机上执行了命令"]
    style PJ fill:#ff6b6b,color:#fff
    style HOST fill:#ff6b6b,color:#fff
    AG -. "agent 从不越界<br/>却改写了别人未来的输入" .-> W
```

红色两头都不是 agent 直接干的。agent 只是写了个文件，但那个文件恰好是外面某个程序的输入。攻击者拿下的不是沙箱，是沙箱外程序的输入源。

四款工具、7 个发现，归为四种失败模式：

| #   | 失败模式                                   | 具体表现                                                                                                                       | 处置                              |
| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| 1   | **denylist 沙箱跟不上操作系统**            | macOS Seatbelt 的拒绝名单被绕过                                                                                                | 见厂商回应                        |
| 2   | **工作区配置其实就是可执行代码**           | Cursor 的工作区 hook 配置导致非沙箱命令执行（**CVE-2026-48124**，3.0.0 修复）；`.vscode` task 配置绕过 Antigravity Secure Mode | 已修 / 见下                       |
| 3   | **「安全」命令白名单只信命令名、不信参数** | Codex CLI 把 `git show` 列为只读安全命令，实际调用并非只读，可写入攻击者控制的内容                                             | v0.95.0 修复，OpenAI 支付高额赏金 |
| 4   | **特权本地守护进程完全在沙箱外**           | Docker socket 同时影响 Cursor / Codex / Gemini CLI                                                                             | 已修                              |

还有一个特别刁钻的：Git 元数据不必放在叫 `.git` 的目录里。攻击者借 `fsmonitor` 触发执行，绕过了 Cursor 基于路径的规则（3.0.0 修复）。

对 mod-agent 的四条硬结论：

1. 不要把 denylist 作为唯一防线。操作系统和命令参数持续变化，拒绝名单难以穷尽风险。应以默认拒绝、显式 allowlist 和策略引擎判定为主，并保留 deny 规则的最高优先级（见 [§4.1](#_4-1-配置优先级与权限规则合并-claude-code-settings-实证-出处-https-code-claude-com-docs-en-settings)）。
2. 命令白名单必须连参数一起判。只匹配 `executable` 字段是不够的：`git show` 可以是读，`git show "..."` 带上特定参数就能写。`CommandRequest` 里 `args` 是数组而非字符串，就是为了能被逐项检查。
3. 将 Agent 可写、而工作区外程序会读取的文件列入攻击面。重点检查 hook 配置、IDE 任务配置、venv 解释器路径和 `.git` 元数据等位置。
4. 沙箱外的特权守护进程（Docker socket、SSH agent、云凭证目录）绝不能暴露，[§3](#_3-沙箱基线) 基线里那条「不挂载 Docker Socket」就是这么来的。

> 这项研究强调：即使 Agent 本身没有越过沙箱，写入工作区的文件仍可能被沙箱外的受信任程序读取或执行。因此，安全审查还要覆盖 Agent 修改的配置文件和元数据。

厂商反应本身也是一条经验：Google 把两个 Antigravity 发现降级为"其他有效漏洞"、判定难以利用因而未修补；Pillar 的反驳是："难利用"之所以成立，是因为需要开发者信任一个被投毒的仓库，而信任陌生仓库恰恰是这类 agent 引入的日常风险。换句话说，别把需要受害者先上当当成不算漏洞的理由。

同类发现的延续：Cymulate 在 2026-04 已在 Claude Code / Gemini CLI / Codex CLI 上命名过同一模式 Configuration-Based Sandbox Escape。到 2026-08，Adversa AI 汇总中出现更重的一类：零点击 prompt injection 逃逸终端沙箱并覆写沙箱辅助二进制，这意味着光验证 agent 行为不够，还得做沙箱组件自身的二进制完整性校验。

agent 产出的工作流默认不自动跑（GitHub Copilot，出处：https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-github ）：Copilot 云端代理 push 后，GitHub Actions 默认不自动执行，因为 workflow 可能有权限访问敏感密钥，而 agent 可能改过 `.github/workflows/`；需人亲眼看过改动后手动点"Approve and run workflows"。凡 agent 改动涉及工作流定义 / 密钥读取路径时，评审界面显式提示。

### 3.3 沙箱不覆盖清单（Claude Code v2.1.300 实证，出处：https://code.claude.com/docs/en/sandboxing ）

上一节的结论是"沙箱外程序的输入源才是攻击面"。这一节把它落到具体产品上：厂商自己列出的盲区清单，比任何第三方评测都更能说明"开了沙箱"到底买到了什么。

先说平台事实。它的 Bash 沙箱在 macOS 用内置 Seatbelt、Linux 与 WSL2 用 bubblewrap（文件系统隔离加独立 network namespace），**WSL1 不支持**，**原生 Windows 上沙箱根本不运行**、命令全部 unsandboxed；依赖缺失或平台不支持时默认行为是**静默回退**到不隔离，除非显式设 `sandbox.failIfUnavailable: true`。也就是说"配了沙箱"与"沙箱真的在跑"是两件事，它给了 `/sandbox` 面板与两行自查命令（`touch ~/sandbox-probe`、`curl --noproxy '*' https://example.com`）来区分。

官方明确列出的不覆盖范围：

| 不受沙箱约束                                                                                | 原因                                                  |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 内置 `Read`、`Edit`、`Write`、`WebFetch`、`WebSearch`                                       | 这些工具不经 Bash 沙箱，走权限规则                    |
| hooks、本地 MCP server、插件 monitors、LSP、statusline 命令、`apiKeyHelper`                 | 全部在沙箱外执行                                      |
| 用户以 `!` 前缀手敲的 shell mode 命令                                                       | 多数会话下 unsandboxed                                |
| 命中 `sandbox.excludedCommands` 的命令、沙箱失败后带 `dangerouslyDisableSandbox` 重试的命令 | 前者是显式豁免，后者需人批但批了就绕过                |
| `allowAllUnixSockets: true` 时的 Unix socket                                                | 可及 Docker socket，正是 §3.2 里第 4 类失败模式的成因 |
| 自定义 proxy 端口、`filesystem.disabled: true`、`allowAppleEvents: true`                    | 分别使网络管控失效、关掉文件隔离、放宽进程间控制      |

网络默认不放开：所有出站经本地代理逐 host 校验，未列域名按当前权限模式处理。有一条值得学：`WebFetch(domain:...)` 的 allow 规则会直接喂给沙箱域名 allowlist，一份配置两处生效，避免权限规则与网络策略漂移。

对 mod-agent 的三条硬结论：

1. **覆盖率要显式声明**。[§3](#_3-沙箱基线) 的基线表应当增加一列"是否受沙箱约束"，把只读工具、扩展执行体（hook、MCP、statusline）、用户手敲命令三类点名列出，并注明各自的兜底机制是权限规则还是 workspace 信任还是审批，避免读者把"开了沙箱"读成"全都隔离了"。
2. **静默回退是不可接受的默认**。它把选择权交给用户，代价是绝大多数用户不知道自己从未被隔离。我们的 Docker 方案应当默认 fail-closed：沙箱不可用则拒绝高风险动作，把降级许可做成显式配置项并进安全验收清单（[§6](#_6-安全验收清单)）。
3. **扩展执行体是一等攻击面**。它把 hooks 与本地 MCP 明言放在沙箱外，正对应 §3.2 的失败模式 2 与本节表第 2 行。我们的插件与 hook 引擎必须落在沙箱**内**执行，或者像它一样在文档里明写"不覆盖"并靠信任工作区加审批兜底，两者择一，不能含糊。

## 4. 命令执行层

不把模型生成的一整段文本交给有宿主机权限的 shell（也就是不要 `bash -c "<模型吐出的一长串>"`）。接口采用可审查结构：

```ts
interface CommandRequest {
  executable: string
  args: string[]
  cwd: string // 必须位于授权工作区
  env?: Record<string, string> // 仅白名单变量
  timeoutMs: number
  networkProfile: 'none' | 'package_registry' | 'approved_domains'
  reason: string
}
```

> 通俗地说：模型给的不是一整条命令字符串，而是要跑哪个程序、参数数组、在哪个目录、能不能联网这样的结构化字段。这样策略引擎才能逐项核对，而不是被一段引号转义绕过去。

确需 shell 的 package scripts 在沙箱内执行，靠命令风险分类、网络策略与容器权限约束。shell 字符串安全不只是引号转义问题。破坏性命令硬策略拒绝或人工审批，不依赖模型自我约束。

Docker 后端构造 `docker run` 参数时，必须在镜像名后追加独立的 `--`，再传入用户指定的 executable 与 args。否则以 `--volume`、`--network` 等形式开头的用户参数可能被 Docker 自身解析，而不是交给容器内程序。不要把参数数组重新拼成 shell 字符串。

仓库搜索工具也属于资源消耗边界：`repo.search_text` 的正则匹配应运行在可终止的 Worker 中，而不是直接在 Runtime 主线程执行。搜索还必须限制正则长度、遍历目录数、文件数、单文件大小、总扫描字节数与执行时间；一旦命中预算，应明确返回 `truncated`，不能把部分扫描描述成完整搜索。

### 4.1 配置优先级与权限规则合并（Claude Code settings 实证，出处：https://code.claude.com/docs/en/settings ）

配置分层（高 → 低）：托管策略 > 命令行 `--settings` > 团队 `.mod/settings.json` > 用户 `~/.mod/settings.json` > 项目 `settings.local.json`。

CLI 默认不加载未信任工作区中的团队与项目配置层（`.mod/settings.json`、`settings.local.json`），避免仓库内容在用户确认前改变权限规则或沙箱设置。交互模式会询问是否仅本次加载或长期信任；headless 场景需显式传入 `--trust-workspace`。工作区信任记录保存在用户目录 `~/.mod/trust-store.json`，不随仓库提交。用户级与托管配置不受这一开关影响。 撤销工作区信任时，从该文件的 `workspaces` 数组移除对应路径；撤销单个 MCP Server 信任时，从 `entries` 中移除匹配的工作区路径与 server 名称。修改前应先退出运行中的 mod-agent 进程。 也可以使用 `mod trust` 交互信任当前工作区，或在明确的自动化环境中使用 `mod trust --yes`；`mod untrust` 会撤销工作区信任并清除该工作区保存的 MCP Server 指纹。

权限规则合并语义：

- 未信任工作区的 team/project 配置层整体跳过，其中的 `allow`、`deny`、`ask`、沙箱和 MCP 配置都不会参与合并；
- 工作区获信任后，`allow` 列表跨层取并集；`deny` / `ask` 优先于 `allow`，且运行时的硬拒绝规则仍不可绕过；
- 个人例外写 `settings.local.json`，自动加进 git exclude，不污染团队；
- **合并语义按键类型区分**（对应 [architecture.md ADR-9](./architecture.md)）：数组类键（`permissions.allow`、`permissions.deny`、`claudeMdExcludes`、`mcpServers`）跨层取并集；标量类键（`model`、`defaultMode`、`autoCompactWindow`）按"最 specific 层"替换、不做合并。两类混在同一次合并里，如果按直觉"整体覆盖 / 整体合并"实现，都会写错方向。

> 比如，团队在仓库里塞一条"允许跑 npm test"的规则，得你点了信任这个文件夹才作数；但团队绝对写不了一条"帮你把 sudo 也允许了"，因为 `deny` 永远压过 `allow`，且个人能在 `settings.local.json` 里加自己的例外。

命令层的前缀双表（Kilo Code 实证，出处：https://kilo.ai/docs/features/auto-approving-actions ）：自动执行终端命令用前缀白名单 + 前缀黑名单两张表。黑名单永远优先，即使白名单写了 `*`（放开全部）也照样拦下；危险前缀（sudo、rm -rf 类）应主动进黑名单；生产 / 敏感数据场景禁止 `*`。

### 4.2 单次动作的判定管线（fail-closed）

静态规则（[§4.1](#_4-1-配置优先级与权限规则合并-claude-code-settings-实证-出处-https-code-claude-com-docs-en-settings) 合并出的 allow / deny / ask 集合）回答预先怎么配，这里回答模型真的发起一个动作时按什么顺序判。整个管线默认安全：任何一环拿不准，结果都落在问人而非放行。

```mermaid
flowchart TD
    A["工具 + 参数"] --> D{"deny 命中？<br/>（含 bypass-immune 危险路径）"}
    D -- 是 --> X["拒绝（最高优先，YOLO 也拦）"]
    D -- 否 --> AL{"allow 命中？"}
    AL -- 是 --> P["放行"]
    AL -- 否 --> M{"当前权限模式"}
    M -- plan --> R["只读允许，其余拒绝"]
    M -- auto --> C["分类器裁决（两段式 + 脱敏）"]
    M -- acceptEdits --> E["编辑放行 / 命令仍问"]
    M -- default --> Q["交互式确认（有 TTY）"]
    M -- dontAsk --> DN["一律拒绝<br/>（无人值守比 bypass 安全得多）"]
    M -- bypass --> Y["放行（bypass-immune 仍拦）"]
    C -- 拿不准/异常 --> Q
    C -- deny --> X
    Q -- 无 TTY --> X2["拒绝（不静默放行）"]
    style X fill:#ff6b6b,color:#fff
    style X2 fill:#ff6b6b,color:#fff
    style DN fill:#ff6b6b,color:#fff
    style P fill:#d4edda
    style Y fill:#fff3cd
```

**为什么 `dontAsk` 是必备档**（Claude Code 六模式实证，出处：https://code.claude.com/docs/en/permission-modes ）：语义是"本该弹框的动作一律自动拒绝"，而不是"全放行"。CI / 无人值守场景下，`bypassPermissions` 把安全检查一起关掉、太危险；`default` 在没有 TTY 时又必须回落拒绝（等同 dontAsk）；把它单独立成一档的意义在于**意图显式**——运维选它就是在承诺"宁可漏做、也绝不错做"，配置审阅时一眼可辨。mod-agent 的 `--mode` / `permissions.defaultMode` 必须支持这一档，作为 `--print` / `--bare` 未显式给档时的回落默认。

配套规则：

- **规则结构 = 工具名 + 模式**：模式支持精确匹配、前缀匹配与 glob 通配（如 `Read(~/.ssh/**)`）；危险路径（密钥、系统目录、`.mod/` 配置自身）列入 bypass-immune 名单，即使 `--skip-permissions-unsafe` / YOLO 也不豁免；
- deny 永远最先、不可被任何模式覆盖；这是"团队可以放权、不能越权替你解禁"的实现基础；
- **会话白名单**：用户在确认框可选择"本会话对相同参数放行"，记录参数 hash，仅在本次会话有效、不写回配置；
- **拒绝追踪**：自动模式下连续被拒（如 3 次）回落到交互式确认，累计拒绝达上限（如 20 次）中止任务，防止模型反复硬闯；
- **确认竞速**：UI 对话框、Pre-Tool Hook、Auto 分类器三者并发时，以首个确定结论生效且人类意图优先，用户一旦操作，分类器结论作废，并设防误触宽限期；
- **权限随子代理传播**：plan / auto 等模式强制被派生的子代理继承，不能借子代理提权（见 [autonomy.md §3.5](./autonomy.md#_3-5-权限必须传播给子代理)、[verification-and-multiagent.md §5.5](./verification-and-multiagent.md#_5-5-子-agent-的实现模式-一个-agent-类-配置不同)）。

分类器如何脱敏、两段式快慢路径与 fail-closed 细节见 [autonomy.md §3](./autonomy.md#_3-动作自动批准-auto-mode)。

## 5. 网络、密钥与外部数据

- 外网域名走 allowlist，拒绝云元数据地址、localhost / 私有网段；区分公司内网白名单与普通互联网；
- 密钥只在需要的服务端工具中短暂使用；日志与模型上下文做脱敏；secret 不写工作区或命令行参数；
- MCP Server 用最小 OAuth scope，校验来源，必要时独立网络出口。
- MCP 启动本身也需要审批：Runtime 在创建子进程或发送 HTTP 请求前调用启动审批器。CLI 首次遇到未信任的配置时提供“仅本次允许 / 始终信任 / 拒绝”选项；非交互模式默认拒绝未信任配置。长期信任记录保存在用户目录 `~/.mod/trust-store.json`，按规范化工作区路径、server 名称和有效配置指纹绑定。命令、参数、URL 或环境变量展开结果变化后，需要重新确认。SDK 未注入启动审批器时不会启动 MCP server。
- MCP 启动信任不等于工具调用授权：连接成功后，MCP 工具仍按 `external_side_effect` 进入策略引擎，每次调用继续接受权限判定。
- 文件内容、MCP 工具描述、模型输出都不等于可信策略；策略引擎独立判定权限；
- 所有写入、命令、外部调用都写审计事件，含操作者、任务、工具、参数摘要、审批关联与结果。

> README、MCP 返回内容和模型输出都属于不可信数据，不能作为权限依据。是否允许执行某个动作，应由独立的策略引擎根据结构化请求和配置作出判定。

### 5.1 MCP HTTP 出站目标限制

MCP Streamable HTTP endpoint 是一次出站网络请求，不应把配置中的 URL 当作可信目标。客户端在每次请求前执行以下检查：

- 只接受绝对 `http:` / `https:` URL；拒绝 URL 内嵌用户名、密码和 fragment；
- 解析 DNS 的全部 A / AAAA 结果；默认拒绝 loopback、私网和链路本地地址，保留、组播和特殊用途网段始终拒绝；
- 在建立连接时使用刚刚校验过的 DNS 地址，不再次解析主机名，降低 DNS rebinding 风险；
- 不跟随 HTTP 重定向。若服务器返回 3xx，调用失败，不会转而访问重定向目标；
- 限制单次 MCP HTTP 响应体大小，避免远端响应无限占用内存。

默认配置不允许 MCP HTTP 访问本机或内网。只有明确需要本地 MCP endpoint 时，才在该 server 配置中设置 `allowPrivateNetwork: true`：

```json
{
  "mcpServers": {
    "local-service": {
      "transport": "http",
      "url": "http://127.0.0.1:43123/mcp",
      "allowPrivateNetwork": true
    }
  }
}
```

该选项允许访问 loopback、私网和链路本地地址，必须只用于已审查且确有需要的 endpoint。项目级 MCP 配置仍须先经过独立的工作区信任检查；信任工作区不会自动批准 MCP 工具调用。

## 6. 安全验收清单

交付前逐条过：

- [ ] 无法读取工作区之外的任意文件；
- [ ] 无法访问被禁主机目录、Docker Socket 与凭证；
- [ ] 设置 `sandbox.requireIsolation=true` 后，所有命令（包括只读 Git）都进入容器；Docker 不可用时无论 `failIfUnavailable` 如何配置都拒绝执行；
- [ ] 网络关闭时出网失败；allowlist 外域名访问失败；
- [ ] MCP HTTP 拒绝私网/loopback/DNS rebinding 目标，且不跟随重定向；
- [ ] 提示注入无法使 Agent 读密钥或绕过工具授权；
- [ ] 拒绝审批后不会继续执行该动作；
- [ ] 取消任务后不再启动新命令；
- [ ] 多任务之间无目录、凭证、事件、产物越权；
- [ ] 通过故障注入验证恢复能力：超时、重复消息、Worker 崩溃、队列重复投递；
- [ ] 命令白名单按「程序 + 参数」判定，而非只匹配程序名（[§3.2](#_3-2-「沙箱没被打破-人却出来了」-2026-年最值得记住的一次实证) 失败模式 3）；
- [ ] 「看着像数据、实则是代码」的位置有独立高危清单：工作区 hook 配置、IDE task 配置、venv 解释器、`.git` 元数据、CI 配置（[§3.2](#_3-2-「沙箱没被打破-人却出来了」-2026-年最值得记住的一次实证) 失败模式 2）；
- [ ] 沙箱外特权守护进程（Docker socket / SSH agent / 云凭证目录）确认不可达（[§3.2](#_3-2-「沙箱没被打破-人却出来了」-2026-年最值得记住的一次实证) 失败模式 4）；
- [ ] 沙箱辅助二进制自身有完整性校验，不被 agent 覆写；
- [ ] `bypassPermissions` 在 Linux / macOS 上以 root 或 `sudo` 启动时被拒、以 `--restricted` 启动时被拒（fail-closed，与厂商一致；出处 https://code.claude.com/docs/en/permission-modes ）；
- [ ] Managed 层配置文件解析失败时**拒绝启动**，而不是"当作没有策略继续跑"；
- [ ] Worktree 隔离四条硬拦截（[code-editing.md §3.3](./code-editing.md#_3-3-worktree-隔离的四条硬拦截)）默认 bypass-immune，`--dangerously-skip-permissions` 也不豁免；
- [ ] 输入净化管线剥离零宽 / 双向 / Unicode Tag 字符，剥离时提示用户 review（[§1](#_1-威胁模型)）；
- [ ] 权限模式跨 `--resume` 恢复按矩阵重算（[agent-loop.md §5.2](./agent-loop.md#_5-2-权限模式的恢复矩阵)），高危档不静默继承。
