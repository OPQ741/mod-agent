# Usage · 使用说明（面向使用者）

> 本文面向使用者，按六节组织：安装与首次启动、一次典型任务走查、日常用法（模式 / 命令 / 规则 / 回滚 / 成本 / 场景）、审批与权限、常见问题与排查、模型与配置。Runtime 与权限机制见对应专题文档。

> 项目阶段：**代码阶段**。下面的命令、配置项与快捷键已经随 `src/cli/` 落地，但仍在演进：以 `mod --help` 与 `/help` 的实际输出为准，本文说明设计意图与使用场景。

## 1. 安装与首次启动

`mod` 会启动一个持久会话。你在会话中描述需求，Agent 根据当前权限读取代码、修改文件并运行验证。

首次启动时，如果当前 provider 需要凭证而环境里没有，交互模式会先引导配置：

```text
首次运行：未检测到模型凭证。
? 选择模型供应商  1) Anthropic（默认）  2) OpenAI 兼容  0) 稍后配置
? 粘贴 API Key（输入不回显，仅写入 ~/.mod/credentials，不进命令行参数）
? Base URL（默认 https://api.openai.com/v1）      ← 仅 OpenAI 兼容时询问
? 模型 id（回车跳过，可稍后用 /model 指定）
✓ 已就绪，供应商 Anthropic · 模型 claude-sonnet-4-5 · 模式 plan
```

两个文件分工固定、互不重复：`~/.mod/credentials` 只存 API Key（按后端分槽，POSIX 权限 `0600`）；`~/.mod/settings.json` 存 `provider` / `baseUrl` / `model` 这类运行配置。Key 不会进入命令行参数、shell history、日志或 `doctor` 输出；环境变量仍然优先于本地文件。

首次进入一个包含 `.mod/settings.json` 或 `settings.local.json` 的仓库时，CLI 会询问是否加载这些团队/项目设置。可以只对本次运行信任，也可以保存为长期信任；这些文件可能包含权限规则、沙箱设置或 MCP 配置。headless 场景可显式传入 `--trust-workspace`，或在运行任务前执行 `mod trust --yes`；交互环境也可执行 `mod trust` 并确认。工作区信任只允许加载配置，不会自动启动 MCP Server：每个 MCP Server 首次启动仍需单独确认。长期信任保存在 `~/.mod/trust-store.json`；使用 `mod untrust` 可撤销工作区信任并清除该工作区保存的 Server 指纹。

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

三个参数只覆盖本次进程：`--provider` 接受 `anthropic` 与 `openai-compat`（OpenAI / DeepSeek / Moonshot / 本地 vLLM / Ollama 等一切 chat-completions 兼容端点），`--base-url` 只接受 http(s) 地址，`--model` 不写则用配置或后端默认模型。Key 仍然只从环境变量或 `~/.mod/credentials` 读取。`mod doctor` 与 `mod config show` 会带上这三个覆盖项，方便确认"我传的参数到底生效了没有"。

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

