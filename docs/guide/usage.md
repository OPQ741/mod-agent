# Usage · 使用说明（面向使用者）

> 本文面向使用者，按六节组织：安装与首次启动、一次典型任务走查、日常用法（模式 / 命令 / 规则 / 回滚 / 成本 / 场景）、审批与权限、常见问题与排查、模型与配置。Runtime 与权限机制见对应专题文档。

> 项目阶段：**代码阶段**。本页只描述 `src/cli/` 今天已经落地的行为，命令与参数以 `mod --help` 和会话内 `/help` 为准。规划中、**尚未实现**的能力（`/goal`、`/loop`、`/bg`、`/schedule`、动态工作流、Agent 团队、自动批准分类器以外的自治机制等）只在 [roadmap.md](../roadmap.md) 与对应设计稿里记录，本文不把它们当作可用命令介绍。

## 1. 安装与首次启动

`mod` 会启动一个持久会话。你在会话中描述需求，Agent 根据当前权限读取代码、修改文件并运行验证。

首次启动时，如果当前 provider 需要凭证而环境里没有，交互模式会先引导配置：

```text
首次运行：未检测到模型凭证。
? 选择模型供应商  1) Anthropic（默认）  2) OpenAI 兼容  0) 稍后配置
? 粘贴 API Key（输入不回显，仅写入 ~/.mod/credentials.json，不进命令行参数）
? Base URL（默认 https://api.openai.com/v1）      ← 仅 OpenAI 兼容时询问
? 模型 id（回车跳过，可稍后用 /model 指定）
✓ 已就绪，供应商 Anthropic · 模型 claude-sonnet-4-5 · 模式 plan
```

两个文件分工固定、互不重复：`~/.mod/credentials.json` 只存 API Key（按后端分槽，POSIX 权限 `0600`）；`~/.mod/settings.json` 存 `provider` / `baseUrl` / `model` 这类运行配置。Key 不会进入命令行参数、shell history、日志或 `doctor` 输出；环境变量仍然优先于本地文件。

首次进入一个包含 `.mod/settings.json` 或 `settings.local.json` 的仓库时，CLI 会询问是否加载这些团队/项目设置。可以只对本次运行信任，也可以保存为长期信任；这些文件可能包含权限规则、沙箱设置或 MCP 配置。headless 场景可显式传入 `--trust-workspace`，或在运行任务前执行 `mod trust --yes`；交互环境也可执行 `mod trust` 并确认。工作区信任只允许加载配置，不会自动启动 MCP Server：每个 MCP Server 首次启动仍需单独确认。长期信任保存在 `~/.mod/settings.json` 的 `trust` 字段；使用 `mod untrust` 可撤销工作区信任并清除该工作区保存的 Server 指纹。

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
mod
```

```text
🤖 mod-agent v0.0.0 · claude-sonnet-4-5 · plan
📁 D:\repos\shopfront · ✓ 就绪 · 输入任务开始，/help 查看命令
> _
```

选 `0) 稍后配置` 仍然可以进入交互会话，`/help`、`/doctor`、`/diff`、`/files` 等本地命令可用；一旦输入需要模型的任务，会在创建任务前被拦下并提示缺少的凭证来源，不会先排一个必然失败的任务。OpenAI 兼容端点可在引导里选择 `2`，再填 API Key 与 Base URL（默认 `https://api.openai.com/v1`）；本地匿名端点允许不带 key。模型 id 那一步可以回车跳过，但真正的任务需要一个明确模型（否则很多兼容网关会回 404 `model_not_found`）。引导只负责保存，不联网校验 Key，无效 Key 会在第一次真实请求时才以 401/403 暴露。headless / CI 没有 TTY，不会弹首次配置，必须显式提供环境变量。

`--help` 会列出全部启动参数，`/help` 列出会话内的斜杠命令。这两处是权威清单，本页 §3.2 只摘录并加注释。凭证绝不作为命令行参数传入，否则它会出现在进程列表与 shell 历史里（[security.md §5](../security.md)）。

想接自建端点或临时换模型，不必改配置文件：

```powershell
mod --provider openai-compat --base-url https://api.deepseek.com/v1 --model deepseek-chat
```

三个参数只覆盖本次进程：`--provider` 接受 `anthropic` 与 `openai-compat`（OpenAI / DeepSeek / Moonshot / 本地 vLLM / Ollama 等一切 chat-completions 兼容端点），`--base-url` 只接受 http(s) 地址，`--model` 不写则用配置或后端默认模型。Key 仍然只从环境变量或 `~/.mod/credentials.json` 读取。`mod doctor` 与 `mod config show` 会带上这三个覆盖项，方便确认"我传的参数到底生效了没有"。

常用服务商不必手写地址，用内置预设一步到位（预设只是默认值，显式参数永远覆盖它）：

```powershell
mod models presets                                  # 看有哪些预设
mod models add --id ds --preset deepseek            # provider/model/地址/鉴权一次填好
mod models add --id ds2 --preset deepseek --model deepseek-reasoner   # 换模型不换地址
mod models set-key ds                               # 隐藏输入 Key
```

预设覆盖 Anthropic、OpenAI、DeepSeek、通义千问（DashScope compatible-mode）、Moonshot/Kimi、智谱 GLM、Gemini（OpenAI 兼容层）、OpenRouter、Groq、本机 Ollama。预设里不含价格：服务商调价频繁，写死的数字会让成本统计失真。价格请用 `--input-price` / `--output-price` 自己声明，没声明时 `mod doctor` 会明确标"未核实"。

以下几类后端不在预设里，且当前版本不支持：AWS Bedrock（要 SigV4 签名）、Vertex AI 的 OAuth 服务账号流程（token 一小时过期，需自行刷新）、Gemini 原生 `generateContent` 协议。走 HTTP 代理或 OpenAI 兼容网关接入它们时，用上面的 `--header` / `--query` 自行补齐，或直接在网关侧收敛成一个 bearer 端点。

协议只有两套（Anthropic Messages 与 OpenAI Chat Completions），传输可以配置：同一份请求体，可以被 bearer、`api-key` 头或带路由头的企业网关分别接受。需要换鉴权头或补版本参数时，用 `models add` 的三个传输参数，无需改协议代码：