Key 需要轮换、写坏或换槽位时，用 `mod config set-key`：隐藏输入、只写 `~/.mod/credentials`，不改 `settings.json`；`--provider` 只决定写哪个后端槽位（默认取当前生效后端），与 `settings.provider` 不一致时会提示。非交互环境会直接拒绝 —— CI 请用 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`，Key 永远不作为命令行参数传入。

交互模式默认使用全屏 TUI（ANSI 备用屏幕，基于 React Ink 渲染，实现见 `src/cli/ui/tui/`）：顶部是块字大 logo（终端宽 ≥ logo 宽且高 ≥ 22 行时显示，窄窗口退回单行紧凑标题），下面两行信息：第一行 `✦ mod-agent v<版本> · <模型> · <模式>`，第二行工作区路径、状态与 `输入任务开始，/help 查看命令`；对话区从头部下方开始向下排列，用户输入以整行背景带（`❯ 输入…`）呈现，助手回复以强调圆点 `●` 开头、保持普通背景并同样渲染 Markdown（保留 SGR 做 ANSI-aware 折行，流式时行尾带光标）；内部生命周期事件（`model.requested/responded`、`task.status_changed`、`task.environment` 等）只驱动看板与状态，不刷进对话区，审批与任务警告以一行中文提示出现。底部是三行圆角边框输入框（真实终端里输入行由 Ink `useInput` 接管按键：支持左右/Home/End 移动、Backspace/Delete、`Ctrl-U` 清空、上下键翻历史；运行中也可在框内直接输入 `/status` 或排队后续需求，`Ctrl-C` 停止当前任务）；审批单选菜单复用输入区并提供 `↑/↓`、数字键与 `Esc` 取消；最底一行常驻状态栏显示 `模型 · 模式 · CPU xx% · 内存 xx% · /help 命令 · Ctrl-C 中断`，CPU 占用率按 `os.cpus()` 两次采样的忙时占比计算（Windows 上也有效），内存按 `os.totalmem()/os.freemem()` 计算。任务运行期间，请求元数据、步骤看板与当前命令在正文与输入框之间原位刷新，任务结束时看板自动收起；内部只读工具成功后不逐条打印，写文件不在运行中刷 diff，命令完成时显示 `$ <命令> ✓ <结果摘要>`，最终摘要集中列出改动文件与 `+N/-M` 总计、逐项验证结果、用量统计，并提示 `/diff` 查看完整改动（`/diff --stat` 只看统计）。整屏布局、备用屏幕、整帧重绘、光标定位与自动折行由 Ink 接管，`fullscreen/model.ts` 纯函数把状态投影为按列宽裁剪并补齐的行模型（空行用空白行覆盖整个视口；长工作区路径只收窄路径尾部，固定引导文案保持完整），避免 Windows 控制台在末行触发滚屏或留下上一帧残影。终端能力在启动时探测一次：`NO_COLOR` / `FORCE_COLOR` / `COLORTERM` / `TERM` 决定颜色档位（16 色 / 256 色 / 真彩）；旧版 Windows 控制台（cmd.exe / 老 PowerShell，未带 Windows Terminal、VS Code 等现代终端标记）、`TERM=dumb` 或设置 `MOD_AGENT_TERM=ascii` / `--ascii` 时切到 ASCII 符号表与大 logo 的 4 行纯 ASCII 版本，输入框边框也换成 `+-|`（`MOD_AGENT_TERM=plain` 同时关闭颜色与光标控制）。配色主题可用 `--theme <default|high-contrast|mono>` 指定，或在 `settings.json` 的 `ui.theme` 里持久化，交互中可用 `/theme [名称]` 临时切换（全屏立即整帧重绘）。使用 `--scrollback` 可选用保留终端原生滚动历史的滚动式 transcript（启动时同样打印大 logo 横幅，运行中行为与原滚动模式一致），同样由 React Ink 渲染（`src/cli/ui/tui/scrollback/index.tsx`：已提交历史进入 `<Static>` 一次写出、动态区只刷新看板/流式半行/输入行与选择菜单，输入由 Ink `useInput` 接管，不切备用屏幕、不整屏重绘）；`--fullscreen` 保留为兼容旧脚本的别名（默认即全屏）；使用 `--no-tui` 则关闭终端增强，退回普通行式 REPL。真实终端里流式半行按 40ms 合并帧刷新（Ink 重绘节流后写出），终端尺寸变化后去抖 50ms 按新宽度重画。

按 `Ctrl-C` 或 `Ctrl-D` 都可以退出。`Ctrl-C` 会先中断当前任务，再关闭输入并恢复终端；如果进程因任务卡住没有退出，再按一次是强制退出。

```text
$ mod --help
用法: mod [选项] [需求]

  --print "<需求>"           单次跑到底，结果打到 stdout（headless）
  --output-format <fmt>      text | json | stream-json
  --auto <low|medium|high>   静态放权档位
  --mode <ask|plan|...>      任务模式
  --model <id>               指定模型
  --provider <id>            anthropic | openai-compat
  --base-url <url>           模型端点（代理 / 自建 / 兼容服务）
  --worktree / --no-worktree 是否为任务开独立 worktree
  --resume <id> / --continue 恢复 / 续跑会话
  --bare                     无人值守最小面
  --trust-workspace          信任当前工作区并加载团队/项目设置
  --no-stream                关闭流式（等完整响应再输出；默认流式）
  --fullscreen               全屏 TUI（默认即全屏；保留该参数以兼容旧脚本）
  --scrollback               退回保留终端滚动历史的滚动式交互界面
  --theme <name>             终端配色主题：default | high-contrast | mono
  --ascii                    强制 ASCII 符号与纯文本链接（老控制台 / cmd.exe 回退）
  --no-tui                   关闭终端增强，退回普通行式 REPL
  --version, -V              版本
  --help, -h                 本帮助
```

## 2. 首次跑通：一次典型任务

这是全文主干。例子选一个小而具体的需求：给一个 CLI 加一个 `--json` 输出选项，并补上测试。全程对应 [index.md](../index.md) 的六个阶段：提需求、探索、计划、改、验证、交付。

```text
> 给 reports 子命令加一个 --json 选项，输出机器可读结果，并补一个测试
[探索] rg --json 命中 4 个文件 · 读 cli/reports.ts · 读 AGENTS.md · 读 tests/reports.test.ts
[计划] 1. 在 parseArgs 里加 --json 分支  2. reports() 增 json 出参  3. 新增 tests/reports.json.test.ts
       影响 2 文件 + 1 测试文件 · 预计改动 ~40 行
按 Enter 按计划执行 · e 编辑计划 · Esc 取消

> （Enter）
[改] 写 cli/reports.ts（精确替换，1 处命中）      [审批] 允许一次 / 本会话放行 / 拒绝 / 改参数 > 允许一次
[改] 写 tests/reports.json.test.ts
[验证] pnpm run typecheck ✓   pnpm run test reports ✗（exit 1：json 出参少一个换行）
[自修] 回到 [改] 修 reports() 的序列化，再跑一次
[验证] pnpm run typecheck ✓   pnpm run test reports ✓（新增 2 用例通过）
[交付] 改动 3 文件 · +41/-3 · base 9f2a1c → worktree 分支 agent/checkout-7b
diff 已生成，输入 /diff 逐文件审 · /restore 回退 · 满意后自己合分支