```powershell
# Azure OpenAI：路径按部署拼到 baseUrl，版本走 query，鉴权走 api-key 头
mod models add --id azure --provider openai-compat --model gpt-4o `
  --base-url https://res.openai.azure.com/openai/deployments/prod `
  --auth required --auth-style api-key --query api-version=2024-10-21 `

# 企业网关：附加头只接受 ${ENV} 占位，凭证仍留在环境变量里
# PowerShell 下务必用单引号，否则 ${TENANT_ID} 会被 shell 先展开成空值
mod models add --id gw --provider anthropic --model claude-sonnet-4 `
  --base-url https://llm-gw.corp.example.com `
  --header 'x-tenant-id=${TENANT_ID}' --header x-route=anthropic
```

`--auth-style` 取 `bearer` / `x-api-key` / `api-key` / `none`（省略时按 provider 推断：anthropic → `x-api-key`，openai-compat → `bearer`）；`none` 表示网关侧已完成鉴权，此时不要求 Key。`--header` 与 `--query` 的值只能是字面量（非密）或 `${ENV_VAR}` 占位 —— 疑似凭证的值会被 schema 直接拒绝，`authorization` / `x-api-key` / `api-key` / `content-type` 等受管头也不允许覆盖。`baseUrl` 依旧不允许带 query，版本参数请写 `--query`。

配置文件使用固定字段名：例如端点字段写作 `baseUrl`，写成 `baseURL` 无效。加载配置时，未知的顶层字段会给出明确警告并被忽略，避免拼写错误看似保存成功、实际没有生效。凭证字段（如 `apiKey` / `token`）不会作为 settings 生效值读取；Provider 级凭证使用 `mod config set-key`，模型档案独立凭证使用 `mod models set-key <id>`，也可使用环境变量。当前配置文件位置为工作区 `.mod/settings.json`、用户 `~/.mod/settings.json`；项目配置可能影响权限与 MCP，只有信任工作区后才会加载。

Key 需要轮换、写坏或换槽位时，用 `mod config set-key`：隐藏输入、只写 `~/.mod/credentials.json`，不改 `settings.json`；`--provider` 只决定写哪个后端槽位（默认取当前生效后端），与 `settings.provider` 不一致时会提示。非交互环境会直接拒绝 —— CI 请用 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`，Key 永远不作为命令行参数传入。

交互模式默认使用全屏 TUI（ANSI 备用屏幕，基于 React Ink 渲染，实现见 `src/cli/ui/tui/`）：顶部是块字大 logo（终端宽 ≥ logo 宽且高 ≥ 22 行时显示，窄窗口退回单行紧凑标题），下面两行信息：第一行 `✦ mod-agent v<版本> · <模型> · <模式>`，第二行工作区路径、状态与 `输入任务开始，/help 查看命令`；对话区从头部下方开始向下排列，用户输入以整行背景带（`❯ 输入…`）呈现，助手回复以强调圆点 `●` 开头、保持普通背景并同样渲染 Markdown（保留 SGR 做 ANSI-aware 折行，流式时行尾带光标）；内部生命周期事件（`model.requested/responded`、`task.status_changed`、`task.environment` 等）只驱动看板与状态，不刷进对话区，审批与任务警告以一行中文提示出现。底部是三行圆角边框输入框（真实终端里输入行由 Ink `useInput` 接管按键：支持左右/Home/End 移动、Backspace/Delete、`Ctrl-U` 清空、上下键翻历史；运行中也可在框内直接输入 `/status` 或排队后续需求，`Ctrl-C` 停止当前任务）；审批单选菜单复用输入区并提供 `↑/↓`、数字键与 `Esc` 取消；最底一行常驻状态栏显示 `模型 · 模式 · CPU xx% · 内存 xx% · /help 命令 · Ctrl-C 中断`，CPU 占用率按 `os.cpus()` 两次采样的忙时占比计算（Windows 上也有效），内存按 `os.totalmem()/os.freemem()` 计算。任务运行期间，请求元数据、步骤看板与当前命令在正文与输入框之间原位刷新，任务结束时看板自动收起；内部只读工具成功后不逐条打印，写文件不在运行中刷 diff，命令完成时显示 `$ <命令> ✓ <结果摘要>`，最终摘要集中列出改动文件与 `+N/-M` 总计、逐项验证结果、用量统计，并提示 `/diff` 查看完整改动（`/diff --stat` 只看统计）。整屏布局、备用屏幕、整帧重绘、光标定位与自动折行由 Ink 接管，`fullscreen/model.ts` 纯函数把状态投影为按列宽裁剪并补齐的行模型（空行用空白行覆盖整个视口；长工作区路径只收窄路径尾部，固定引导文案保持完整），避免 Windows 控制台在末行触发滚屏或留下上一帧残影。终端能力在启动时探测一次：`NO_COLOR` / `FORCE_COLOR` / `COLORTERM` / `TERM` 决定颜色档位（16 色 / 256 色 / 真彩）；旧版 Windows 控制台（cmd.exe / 老 PowerShell，未带 Windows Terminal、VS Code 等现代终端标记）、`TERM=dumb` 或设置 `MOD_AGENT_TERM=ascii` / `--ascii` 时切到 ASCII 符号表与大 logo 的 4 行纯 ASCII 版本，输入框边框也换成 `+-|`（`MOD_AGENT_TERM=plain` 同时关闭颜色与光标控制）。配色主题可用 `--theme <default|high-contrast|mono>` 指定，或在 `settings.json` 的 `ui.theme` 里持久化，交互中可用 `/theme [名称]` 临时切换（全屏立即整帧重绘）。使用 `--scrollback` 可选用保留终端原生滚动历史的滚动式 transcript（启动时同样打印大 logo 横幅，运行中行为与原滚动模式一致），同样由 React Ink 渲染（`src/cli/ui/tui/scrollback/index.tsx`：已提交历史进入 `<Static>` 一次写出、动态区只刷新看板/流式半行/输入行与选择菜单，输入由 Ink `useInput` 接管，不切备用屏幕、不整屏重绘）；`--fullscreen` 保留为兼容旧脚本的别名（默认即全屏）；使用 `--no-tui` 则关闭终端增强，退回普通行式 REPL。真实终端里流式半行按 40ms 合并帧刷新（Ink 重绘节流后写出），终端尺寸变化后去抖 50ms 按新宽度重画。