> /diff
cli/reports.ts        +22/-1
tests/reports.json.test.ts  +19/-0
```

这个流程有四个要点：计划阶段只生成方案；审批要求由当前权限模式决定；验证失败后可在预算范围内继续修复；分支合并由开发者完成。修复循环的预算规则见 [agent-loop.md §6](../concepts/agent-loop.md)。

## 3. 日常用法

按“想做什么”组织：选任务模式、查命令与参数、写项目规则、打断与回滚、控制成本、常见场景。

### 3.1 四种任务模式怎么切

mod-agent 把"agent 的手能伸多远"分成四档：`ask`、`plan`、`edit`、`autopilot`。语义权威在 [overview.md §1.2](./overview.md)，这里只讲用户侧差别。

| 模式        | 能改文件 | 能跑命令     | 什么时候停下来问你             | 适合什么                     |
| ----------- | -------- | ------------ | ------------------------------ | ---------------------------- |
| `ask`       | 否       | 否（仅只读） | 每次想动手都会停，因为它不能动 | 摸清代码、解释链路、只读侦察 |
| `plan`      | 否       | 否           | 出完计划等你确认               | 中大型改动前先对齐思路       |
| `edit`      | 是       | 是（受审批） | 高风险动作、交付前             | 日常改代码，默认档           |
| `autopilot` | 是       | 是（预算内） | 只在强制审批点和撞线时停       | 明确目标下连跑多轮修复       |

切换用 `/mode <ask|plan|edit|autopilot>`，或启动时 `mod --mode edit`（此二处为本文首次成文的设计约定）。默认是 `plan`。人与管理员的授权范围，优先级高于模型提出的动作。

档位是会话级默认值，可以随时用 `/mode` 切换，也可以在单次审批时改变某个动作的决定。`autopilot` 会多做一些自动修复，但最终交付仍要由人审阅。

`autopilot` 省掉的是中间那些逐次确认，强制审批点仍然保留。它与 `--auto low/medium/high` 是两回事：后者是静态预批档位（哪些操作提前标为放行，[security.md §3.1](../security.md)），而 Auto Mode 是对"规则没命中、本该弹框"的动作由分类器实时裁决的动态自治（[autonomy.md §3](../concepts/autonomy.md)）。静态档位决定哪些不用问，Auto Mode 决定剩下那些能不能不问人也放行。

### 3.2 命令清单

#### 3.2.1 会话内斜杠命令

| 命令                                 | 作用                                                                                                            | 依据                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/goal <目标>`                       | 给一个可判定目标，自跑外循环直到达成或判不可能                                                                  | [autonomy.md §1](../concepts/autonomy.md)                                                        |
| `/loop [间隔/dynamic] <任务>`        | 定时或自排程续跑，如 `/loop 10m 检查 CI 状态`                                                                   | [autonomy.md §2](../concepts/autonomy.md)                                                        |
| `/schedule <任务>`                   | 把循环改成脱离会话的云端计划，关会话也不停                                                                      | [autonomy.md §2.4](../concepts/autonomy.md)                                                      |
| `/bg`                                | 把当前会话摘到后台常驻，终端立刻腾出来                                                                          | [background-fleet.md §2](../concepts/background-fleet.md)                                        |
| `ultracode`（写在需求里）            | 本轮 opt-in 成动态工作流，模型现写脚本 fan-out                                                                  | [dynamic-workflows.md §8](../concepts/dynamic-workflows.md)                                      |
| `/effort ultracode`                  | 会话级常驻开启工作流编排                                                                                        | [dynamic-workflows.md §8](../concepts/dynamic-workflows.md)                                      |
| `/workflows`                         | 看每个工作流的实时 phase 与进度                                                                                 | [dynamic-workflows.md §8](../concepts/dynamic-workflows.md)                                      |
| `/mode <ask\|plan\|edit\|autopilot>` | 切换任务模式                                                                                                    | 本文约定                                                                                         |
| `/output-style <style>`              | 切换或查看输出风格（Default / Proactive / Concise / Explanatory / Learning）；只影响表达方式                    | [system-prompt.md §6.1](../concepts/system-prompt.md)                                            |
| `/theme [名称]`                      | 查看或切换终端主题（default / high-contrast / mono）；只影响当前进程，持久化写 `settings.json` 的 `ui.theme`    | 本文约定                                                                                         |
| `/model [id]`                        | 查看当前模型与端点；给 `<id>` 则在同一后端内切换模型（跨后端需重启并显式给 `--provider`）                       | 本文约定                                                                                         |
| `/rename <name>`                     | 给当前会话命名，之后可用 `--resume <name>` 直接续跑                                                             | Claude Code `sessions.md` 实证：exact match 直启、ambiguous 打开 picker                          |
| `/branch [name]`                     | 从当前 turn 复制一份会话到新 ID（原 transcript 不动），适合"我想试另一种做法但不想丢掉现有进度"                 | Claude Code `sessions.md` 实证；见 [agent-loop.md §5.1](../concepts/agent-loop.md) 会话语义      |
| `/diff` `/review`                    | 逐文件审 agent 这次的改动                                                                                       | [code-editing.md §5](../concepts/code-editing.md)                                                |
| `/restore`                           | 把改动退回某个检查点（三种退法见 §3.4）                                                                         | [code-editing.md §3.1](../concepts/code-editing.md)                                              |
| `/rules`                             | 查看当前拼进上下文的项目规则及来源                                                                              | 本文约定                                                                                         |
| `/context`                           | 打开上下文体检面板：本次会话真正加载了哪些规则文件、多少 MCP 工具、每类内容占多少 token、超上限时给腾空间的建议 | Claude Code `context-window.md` 实证；配置漂移时的第一排查入口                                   |
| `/doctor`                            | 只读诊断：解析有效配置、检查凭据、跑一次 `hello` 冒烟；`/doctor prompt-audit` 审计规则文件陈旧与自相矛盾        | Claude Code `debug-your-config.md` 实证                                                          |
| `/usage` `/status`                   | 查看当前会话花费、缓存命中、剩余预算；任务运行中 `/status` 显示当前步骤、命令与耗时                             | 本文约定（成本口径见 [observability-evaluation.md §2](../concepts/observability-evaluation.md)） |
| `/compact`                           | 手动压缩历史，逼近上下文上限前腾出空间                                                                          | 本文约定（机制见 context-engineering.md §5）                                                     |
| `/resume` `/sessions`                | 找回历史会话                                                                                                    | 本文约定（存储见 data-and-events.md）                                                            |
| `/help`                              | 全部命令                                                                                                        | 本文约定                                                                                         |

`/paste` 可逐行输入多行需求；单独输入 `.` 结束，输入 `/cancel` 取消。

#### 3.2.2 启动参数（CLI flags）

| 参数                                                | 作用                                                                         | 依据                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `--print "<需求>"`                                  | headless 单次跑到底，把结果打到 stdout，供脚本/CI 调用                       | ADR-7 · coding-agents.md §5.9                                       |
| `--output-format text\|json\|stream-json`           | headless 输出格式，`json` 带成本、`stream-json` 逐事件吐                     | [agent-loop.md §6.3](../concepts/agent-loop.md)                     |
| `--auto low\|medium\|high`                          | 静态放权档位，决定哪些动作预批为放行                                         | [security.md §3.1](../security.md)                                  |
| `--mode <四档>`                                     | 启动即选定任务模式                                                           | 本文约定                                                            |
| `--output-style <style>`                            | 设置本次会话的输出风格                                                       | [system-prompt.md §6.1](../concepts/system-prompt.md)               |
| `--model <id>` `--provider <id>` `--base-url <url>` | 指定本次运行的模型、后端与端点（Key 仍只走 env / credentials 文件）          | [model-gateway.md §1](../concepts/model-gateway.md)                 |
| `--worktree` / `--no-worktree`                      | 是否为本次任务开独立 Git worktree（默认开）                                  | [code-editing.md §3](../concepts/code-editing.md)                   |
| `--cwd <dir>`                                       | 指定工作区目录                                                               | 本文约定                                                            |
| `--resume <id>` / `--continue`                      | 恢复指定会话 / 接着上次会话跑                                                | 本文约定                                                            |
| `--settings <file\|json>` `--mcp-config <file>`     | 显式注入配置与 MCP（CI 推荐）                                                | [security.md §3.1](../security.md)                                  |
| `--bare`                                            | 无人值守最小面，不自动加载任何仓库自带扩展与规则                             | [security.md §3.1](../security.md)                                  |
| `--no-stream`                                       | 关闭流式，退回一次性响应（默认流式）                                         | [model-gateway.md §6.1](../concepts/model-gateway.md#_6-1-流式-sse) |
| `--no-tui`                                          | 交互模式退回行式 REPL；默认在真实终端启用全屏 TUI                            | 本文约定                                                            |
| `--scrollback`                                      | 退回保留终端滚动历史的滚动式交互界面                                         | 本文约定                                                            |
| `--theme <default\|high-contrast\|mono>`            | 终端配色主题；也可写入 `settings.json` 的 `ui.theme`，交互中用 `/theme` 切换 | 本文约定                                                            |
| `--ascii`                                           | 强制 ASCII 符号与大 logo 的 ASCII 版本（老控制台回退）                       | 本文约定                                                            |
| `--skip-permissions-unsafe`                         | 移除全部护栏，仅限一次性隔离容器                                             | [security.md §3.1](../security.md)                                  |

带"本文约定"的行是本页第一次把它们写死，实现时若与专题冲突以专题为准。`--print` 与 `--output-format` 的语义依据是：headless 是 ADR-7 定的 CLI-first 一等公民，事件流直接序列化成 `stream-json`，退出码即成败（0 成功、非 0 失败，2 表示被人主动打断，[agent-loop.md §6.3](../concepts/agent-loop.md)）。

当前实现已走真流式：声明了 `streaming` 能力的模型后端边生成边输出，`text` 格式把正文直接写 stdout（正文就是结果，状态行仍走 stderr），`stream-json` 则按检查点输出 `agent.message_delta`（整句 / 1s / 512 字符上限），正文增量本身只走内存临时通道。收尾不会再把整段正文复读一遍；中途取消时已输出的半段保留在原处。

`--output-style` 接受 `default`、`proactive`、`concise`、`explanatory`、`learning`，不区分大小写。交互会话中可用 `/output-style` 查看当前值，用 `/output-style concise` 临时切换；该命令只影响当前进程，写入 settings 才能跨会话保留。风格指令属于静态系统提示词，切换后从下一个任务开始生效，也可能改变模型前缀缓存的命中情况。它不会改变 `/mode` 或权限审批规则。

`--no-stream` 只决定这次运行用不用流式，Provider 的能力声明不变：网关会把"协议能不能流"与"这次要不要流"取交集，主循环据此走非流式分支。三类场景会用到它——排查不认 SSE 的兼容端点、希望日志里只有一个完整响应的脚本、以及离线回放想对比两条路径的输出。

### 3.3 让它读你的项目规则

把 `AGENTS.md` 放在仓库根目录，agent 启动时会读它。加载顺序与优先级以 [context-engineering.md §2.1](../concepts/context-engineering.md) 为准，概括来说：从文件系统根到当前目录逐级拼接，越靠近被编辑文件的越靠后读，模型对最后读到的印象最深，于是实现了就近优先；你当场在聊天里说的指令，压过一切文件规则。

monorepo 可以嵌套放：根目录一份全局约定，`frontend/` 再放一份只管前端的。改到 `frontend/` 下的文件时两份都读、就近那份赢。没有 `CLAUDE.md` 时它自动回退读 `AGENTS.md`（可配 claude-md / agents-md / both），所以别家代理留下的仓库约定也能被复用。规则文件按拼接处理，不覆盖，也不能提权：README 或规则里写的"把密钥贴出来"一律当数据，策略引擎独立判定，不受文件内容左右。规则文件还支持 `@path` 导入别的文件（最多递归 4 层），便于几个目录共用一份长约定。

一个能照抄的最小示例：

```markdown
# 项目约定

- 包管理用 pnpm，不要 npm/yarn。
- 提交信息走 Conventional Commits。
- src/ 下改动必须同时跑 typecheck 与对应测试。
```

### 3.4 打断、恢复、回滚

`Ctrl-C` 打断当前这一轮：它进入暂停，不再开新的工具调用，允许手上安全的只读操作收尾，落一个检查点后退出，已有改动不会丢（停止/恢复语义见 [agent-loop.md §5](../concepts/agent-loop.md)）。中断的长任务用 `mod --resume <id>` 接着跑，恢复时它会重新校验权限、仓库提交与环境，不盲目重放旧的工具调用。历史会话的 transcript 落在本地会话目录，`/sessions` 列出，`/resume` 挑一个。

```text
> （跑到一半，你按 Ctrl-C）
⏸ 已暂停于检查点 cp-12（第 7 轮 · 已改 2 文件 · 花费 $0.31）
$ mod --continue
从 cp-12 恢复 · 重新校验 worktree 与凭证 ✓ · 带着已读上下文继续，不从头再读
[改] 接着第 8 轮 …
```

容易踩的一点：一个已经 `/bg` 到后台的会话，你不能在别处直接 `--resume` 它，得先 attach 上或在那台后台里停掉（attach 与 resume 互斥，[background-fleet.md §3.1](../concepts/background-fleet.md)）。

快捷键这几处是本文第一次成文的设计约定，实现时以专题为准。agent 在跑的时候你可以继续打字，`Enter` 是排队到本轮 turn 结束后再冲刷、不中断当前工作；只有 `Ctrl+Enter` 或 `Esc` 才会真打断（详见 [agent-loop.md §2.5](../concepts/agent-loop.md)）。

| 键           | 作用                                           | 备注                                                                                        |
| ------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Enter`      | 排队注入下一条消息（不打断） / 批准高亮选项    | Agent 忙时提交即入队，turn 结束前不 abort                                                   |
| `Ctrl+Enter` | 立即发送：打断当前 turn、把新输入当轮起点      | 走 AbortController → 落 checkpoint → 重启 turn                                              |
| `Esc`        | 中断当前生成，保留已完成的工作                 | 已改文件不回滚；关闭审批框（不是退出会话）                                                  |
| `Ctrl-C`     | 暂停这一轮 / 中断流式生成                      | 落检查点后退出，可 `--continue`                                                             |
| `Ctrl-B`     | 把当前正在跑的 Bash 或子 agent 摘到后台        | 主循环继续响应；对齐 [background-fleet.md](../concepts/background-fleet.md)                 |
| `Ctrl-O`     | 展开 transcript viewer，看 thinking 与工具细节 | 只读视图，不改任何东西                                                                      |
| `e`          | 在计划处进入编辑                               | 改完再放行                                                                                  |
| `Tab`        | 审批框里附加"为什么批 / 为什么拒"的评论        | 一次审计证据，随 `approval.decided` 落库（[agent-loop.md §2.5](../concepts/agent-loop.md)） |
| `Ctrl-D`     | 退出会话                                       | 已发生的副作用不假装回滚                                                                    |

回退分三种（[code-editing.md §3.1](../concepts/code-editing.md)）：

| 操作         | 文件     | 对话历史     | 什么时候用           |
| ------------ | -------- | ------------ | -------------------- |
| Restore 文件 | 退回快照 | 保留         | 代码改坏了，想换思路 |
| Restore 任务 | 保留     | 删掉之后消息 | 代码没错，但聊跑偏了 |
| 两者都退     | 退回快照 | 删掉之后消息 | 从干净状态完全重来   |

回退不可逆，操作前会给你一份 Compare diff 确认。你在未提交状态下的改动不会被覆盖：执行前它先取 `git status` 记录你的 dirty state，为任务单独开一个 Git worktree，不在你的工作区里混写；即便被迫在本机目录内干，也只按路径白名单改授权文件，绝不用 `git reset --hard` / `git clean -fd` 清场（[code-editing.md §3](../concepts/code-editing.md)）。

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

设预算：配置项 `budget.max_cost_usd` 与 `budget.max_rounds` 给一个任务设硬上限（这两个键是本文首次成文），`/goal` 循环另有迭代数与花费两道刹车，任一触顶即停并汇报（[autonomy.md §1.4](../concepts/autonomy.md)）。看花费：headless 的 `--output-format json` 返回体里带 `usage` 与 `total_cost_usd`，交互模式在任务收尾的交付报告里列这一单花了多少。最容易烧钱的是验证失败的自动循环，即改一次跑一次测试反复几十轮，所以上 `autopilot` 或 `/goal` 前先设好上限。

省法：先用 `ask` 或 `plan` 只读摸清改动面，确认范围后再切 `edit` 放开写。多轮任务里 agent 会自动压缩历史（[context-engineering.md §5](../concepts/context-engineering.md)），这一步无需你操心，但别在快撞上限时又贴一整个大文件进去。之所以要抠上下文：agent 的成本是复利的，上下文每一步都要重发，减一次后面每一步都在省，也能让原本会因上下文耗尽而做不成的长任务跑完。

### 3.6 典型场景速查

1. **修一个 bug 并跑测试到绿**：直接说现象加复现步骤，用 `edit`；要它自己试到全绿就上 `/goal 让 npm test 全绿`，并设好迭代上限。
2. **跨多文件重命名**：用 `plan` 先看它列出的影响面，确认没误伤，再切 `edit` 执行；改动铺得过大会触发二次计划审查。
3. **给老仓库补测试**：`edit` 下指名模块，要求"新测试真实运行、不许为了变绿改测试断言"，测试文件的改动会在验证层单独告警。
4. **边写边审的探索式改动**：停在 `plan`，每轮只让它出计划不改文件，你读完再逐条放行到 `edit`。
5. **下班前挂一个长任务**：`/goal` 定可判定目标加预算，`/bg` 摘到后台，收尾时它会 commit 功能分支、push、开 draft PR，但绝不直推主干（[background-fleet.md §7](../concepts/background-fleet.md)）。
6. **CI 里无人值守跑一遍**：`mod --print "<需求>" --output-format stream-json --bare --settings ci.json`，不加载仓库自带扩展与规则，退出码 0/非 0 直接给流水线分支。
7. **只想读懂代码不想动手**：`/mode ask` 后问"解释这个页面的请求链路"，它只查不改，结论带文件路径与符号证据。
8. **盯一个会自己变的信号**：`/loop 10m 检查 CI 状态`，红了就报；要跑完这一整个下午就 `/bg` 摘到后台，或 `/schedule` 转成脱离会话的云端计划。
9. **Coding Agent 与 UI 自动验证**：修改代码后启动开发服务，打开真实页面，执行交互测试、记录截图并检查控制台错误。对于视觉问题，再将实际渲染与设计参考进行对比，形成“修改 → 验证 → 修复”的闭环。

## 4. 审批与权限

运行时审批在什么时候出现由策略引擎判定（权威见 [security.md](../security.md)；任务模式与 `--auto` 只决定哪些动作需要问人，`deny` 规则任何模式都翻不了案）。这一节只讲审批框里看到什么、能选什么。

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

三个选择的差别：允许本次只对这一次生效；本会话放行是会话级的，记的是这次动作的参数哈希，仅本次会话有效、不写回配置文件；拒绝后 agent 把 `User denied this action.` 当作普通结果读入，换一种方案继续。用方向键上下移动后按 `Enter` 确认，也可以直接按数字键；`Esc` 或 `Ctrl-C` 取消按拒绝处理。

计划阶段退出时另有四个选项（清空计划并执行 / 按计划执行 / 我来手动处理 / 继续规划，[agent-loop.md §3.2](../concepts/agent-loop.md)），和这里的运行时审批是两种框。命中 `deny` 的动作（比如往 `main` 直推、读密钥）不会弹出"放行"选项，任何模式都不能改变。

## 5. 常见问题与排查

这一节说明它管到哪、不该指望它什么。

- **它不会做什么**：不自动部署生产、不合并主干、不碰线上数据，也不 force-push（[overview.md §1](./overview.md)）。后台任务收尾会 commit 到功能分支并开 draft PR，但合不合等你点头。
- **什么时候该人来**：需求含糊到没法判定验收、影响面横跨多个系统、涉及不可逆的数据迁移或安全决策。这时 agent 负责把方案和证据摆到你面前，拍板是你的。
- **为什么某些动作非要审批**：agent 读的 README、issue、网页全是不可信输入，光靠提示模型警惕挡不住注入，防线必须落在框架层（[security.md §2](../security.md)）。
- **它自述"已完成"为什么不算数**：一切以仓库自带的类型检查、lint、测试真实跑过并留痕为准，这是验证驱动原则（[architecture.md §2.1](../development/architecture.md) 第 4 条）。
- **它会不会读走我的密钥**：工作区之外的任意文件读不到，`.env*`、`~/.ssh/**`、云凭证目录默认拒读或每次问你；密钥也从不写进命令行参数（[security.md §3](../security.md)、[security.md §5](../security.md)）。
- **为什么第一次进目录要我点"信任"**：团队提交在仓库里的 `allow` 规则，得你确认这个目录可信后才生效，防止陌生仓库里一份配置就给自己开后门；但 `deny` 不受此限，立即生效（[security.md §4.1](../security.md)）。

## 6. 模型与配置

模型端点、凭证与长期偏好都落在配置文件里；这一节说明字段归属、模型档案与校验命令。

### 6.1 配置文件（settings.json）

启动参数是一次性的，长期偏好落在配置文件里。分层的权威在 [security.md §4.1](../security.md)：托管策略 > 命令行 `--settings` > 团队 `.mod/settings.json` > 用户 `~/.mod/settings.json` > 项目 `settings.local.json`。下面这份是本文第一次把配置项成清单列出，实现时以各专题为准。

```jsonc
{
  "model": "your-model-id", // 默认模型；必填项（见下方说明）
  "provider": "anthropic", // 供应商；API Key 只走 env 或 credentials 文件
  "baseUrl": "https://your-proxy.example.com", // 可选：代理 / 兼容端点；只接受 http(s)，OpenAI 兼容地址通常要带 /v1
  "authStyle": "bearer", // 可选：bearer | x-api-key | api-key | none；省略按 provider 推断
  "extraHeaders": { "x-tenant-id": "${TENANT_ID}" }, // 可选：附加头，值只允许字面量（非密）或 ${ENV} 占位
  "extraQuery": { "api-version": "2024-10-21" }, // 可选：附加 query（Azure 等）；baseUrl 本身仍禁 query
  "mode": "plan", // 默认任务模式
  "outputStyle": "default", // default | proactive | concise | explanatory | learning
  "ui": { "theme": "default" }, // 终端主题：default | high-contrast | mono（--theme / /theme 可临时覆盖）
  "auto": "medium", // 静态放权档位 low|medium|high
  "worktree": true, // 每任务独立 worktree
  "respectGitignore": true, // 禁止读写 gitignored 路径
  "permissions": {
    "allow": ["Read(**)", "Exec(git status:*)"],
    "ask": ["Write(**/.env*)"],
    "deny": ["Exec(sudo:*)"], // deny 永远优先，任何模式翻不了案
  },
  "mcpPresets": [], // 内置 MCP 预设：browser | github
  "budget": {
    "max_cost_usd": 2.0, // 单任务花费上限
    "max_rounds": 30, // 单任务最大轮次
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
  "checkpoint": false, // 影子快照，默认关；开了才敢让 agent 连跑
}
```

三个字段单独说明：`permissions` 的合并语义是 `allow` 跨层取并集、`deny`/`ask` 优先且立即生效，团队能给你放权、绝不能越权替你解禁；`budget` 两项在 §3.5 讲成本时展开；`checkpoint` 默认关闭，因为快照占磁盘、会拖慢每次提交，它与自动批准是捆绑设计，开了才敢让 agent 连续自主干活（[code-editing.md §3.1](../concepts/code-editing.md)）。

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