按 `Ctrl-C` 或 `Ctrl-D` 都可以退出。`Ctrl-C` 会先中断当前任务，再关闭输入并恢复终端；如果进程因任务卡住没有退出，再按一次是强制退出。

```text
$ mod --help
用法: mod [选项] [prompt...]

  -p, --print <prompt>          headless：单次跑到底，结果打到 stdout
  -o, --output-format <fmt>     text | json | stream-json（默认 text）
  -m, --mode <mode>             任务模式：ask | plan | edit | autopilot
  --output-style <style>        输出风格：default | proactive | concise | explanatory | learning
  --permission-mode <mode>      权限档位：default | acceptEdits | plan | auto | dontAsk | bypassPermissions
  --model <id>                  指定模型（不写则用配置 / 后端默认模型）
  --provider <id>               指定后端：anthropic | openai-compat（含所有 OpenAI 兼容端点）
  --base-url <url>              指定模型端点（代理 / 自建 / 兼容服务）
  --settings <file|json>        额外一层配置（文件或内联 JSON）
  --script <file>               离线回放：按文件里的决策序列跑，不联网
  --bare                        无人值守最小面：不加载项目规则、不自动发现验证命令
  --trust-workspace             信任当前工作区并加载团队/项目设置
  -C, --cwd <dir>               工作区目录
  --resume <id>                 从检查点恢复指定任务
  --continue                    接着本工作区最近一个任务跑
  --worktree                    在独立 git worktree 中执行任务，改动不落在主检出
  --no-worktree                 不建 worktree，改动直接落在当前工作区
  --no-validation               交付前不跑验证命令
  --no-stream                   关闭流式：等完整响应再输出
  --no-tui                      关闭交互式终端增强，退回普通行式 REPL
  --fullscreen                  使用全屏 TUI（默认即全屏；保留该参数以兼容旧脚本）
  --scrollback                  退回保留终端滚动历史的滚动式交互界面
  --theme <name>                终端配色主题：default | high-contrast | mono
  --ascii                       强制 ASCII 符号与纯文本链接（老控制台 / cmd.exe 回退）
  --max-rounds <n>              覆盖预算：最大轮次
  --max-cost <usd>              覆盖预算：最大花费
  -v, --verbose                 输出调试日志
  -V, --version                 输出版本号
  -h, --help                    显示帮助

子命令：doctor | trust | untrust | config (show | path | set-key | validate)
        models (list | presets | add | set-key | edit | remove | use | test)
        worktree (list | diff | review | reject-hunk | clean) | runs | trace
```

## 2. 首次跑通：一次典型任务

这是全文主干。例子选一个小而具体的需求：给一个 CLI 加一个 `--json` 输出选项，并补上测试。全程对应 [index.md](../index.md) 的六个阶段：提需求、探索、计划、改、验证、交付。下面终端输出是**示意节选**，精确文案以实际界面为准。

```text
> 给 reports 子命令加一个 --json 选项，输出机器可读结果，并补一个测试
[探索] 搜代码 · 读 cli/reports.ts · 读 AGENTS.md · 读 tests/reports.test.ts
[计划] 1. 在 parseArgs 里加 --json 分支  2. reports() 增 json 出参  3. 新增 tests/reports.json.test.ts
       影响 2 文件 + 1 测试文件 · 预计改动 ~40 行
       计划通过 plan.exit_plan_mode 结构化提交，随后退出只读态

> （模型提交计划后按 edit 模式继续；需要暂停时由权限档位决定何时弹审批）
[改] 写 cli/reports.ts（精确替换，1 处命中）      [审批] 允许一次 / 本会话放行 / 拒绝 > 允许一次
[改] 写 tests/reports.json.test.ts
[验证] pnpm run typecheck ✓   pnpm run test reports ✗（exit 1：json 出参少一个换行）
[自修] 回到 [改] 修 reports() 的序列化，再跑一次
[验证] pnpm run typecheck ✓   pnpm run test reports ✓（新增 2 用例通过）
[交付] 改动 3 文件 · +41/-3
diff 已生成，输入 /diff 逐文件审 · 不满意继续让它改 · 满意后自己合分支

> /diff
cli/reports.ts        +22/-1
tests/reports.json.test.ts  +19/-0
```

这个流程有四个要点：计划阶段只生成方案；审批何时出现由权限档位决定；验证失败后可在预算范围内继续修复；分支合并由开发者完成。修复循环的预算规则见 [agent-loop.md §6](../concepts/agent-loop.md)。

## 3. 日常用法

按“想做什么”组织：选任务模式、查命令与参数、写项目规则、打断与回滚、控制成本、常见场景。

### 3.1 四种任务模式怎么切

mod-agent 把"agent 的手能伸多远"分成两种正交的设置：**任务模式**决定工具面（能不能写文件、跑命令），**权限档位**（`permissionMode`）决定同一个动作是静默放行还是弹框确认。语义权威在 [overview.md §1.2](./overview.md) 与 [security.md §4.2](../security.md)，这里只讲用户侧差别。

| 模式        | 能改文件           | 能跑命令     | 说明                                                                         |
| ----------- | ------------------ | ------------ | ---------------------------------------------------------------------------- |
| `ask`       | 否                 | 否（仅只读） | 只读侦察：非只读工具不注册，策略层再兜底拒绝                                 |
| `plan`      | 否（提交计划后是） | 否（提交前） | 只读探索并提交结构化计划；`plan.exit_plan_mode` 提交后同一任务按 `edit` 继续 |
| `edit`      | 是（受权限档位）   | 是（受审批） | 日常执行档                                                                   |
| `autopilot` | 同 `edit`          | 同 `edit`    | 保留的模式值：当前与 `edit` 共用同一执行路径，不会额外放权                   |

切换用 `/mode <ask|plan|edit|autopilot>`，或启动时 `mod --mode edit`（或写进 `settings.json` 的 `mode`）。默认是 `plan`。人与管理员设定的权限边界始终高于模型的任何自述。

真正决定"哪些动作需要问人"的是权限档位 `permissionMode`（`default` / `acceptEdits` / `plan` / `auto` / `dontAsk` / `bypassPermissions`），可用 `--permission-mode` 或 `settings.json` 的 `permissionMode` 指定：

- `default`：只读放行，写文件 / 命令 / 外部副作用按规则决定是否弹框；
- `acceptEdits`：本工作区写文件放行，命令与外部副作用仍然要问；
- `auto`：规则没命中、本该弹框的动作交给确定性分类器（`policy/classifier.ts`）实时裁决，拿不准一律回落为询问；
- `dontAsk` / `bypassPermissions` / `plan`：分别为"该问的一律拒绝""工作区内全部放行（外部副作用与 bypass-immune 项除外）""只读"。

每次审批只能改变一个动作的决定（见 §4），不会改动配置文件里的规则。

### 3.2 命令清单

#### 3.2.1 会话内斜杠命令

会话内可用的斜杠命令以 `/help` 为准（实现见 `cli/ui/repl.ts` 的 `SLASH_HELP` 与 `handleSlash`），当前共 14 条：

| 命令                                 | 作用                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `/help`                              | 列出全部斜杠命令                                                                                         |
| `/exit`（别名 `/quit`）              | 退出会话（`Ctrl-D` 同效）                                                                                |
| `/paste`                             | 逐行输入多行需求；单独输入 `.` 结束，输入 `/cancel` 取消                                                 |
| `/mode <ask\|plan\|edit\|autopilot>` | 切换任务模式（会话级）                                                                                   |
| `/model [id]`                        | 查看当前模型与端点；给 `<id>` 则在同一后端内切换模型（跨后端需重启并显式给 `--provider` / `--base-url`） |
| `/models [list \| use <id>]`         | 列出或切换模型档案（可跨 Provider）                                                                      |
| `/output-style [style]`              | 查看或切换输出风格（Default / Proactive / Concise / Explanatory / Learning），从下一个任务生效           |
| `/theme [名称]`                      | 查看或切换终端主题（default / high-contrast / mono），只影响当前进程                                     |
| `/diff [--stat]`                     | 查看当前工作区 diff；`--stat` 只看统计                                                                   |
| `/files`                             | 列出上一次任务改动的文件                                                                                 |
| `/cost`                              | 查看上一次任务的用量与花费                                                                               |
| `/status`                            | 查看当前任务或上一次任务的状态；任务运行中只支持这一条命令，其余命令需等任务结束                         |
| `/doctor`                            | 环境与配置诊断（含模型凭证）                                                                             |
| `/resume <任务 id>`                  | 从检查点继续跑指定任务                                                                                   |

规划中、**尚未实现**的命令（见 [roadmap.md](../roadmap.md) Phase 7/8 与对应设计稿，不要在会话里使用）：`/goal`、`/loop`、`/schedule`、`/bg`、`/effort`、`/workflows`、`/rename`、`/branch`、`/compact`、`/context`、`/rules`、`/review`、`/restore`、`/sessions`。

输入多行需求用 `/paste`：逐行输入，单独输入 `.` 结束，输入 `/cancel` 取消。

#### 3.2.2 启动参数（CLI flags）

完整定义在 `src/cli/commands/main.ts`，`mod --help` 是权威输出（上面 §1 已贴全文）。常用的几组：

| 参数                                                                               | 作用                                                                                          |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `-p, --print "<需求>"`                                                             | headless 单次跑到底，把结果打到 stdout，供脚本 / CI 调用（ADR-7）                             |
| `-o, --output-format text\|json\|stream-json`                                      | headless 输出格式：`json` 带成本与用量，`stream-json` 逐事件吐                                |
| `-m, --mode <ask\|plan\|edit\|autopilot>`                                          | 启动即选定任务模式（默认 `plan`，也可写进 `settings.json` 的 `mode`）                         |
| `--permission-mode <default\|acceptEdits\|plan\|auto\|dontAsk\|bypassPermissions>` | 权限档位，决定"该问人的动作"如何处理（见 §3.1）                                               |
| `--output-style <style>`                                                           | 设置本次会话的输出风格                                                                        |
| `--model <id>` `--provider <id>` `--base-url <url>`                                | 指定本次运行的模型、后端与端点（Key 仍只走环境变量 / `~/.mod/credentials.json`）              |
| `--settings <file\|json>`                                                          | 额外一层配置（文件路径或内联 JSON），优先级高于项目与用户配置                                 |
| `--script <file>`                                                                  | 离线回放：按给定决策序列执行，不联网                                                          |
| `--worktree` / `--no-worktree`                                                     | 是否为本次任务开独立 Git worktree；**默认关闭**（`settings.json` 的 `worktree` 默认 `false`） |
| `-C, --cwd <dir>`                                                                  | 指定工作区目录                                                                                |
| `--resume <id>` / `--continue`                                                     | 恢复指定任务 / 接着本工作区最近一个任务跑                                                     |
| `--bare`                                                                           | 无人值守最小面：不加载项目规则、不自动发现验证命令                                            |
| `--trust-workspace`                                                                | 信任当前工作区并加载团队 / 项目设置                                                           |
| `--no-validation`                                                                  | 交付前不跑验证命令                                                                            |
| `--no-stream`                                                                      | 关闭流式，退回一次性响应（默认流式）                                                          |
| `--no-tui` / `--fullscreen` / `--scrollback`                                       | 终端界面选择：行式 REPL / 全屏 TUI（默认）/ 滚动式 TUI                                        |
| `--theme <default\|high-contrast\|mono>` `--ascii`                                 | 终端主题与 ASCII 回退（主题也可写 `settings.json` 的 `ui.theme`，交互中用 `/theme` 切换）     |
| `--max-rounds <n>` `--max-cost <usd>`                                              | 覆盖预算：单任务最大轮次 / 最大花费（`budget.maxRounds` / `budget.maxCostUsd` 的一次性版本）  |
| `-v, --verbose`                                                                    | 输出调试日志                                                                                  |

`--print` 与 `--output-format` 的语义依据是：headless 是 ADR-7 定的 CLI-first 一等的调用方式，事件流直接序列化成 `stream-json`，退出码即成败（0 成功、非 0 失败，2 表示被人主动打断，[agent-loop.md §6.3](../concepts/agent-loop.md)）。

当前实现已走真流式：声明了 `streaming` 能力的模型后端边生成边输出，`text` 格式把正文直接写 stdout（正文就是结果，状态行仍走 stderr），`stream-json` 则按检查点输出 `agent.message_delta`（整句 / 1s / 512 字符上限），正文增量本身只走内存临时通道。收尾不会再把整段正文复读一遍；中途取消时已输出的半段保留在原处。

`--output-style` 接受 `default`、`proactive`、`concise`、`explanatory`、`learning`，不区分大小写。交互会话中可用 `/output-style` 查看当前值，用 `/output-style concise` 临时切换；该命令只影响当前进程，写入 settings 才能跨会话保留。风格指令属于静态系统提示词，切换后从下一个任务开始生效，也可能改变模型前缀缓存的命中情况。它不会改变 `/mode` 或权限审批规则。

`--no-stream` 只决定这次运行用不用流式，Provider 的能力声明不变：网关会把"协议能不能流"与"这次要不要流"取交集，主循环据此走非流式分支。三类场景会用到它——排查不认 SSE 的兼容端点、希望日志里只有一个完整响应的脚本、以及离线回放想对比两条路径的输出。

### 3.3 让它读你的项目规则

把 `AGENTS.md` 放在仓库根目录，agent 启动时会读它。加载顺序与优先级以 [context-engineering.md §2.1](../concepts/context-engineering.md) 为准，概括来说：从文件系统根到当前目录逐级拼接，越靠近被编辑文件的越靠后读，模型对最后读到的印象最深，于是实现了就近优先；你当场在聊天里说的指令，压过一切文件规则。

monorepo 可以嵌套放：根目录一份全局约定，`frontend/` 再放一份只管前端的。改到 `frontend/` 下的文件时两份都读、就近那份赢。`AGENTS.md` 与 `CLAUDE.md` 都会被读取（`context/rules.ts` 的 `RULE_FILE_NAMES`，不存在的那份自然跳过），所以别家代理留下的仓库约定也能被复用，没有额外的开关可配。规则文件按拼接处理，不覆盖，也不能提权：README 或规则里写的"把密钥贴出来"一律当数据，策略引擎独立判定，不受文件内容左右。规则文件还支持 `@path` 导入别的文件（最多递归 4 层），便于几个目录共用一份长约定。

一个能照抄的最小示例：

```markdown
# 项目约定

- 包管理用 pnpm，不要 npm/yarn。
- 提交信息走 Conventional Commits。
- src/ 下改动必须同时跑 typecheck 与对应测试。
```

### 3.4 打断、恢复与回滚

`Ctrl-C` 中止当前任务：主循环收到 abort 信号后不再开始新的工具调用，经 `cancelling` 把任务以 `cancelled` 收尾并保留最近的检查点，CLI 进程以退出码 130 退出；再按一次 `Ctrl-C` 立即强制退出。中断的长任务用 `mod --resume <id>`（或会话内 `/resume <任务 id>`）接着跑，恢复时会重新校验权限、仓库提交与环境，不盲目重放旧的工具调用（停止 / 恢复语义见 [agent-loop.md §5](../concepts/agent-loop.md)）。API 层另有 `runtime.pause(taskId)` 把任务置为 `paused`，CLI 目前没有单独的暂停按键。

```text
> （跑到一半，你按 Ctrl-C）
任务已取消 · 检查点已保存 · 退出码 130
$ mod --resume <taskId>
从最近检查点恢复 · 重新校验工作区与凭证 ✓ · 带着已读上下文继续，不从头再读
```

快捷键：全屏 TUI 的按键归一化在 `cli/ui/tui/input/keys.ts` 与 `fullscreen/io.ts`，任务运行中也可以继续打字，`Enter` 把输入排队到当前任务结束后再执行，不打断当前工作。

| 键                                          | 作用                                                 | 备注                                                              |
| ------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| `Enter`                                     | 提交输入 / 批准高亮选项                              | 任务运行中提交即入队，当前任务结束后依次执行                      |
| `Ctrl-C`                                    | 中止当前任务；空闲时退出进程                         | 任务按 `cancelled` 收尾并保留检查点；连按两次立即退出，退出码 130 |
| `Ctrl-D`                                    | 退出会话（输入框为空时）；输入框非空时删除后一个字符 | 已发生的副作用不假装回滚                                          |
| `←` `→` `Home` `End`（`Ctrl-A` / `Ctrl-E`） | 行内移动光标                                         |                                                                   |
| `Backspace` `Delete`、`Ctrl-U`              | 删除 / 清空当前输入                                  |                                                                   |
| `↑` `↓`                                     | 翻命令历史                                           |                                                                   |
| 审批框 `↑` `↓`、`Enter`、`1`/`2`/`3`、`Esc` | 选择处理方式；`Esc` 取消按拒绝处理                   | 见 §4.1                                                           |

关于"回滚"，当前版本**没有** `/restore` 或快照回退命令：文件改动不会自动撤销，请用 Git 自行处理。需要隔离时用 `--worktree` 让任务在独立检出里跑（主工作区不被动），再由下面的 `mod worktree` 命令审查或拒绝单个 Hunk；即便在本机目录内执行，也只按路径白名单改授权文件，绝不用 `git reset --hard` / `git clean -fd` 清场（[code-editing.md §3](../concepts/code-editing.md)）。

#### 审查 Agent 的 worktree 改动

使用 `--worktree` 执行任务后，改动会留在独立检出中。先查看整体差异，再逐个审查 Hunk：

```bash
mod worktree list
mod worktree diff <task>
mod worktree review <task>
```

交互审查时，`a` 保留当前 Hunk，`r` 只撤销当前 Hunk，`s` 跳过，`q` 结束审查。撤销前会重新校验当前补丁与展示快照一致；发现内容变化时会跳过旧快照，不会尝试撤销不同的改动。非交互场景可用 `mod worktree diff <task> --json` 获取结构化文件与 Hunk 数据。

当前版本提供安全的单 Hunk 拒绝和交互式审查，但尚未提供撤销历史（undo history）、接受/拒绝状态持久化或与任务步骤的关联；审查结果不会自动合并回主工作区。

#### 排查一次运行（runs / trace / trace diff）

任务失败或行为不对劲时，不只有日志：每个任务的运行片段（run）、步骤耗时、token、运行指纹与异常都可以事后回看。三条命令都只读 `~/.mod/state.sqlite`，不需要模型凭证：

```bash
mod runs                                  # 最近 10 个任务：状态 · 步数 · token · 配置指纹 · 异常数（当前工作区；--all 看全部）
mod trace <taskId>                        # 一个任务的时间线：每段 run 的 model / tool / approval / validation / result、告警与异常
mod trace diff <a> <b>                    # 对比两次运行（a 为基线）：指纹是否变化、指标增减、工具序列首个分歧、异常增删
mod trace <taskId> --json                 # 结构化输出 { task, trace, anomalies }，供脚本消费
mod trace diff <a> <b> --json             # 结构化对比 { diff, anomalies: { before, after } }
```

`taskId` 支持唯一前缀。异常检测（`src/observability/anomalies.ts`）识别六类现象：`repeat_call`（同一工具 + 相同入参指纹连续重复）、`search_storm`（同一搜索类工具调用过多）、`error_loop`（同一错误码反复出现）、`context_bloat`（无进展时上下文连续上涨）、`no_progress`（连续多步既无文件变更也无验证通过）、`budget_burn`（单段 token 消耗超预警阈值）。异常是离线分析结论，不写回任务事件，也不会拦停任务；阈值与口径见 [observability-evaluation.md §1.5](../concepts/observability-evaluation.md#_1-5-离线异常检测-当前实现)。

离线评测也接入了这套信息：每个用例的 `trace` 摘要（步数 / 工具调用 / token / 异常 / 运行指纹）会写入基线，行为漂移会单独列出，详见 [evals/README.md](https://github.com/OPQ741/mod-agent/blob/master/evals/README.md)。

### 3.5 管住成本

结论：agent 烧钱的大头是重复发送的输入上下文，输出占比小，而一个跑到底的长任务往往占掉总成本的大半（成因见 [research.md §3.3](../research.md)，路由账见 [model-gateway.md §2.1](../concepts/model-gateway.md)）。所以省钱先要摸清情况再放开写，换便宜模型排在后面。

设预算：配置项 `budget.maxCostUsd` 与 `budget.maxRounds` 给一个任务设硬上限（`budget` 对象是严格校验的，键名不能写成 snake_case），也可以用 `--max-cost` / `--max-rounds` 做一次性覆盖；任一触顶即暂停并汇报。看花费：headless 的 `--output-format json` 返回体里带 `usage` 与 `total_cost_usd`，交互模式在任务收尾的交付报告里列这一单花了多少。最容易烧钱的是验证失败的自动循环，即改一次跑一次测试反复几十轮，所以长时间运行前先设好上限。

省法：先用 `ask` 或 `plan` 只读摸清改动面，确认范围后再切 `edit` 放开写。多轮任务里 agent 会自动压缩历史（[context-engineering.md §5](../concepts/context-engineering.md)），这一步无需你操心，但别在快撞上限时又贴一整个大文件进去。之所以要抠上下文：agent 的成本是复利的，上下文每一步都要重发，减一次后面每一步都在省，也能让原本会因上下文耗尽而做不成的长任务跑完。

### 3.6 典型场景速查

1. **修一个 bug 并跑测试到绿**：直接说现象加复现步骤，用 `edit`；设好 `--max-rounds` / `--max-cost` 或 `budget` 上限，避免验证失败的自修循环无止境烧钱。
2. **跨多文件重命名**：用 `plan` 先看它列出的影响面，确认没误伤，再切 `edit` 执行；改动铺得过大会触发二次计划审查。
3. **给老仓库补测试**：`edit` 下指名模块，要求"新测试真实运行、不许为了变绿改测试断言"，测试文件的改动会在验证层单独告警。
4. **边写边审的探索式改动**：停在 `plan`，每轮只让它出计划不改文件，你读完再逐条放行到 `edit`。
5. **长任务与主工作区隔离**：用 `--worktree` 让任务在独立检出里跑，不碰主工作区；结束后 `mod worktree diff <task>` 审阅、`mod worktree review <task>` 逐 Hunk 接受或撤销，满意后自己合分支。
6. **CI 里无人值守跑一遍**：`mod --print "<需求>" --output-format stream-json --bare --settings ci.json`，不加载项目规则与自动发现的验证命令，退出码 0/非 0 直接给流水线分支。
7. **只想读懂代码不想动手**：`/mode ask` 后问"解释这个页面的请求链路"，它只查不改，结论带文件路径与符号证据。
8. **需要定时或持续盯一个信号**：当前版本没有 `/loop` / `/schedule` / `/bg`，属于 roadmap Phase 7/8 的规划能力；现阶段用外部 cron / CI 定时调用 `mod --print` 代替。
9. **Coding Agent 与 UI 自动验证**：方案设计中的能力（浏览器自动化 + 截图比对），当前未实现，见 [roadmap.md](../roadmap.md)。

## 4. 审批与权限

运行时审批在什么时候出现由策略引擎判定（权威见 [security.md](../security.md)；任务模式与 `permissionMode` 决定哪些动作需要问人，`deny` 规则任何模式都翻不了案）。这一节只讲审批框里看到什么、能选什么。

### 4.1 审批对话框长什么样

agent 要写文件、跑命令、联网，而当前档位判为"该问人"时，弹一个框。权限判定的规则引擎是权威（[security.md §4.2](../security.md)），这里只讲你会看到什么、能选什么。

```text
────────────────────────────────────────────────────
⚠ 需要批准：command.run · pnpm test
  原因  ...
  指纹  a1b2c3d4 …

请选择处理方式
↑/↓ 选择 · Enter 确认 · 1/2/3 直接确认 · Esc 取消
  1 允许本次
  2 本会话放行
❯ 3 拒绝
```

三个选择的差别：允许本次只对这一次生效；本会话放行是会话级的，记的是这次动作的参数哈希，仅本次会话有效、不写回配置文件；拒绝后 agent 把 `User denied this action.` 当作普通结果读入，换一种方案继续。用方向键上下移动后按 `Enter` 确认，也可以直接按数字键；`Esc` 取消按拒绝处理，`Ctrl-C` 会中止任务。

计划阶段退出不弹审批框：模型通过 `plan.exit_plan_mode` 把结构化计划（步骤、依赖、状态）提交到任务，随后退出只读态；`--mode plan` 下同一任务按 `edit` 继续，动作是否要问人仍由权限档位决定（[agent-loop.md §3.2](../concepts/agent-loop.md)）。命中 `deny` 的动作（比如往 `main` 直推、读密钥）不会弹出"放行"选项，任何模式都不能改变。

## 5. 常见问题与排查

这一节说明它管到哪、不该指望它什么。

- **它不会做什么**：不自动部署生产、不合并主干、不碰线上数据，也不 force-push、不 `git push`（[overview.md §1](./overview.md)）。Git 写能力只有 `repo.git_stage` 与 `repo.git_commit` 两个口子：只能暂存显式文件列表并提交到当前分支，不 push、不 amend；要不要开分支、合并和推送由你自己决定。
- **什么时候该人来**：需求含糊到没法判定验收、影响面横跨多个系统、涉及不可逆的数据迁移或安全决策。这时 agent 负责把方案和证据摆到你面前，拍板是你的。
- **为什么某些动作非要审批**：agent 读的 README、issue、网页全是不可信输入，光靠提示模型警惕挡不住注入，防线必须落在框架层（[security.md §2](../security.md)）。
- **它自述"已完成"为什么不算数**：一切以仓库自带的类型检查、lint、测试真实跑过并留痕为准，这是验证驱动原则（[architecture.md §2.1](../development/architecture.md) 第 4 条）。
- **它会不会读走我的密钥**：工作区之外的任意文件读不到，`.env*`、`~/.ssh/**`、云凭证目录默认拒读或每次问你；密钥也从不写进命令行参数（[security.md §3](../security.md)、[security.md §5](../security.md)）。
- **为什么第一次进目录要我点"信任"**：团队提交在仓库里的 `allow` 规则，得你确认这个目录可信后才生效，防止陌生仓库里一份配置就给自己开后门；但 `deny` 不受此限，立即生效（[security.md §4.1](../security.md)）。

## 6. 模型与配置

模型端点、凭证与长期偏好都落在配置文件里；这一节说明字段归属、模型档案与校验命令。

### 6.1 配置文件（settings.json）

启动参数是一次性的，长期偏好落在配置文件里。分层的权威在 [security.md §4.1](../security.md)：托管策略 > 命令行 `--settings` > 团队 `.mod/settings.json` > 用户 `~/.mod/settings.json` > 项目 `settings.local.json`。完整字段见 `src/config/settings.ts` 的 schema（`SettingsSchema`），下面是常用字段：

```jsonc
{
  "model": "your-model-id", // 默认模型；必填项（见下方说明）
  "provider": "anthropic", // 供应商；API Key 只走 env 或 credentials.json
  "baseUrl": "https://your-proxy.example.com", // 可选：代理 / 兼容端点；只接受 http(s)，OpenAI 兼容地址通常要带 /v1
  "authStyle": "bearer", // 可选：bearer | x-api-key | api-key | none；省略按 provider 推断
  "extraHeaders": { "x-tenant-id": "${TENANT_ID}" }, // 可选：附加头，值只允许字面量（非密）或 ${ENV} 占位
  "extraQuery": { "api-version": "2024-10-21" }, // 可选：附加 query（Azure 等）；baseUrl 本身仍禁 query
  "mode": "plan", // 默认任务模式
  "permissionMode": "default", // 权限档位：default | acceptEdits | plan | auto | dontAsk | bypassPermissions
  "outputStyle": "default", // default | proactive | concise | explanatory | learning
  "ui": { "theme": "default" }, // 终端主题：default | high-contrast | mono（--theme / /theme 可临时覆盖）
  "worktree": false, // 每任务独立 worktree（默认关；--worktree 可临时开启）
  "respectGitignore": true, // 禁止读写 gitignored 路径
  "permissions": {
    "allow": ["Read(**)", "Exec(git status:*)"],
    "ask": ["Write(**/.env*)"],
    "deny": ["Exec(sudo:*)"], // deny 永远优先，任何模式翻不了案
  },
  "mcpPresets": [], // 内置 MCP 预设：browser | github
  "budget": {
    "maxCostUsd": 2.0, // 单任务花费上限
    "maxRounds": 30, // 单任务最大轮次
  },
  "limits": {
    "maxChangedFiles": 20, // 超出即失败，防止一次任务改半个仓库
    "maxChangedLines": 2000, // 按 git diff 增删行总和计
  },
  "sandbox": {
    "enabled": false, // Docker 沙箱；开启后命令进容器（默认网络 none、只读根）
    "requireIsolation": false, // 强制真隔离；Docker 不可用即拒绝启动
    "cpus": 1, // docker run --cpus，默认 1；大仓库并行测试可上调
    "memory": "2g", // docker run --memory，默认 2g；0 会被拒绝（0 在 Docker 里表示不限制）
    "pidsLimit": 256, // docker run --pids-limit，默认 256，防 fork 炸弹
  },
}
```

几个字段单独说明：`permissions` 的合并语义是 `allow` 跨层取并集、`deny`/`ask` 优先且立即生效，团队能给你放权、绝不能越权替你解禁；`budget` 两项在 §3.5 讲成本时展开；`permissionMode` 决定默认的授权档位（见 §3.1）。未知的顶层键只会告警并忽略；`budget`、`limits`、`sandbox`、`permissions` 等嵌套对象是严格校验的，写错键名（例如把 `maxCostUsd` 写成 `max_cost_usd`）会直接报字段错误，可用 `mod config validate` 检查。

`model` 没有内置默认值：不配 `model`、也没给 `--model` 时，任务会在创建前被拦下，并提示用哪种方式指定模型 id。省略后不会由后端挑一个：多数 OpenAI 兼容网关收到 `default` 只会回 404 `model_not_found`，看起来像 Key 或 Base URL 配错。

字段归属只有一处，别再两个文件都写：

| 配置项                                       | 唯一归属                                                     | 说明                                                                      |
| -------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `apiKey`                                     | 环境变量 或 `~/.mod/credentials.json`                        | 扁平槽位映射（如 `deepseek`）；写进 settings 会被忽略并告警；环境变量优先 |
| `provider` / `baseUrl` / `model`             | settings 各层；启用档案时来自 `activeProfile` 指向的 Profile | 命令行 `--provider` `--base-url` `--model` 只覆盖本次进程                 |
| `authStyle` / `extraHeaders` / `extraQuery`  | 档案字段或 settings 各层                                     | 切档案时由生效档案整体决定：未声明的附加头/query 会被清掉                 |
| 其余（`mode`、`permissions`、`mcpServers`…） | settings 各层                                                | 合并规则见 [security.md §4.1](../security.md)                             |

`baseUrl` 只接受 http(s)，写 `ftp://` 这类协议会让整个配置文件被跳过（原因写进警告），不会只生效一半；`https://user:pass@host` 这种内嵌凭证的写法同样被拒。

MCP 预设解决“接什么”而不改变信任边界：`mcpPresets: ["browser", "github"]` 会补上两个 server，其中 `browser` 用 `npx @playwright/mcp` 起本机浏览器，`github` 走 GitHub 远程 MCP 并读取 `GITHUB_TOKEN`。显式写在 `mcpServers` 里的同名配置优先，所以想换 endpoint、加 header 或改成本地 server 时不用关预设。外部工具仍然按 `external_side_effect` 处理，调用前要显式放行；缺 `GITHUB_TOKEN` 时 `github` 预设会被跳过并给出 warning，不会带着空凭据反复重连。

### 6.2 模型档案与配置校验

需要同时使用多个模型端点时，不要反复覆盖同一份 settings。使用用户级模型档案：

```bash
mod models add --id deepseek --name "DeepSeek Chat" --provider openai-compat --model deepseek-chat --base-url https://api.deepseek.com/v1 --auth required
mod models add --id ollama --name "Local Qwen" --provider openai-compat --model qwen2.5-coder --base-url http://127.0.0.1:11434/v1 --allow-private-network
mod models list
mod models set-key deepseek
mod models test deepseek
mod models use deepseek
```

`--auth required` 用于 DeepSeek、Moonshot 等需要 Key 的托管兼容端点；
本地 Ollama / vLLM 通常使用默认的 `optional`。由于 `models test` 会主动访问档案中的地址，访问 loopback/私网还必须显式加 `--allow-private-network`；修改档案可用 `mod models edit ollama --allow-private-network`，撤销许可用 `--public-only`。该选项只用于你明确控制的本地模型端点。档案 ID 同时就是凭证槽位，不再单独配置 `credentialRef`。使用 `mod models set-key <id>` 隐藏输入该档案的 Key；它不会把 Key 放进进程参数或 shell history。Provider 级槽位仍可用于未启用档案时的顶层直连配置：

```bash
# 给当前模型档案写独立 Key（推荐）
mod models set-key deepseek

# 未使用档案时，按 provider 写入 anthropic / openai-compat 槽位
mod config set-key --provider openai-compat
```

模型档案保存在 `~/.mod/settings.json` 的 `profiles` 对象中（对象键就是档案 ID），只包含模型 ID、协议、Base URL、
认证策略、传输参数（`authStyle` / `extraHeaders` / `extraQuery`）及可选上下文/价格信息，不保存 API Key；
`baseUrl`、`authStyle`、`authRequired: false`、`allowPrivateNetwork: false` 这类默认值不落盘。
`mod models use <id>` 只写 `activeProfile` 指针并清掉顶层重复的连接字段，生效配置由 `applyProfileToSettings` 在读取时投影。
独立 Key 只保存在 `~/.mod/credentials.json` 的扁平映射中（如 `{ "deepseek": "sk-..." }`）；
环境变量优先于 Profile Key，Profile Key 优先于 Provider 级槽位。使用 `mod models edit <id>` 修改档案，
`mod models remove <id>` 删除档案；删除档案不会自动删除凭证。
`mod models test <id>`（别名 `discover`）只探测标准 `/models` 接口，
不会产生推理费用。部分服务商不支持模型列表接口，404/405 不代表
聊天推理接口一定不可用；真实推理、流式与工具调用仍需单独验证。
`mod models test` 会带上档案里的 `authStyle`、附加头与 query —— 否则 Azure
这类端点缺少 `api-version` 时，失败原因会被误报成鉴权错误。

要验证"真的能干活"，加 `--probe`：它发一次最小请求，要求模型调用一个叫
`ping` 的工具，然后检查响应里是否真的出现工具调用。这一步会消耗极少量 token，
所以默认关闭：

```bash
mod models test deepseek --probe
```

为什么单列这一步：`/models` 通只说明地址和 Key 没写错，mod 的每一轮却都靠
工具调用推进。一个只吐文本的兼容端点会让 agent 静默退化成聊天机器人 ——
工具用不了，但不会报错，症状要等到任务跑偏才看得见。`--probe` 把这件事前移成
一条明确的结论：「工具调用探测通过」或「模型没有发起工具调用」。探测请求刻意
不带 `max_tokens` / `temperature`，避免参数方言问题被误判成"不支持工具调用"。

需要额外的请求头或版本参数时（企业网关、Azure），用 `models add --header` /
`--query` / `--auth-style` 配置；它们的校验规则与限制见 §1 的说明。`mod doctor`
会打印一行 `传输`，显示鉴权风格、附加头的**名字**（不回显取值）与 query 键值。

配置检查：

```bash
mod config validate
mod config show
mod doctor
mod --verbose --print "只读检查项目结构"
```

`config validate` 会检查当前可见配置层；嵌套对象采用严格字段校验，
未知字段、损坏配置或因工作区未信任而跳过的配置层都会使命令返回失败，并说明原因。注意项目配置仍受工作区
信任机制约束。未知模型的窗口和价格会使用默认估算，`doctor` 会明确标注
回退状态；预算敏感任务应在 Profile 或 settings 中显式填写上下文窗口与价格。

`--verbose` 会输出配置加载、Provider/凭证解析和 Runtime/SQLite/MCP
初始化阶段耗时，不会输出 API Key。

## 延伸阅读

| 想搞清楚什么                 | 去读                                          |
| ---------------------------- | --------------------------------------------- |
| 四档模式与产品边界           | [overview.md §1.2](./overview.md)             |
| 目标追达、循环续跑、自动批准 | [autonomy.md](../concepts/autonomy.md)        |
| 沙箱、权限分级、审批判定     | [security.md](../security.md)                 |
| 停止/恢复/预算的状态机       | [agent-loop.md §5](../concepts/agent-loop.md) |
| 实现节奏与哪些能力尚未落地   | [roadmap.md](../roadmap.md)                   |

> 本文是用户手册规格，命令与参数随实现演进，细节以 `mod --help` 为准。与某个专题的定论冲突时以那篇专题为准。
