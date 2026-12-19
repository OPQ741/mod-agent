# Model Gateway · 模型接入与提示词管理

> 本文介绍 Provider 适配、模型路由、提示词版本管理、结构化输出和请求可靠性。

不同模型的协议、价格和能力各不相同。Model Gateway 把这些差异隔离在适配层里：业务代码只面对统一接口，用量、限流和重试也在同一处处理。

## 1. 模型适配层

网关最核心的抽象是一个 `ModelProvider` 接口，每个厂商各自实现一次：

```ts
interface ModelProvider {
  id: string
  capabilities: {
    toolCalling: boolean // 是否支持工具调用
    streaming: boolean // 是否支持流式
    structuredOutput: boolean // 是否支持约束输出
    vision: boolean // 是否支持图片输入
  }
  generate(input: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>
}
```

业务层只依赖统一的 `ModelRequest / ModelResponse`，每个 Provider 负责协议映射（也就是把统一请求翻译成各家厂商的格式）。统一处理：工具调用解析、内容块、流式结束原因、token 用量、请求 ID、限流、超时、错误分类、结构化输出与模型特定差异。MVP 先只接一个 Provider 建立可靠基线。

> 对业务代码来说，只需要“发一个请求”，不必知道背后是 Anthropic 还是 OpenAI。换模型不应牵动业务逻辑。`capabilities` 则告诉网关该模型是否支持流式、视觉或工具调用，避免把不具备工具调用能力的模型派去执行 Agent 任务。

### 1.1 配置分层与用量计量（业界实证）

Provider / 权限配置分层（Claude Code settings，出处：https://code.claude.com/docs/en/settings ）：托管策略 > 命令行 `--settings` > 团队项目文件 > 用户文件 > 项目本地 `settings.local.json`；`allow` 列表跨层取并集，`deny` / `ask` 优先且立即生效（详见 [security.md §4.1](../security.md#_4-1-配置优先级与权限规则合并-claude-code-settings-实证-出处-https-code-claude-com-docs-en-settings)）。

用量计量是网关的一等输出：

- Claude Code headless 的 JSON 载荷自带 `total_cost_usd` 与 per-model 成本拆分（出处：https://code.claude.com/docs/en/headless ）；
- Gemini CLI headless 的 `stats` 返回 per-model token 分项（prompt / candidates / total / cached / tool）、工具调用统计（totalCalls / totalSuccess / totalFail / totalDecisions: accept | reject | modify | auto_accept）与文件增删行（出处：https://google-gemini.github.io/gemini-cli/docs/cli/headless.html ）；
- 这些字段喂给 [observability-evaluation.md](./observability-evaluation.md) 的成本指标与 [agent-loop.md §6.3](./agent-loop.md#_6-3-headless-事件流输出-claude-code-gemini-cli-实证) 的事件流输出，脚本可直接 `jq` 取数。

强弱模型分工（Aider 实证，出处：https://aider.chat/docs/git.html ）：commit message 这类低风险文本生成交给低成本的 weak-model，主模型只做编码。这是路由策略里低风险摘要用便宜模型的落地案例。

> 比如，主模型刚改完代码、跑通了测试，现在要写一句 git commit。这事不需要再花一次强模型的钱，交给便宜的小模型写"fix: 修复登录态过期判断"就够了。

### 1.2 两类后端的协议差异（wire-level mapping）

统一接口之下，各 Provider 的消息协议看起来相似、细节却不同。网关要把这些差异消化在适配层里，不能让它们渗进业务代码。下面以 Anthropic 与 OpenAI 兼容接口为例：

| 维度             | Anthropic                                                               | OpenAI 兼容                                                     |
| ---------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| 系统提示词       | 独立的 `system` 参数（可为带 `cache_control` 的 text block 数组）       | 放在 `messages` 里一条 `role: "system"`                         |
| 工具 schema 字段 | `input_schema`                                                          | `function.parameters`（外层包 `type: "function"`）              |
| 模型请求工具     | assistant 消息里的 `tool_use` content block                             | assistant 消息里的 `tool_calls`（含 `function.name/arguments`） |
| 工具结果回灌     | 放在 `role: "user"` 消息里的 `tool_result` block，靠 `tool_use_id` 配对 | 独立的 `role: "tool"` 消息，靠 `tool_call_id` 配对              |
| 结束原因         | `stop_reason`                                                           | `finish_reason`                                                 |
| 用量             | `usage`（含 cache 分项）                                                | `usage`（缓存命中在 `prompt_tokens_details.cached_tokens`）     |

最容易踩坑的是流式工具调用的分片累积：OpenAI 接口里一个工具调用的 `function.arguments` 是分片到达的：`id` 与 `name` 只在第一个 chunk 出现，后续 chunk 只有 arguments 的增量片段；一次响应里多个工具调用的 chunk 会交错，需要用 `index` 字段各自累积，拼完整后才能 `JSON.parse`。Anthropic 侧则是 `content_block_start`（建 tool_use 块）→ 若干 `input_json_delta`（partial JSON）→ `content_block_stop`（该块 JSON 完整）。

工程含义：

- 两套后端各自维护一份消息历史：因为 system 位置、工具调用 / 结果的载体都不同，运行时按后端分别维护，不在一种格式上反复转换；
- 网关对外暴露的统一事件（文本增量、工具调用开始 / 参数完整、结束、用量）与上述具体事件解耦；
- 工具块何时算完整是流式提前执行的触发点（见 [tools-and-extensions.md §2.4](./tools-and-extensions.md#_2-4-并行工具执行) 与 [agent-loop.md §2.4](./agent-loop.md#_2-4-流式窗口里提前执行工具)）。

能力位（`ModelCapabilities`）只允许声明**有实现支撑**的那一项：`streaming: true` 对应已落地的 SSE 解析，而 `vision` 在两个适配器上都是 `false` —— 消息类型里没有 image 块，也没有把图片发出去的路径。假声明比缺声明更危险：将来某个"按能力派活"的分支会把图片任务派给一个发不出图片的后端，症状是模型答非所问，而不是一个可归因的报错。真要做多模态，先加块与映射，再回来把能力位改成 `true`。

### 1.3 Profile 独立凭证

每个 Model Profile 使用**档案 ID**作为凭证槽位，避免 DeepSeek、SiliconFlow、OpenRouter 等多个 OpenAI-compatible 网关共用同一个 `OPENAI_API_KEY` 文件槽位。

```bash
# 创建模型连接档案（ID 即凭证槽位，不再有独立的 credentialRef）
mod models add --id deepseek --provider openai-compat \
  --model deepseek-chat --base-url https://api.deepseek.com/v1

# 隐藏输入并保存该 Profile 的独立 Key（不会出现在命令行参数或 shell history）
mod models set-key deepseek

# 启用 Profile：只写 activeProfile 指针，不再把连接字段复制到顶层
mod models use deepseek
```

`~/.mod/settings.json` 里 `profiles` 是以档案 ID 为键的对象，`activeProfile` 指向当前启用项；`mod models use` 只改这个指针并清掉顶层重复字段：

```json
{
  "activeProfile": "deepseek",
  "profiles": {
    "deepseek": {
      "provider": "openai-compat",
      "model": "deepseek-chat",
      "baseUrl": "https://api.deepseek.com/v1"
    }
  }
}
```

默认值不落盘：`baseUrl` 省略时按协议取官方地址（`https://api.anthropic.com` 或 `https://api.openai.com/v1`）；`authStyle` 由 `provider` 推导；`authRequired`、`allowPrivateNetwork` 只在非默认时写入。

凭证文件是 `~/.mod/credentials.json` 的扁平槽位映射，例如 `{ "deepseek": "sk-...", "anthropic": "sk-ant-..." }`；不保存 provider / baseUrl 等非密配置。目录权限为 `0700`，凭证文件为 `0600`（Windows 按平台权限语义处理）。

### 1.4 传输层参数化（协议 ≠ 传输）

协议决定"请求体长什么样"，传输决定"请求怎么到达、谁证明我是我"。把传输硬编码进适配器，等于每接一家企业网关就改一次协议代码 —— 而 Azure、Cloudflare AI Gateway、内网网关用的都是同一份 Chat Completions 请求体。所以传输被下沉成配置（`src/shared/transport.ts`）：

| 字段           | 作用                                                    | 典型来源                                                         |
| -------------- | ------------------------------------------------------- | ---------------------------------------------------------------- |
| `authStyle`    | 鉴权头风格：`bearer` / `x-api-key` / `api-key` / `none` | Azure 用 `api-key`；企业网关常用 `bearer`；匿名本地端点用 `none` |
| `extraHeaders` | 附加请求头，值只允许字面量（非密）或 `${ENV_VAR}`       | 网关的租户 / 路由头                                              |
| `extraQuery`   | 附加 query，如 `api-version`                            | Azure OpenAI                                                     |

```bash
mod models add --id azure --provider openai-compat --model gpt-4o \
  --base-url https://res.openai.azure.com/openai/deployments/prod \
  --auth required --auth-style api-key --query api-version=2024-10-21
```

三条约束是刻意的：

- **凭证不能进配置文件**：`extraHeaders` / `extraQuery` 的值若命中"像凭证"的启发式（`sk-`、`ghp_`、`AIza`、`AKIA`、JWT、32 位以上高熵串）会被 schema 拒绝，只允许 `${ENV_VAR}`；
- **受管头不可覆盖**：`authorization` / `x-api-key` / `api-key` / `content-type` / `anthropic-version` 由适配器写，想换鉴权头请改 `authStyle`，避免两个来源同时写同一个头；
- **`baseUrl` 仍禁 query**：需要版本参数就写 `extraQuery`，"URL 里混进 token"这类事故在 schema 层就不可能发生。

`applyProfileToSettings` 会在解析生效配置时把档案投影成顶层连接字段，档案里没声明的附加头 / query / 窗口 / 价格会被清掉 —— 否则从 Azure 档案切到普通端点时，残留的 `api-version` 会静默跟着新端点发出去。

### 1.5 参数方言与降级（同一份请求体，各家接受度不同）

传输解决了"请求怎么到达"，还剩一层：请求体里的字段名各家不统一。同一个 Chat Completions 形状，o 系列 / gpt-5 拒收 `max_tokens`（只认 `max_completion_tokens`）且拒收非默认 `temperature`；部分网关不认 `stream_options.include_usage`；`reasoning_effort` 只有一部分实现支持。把这些写死进适配器，接一个推理模型就 400 一次。

策略分两层（`src/model/providers/dialect.ts`）：

1. 按模型名预判：`^(o[1-9]|gpt-5)` 直接发 `max_completion_tokens` 且不发 `temperature`，省掉一次必然失败的往返。只猜这两个前缀——猜错要付一次重试，多猜只是多付；
2. 按 400 降级：报错里必须同时出现参数名与否定词（`unsupported` / `does not support` / `unrecognized` / `unknown parameter` / `invalid`）才视为方言问题。`max_tokens is too large: 8192 > 4096` 不含否定词，原样抛给用户。把它当兼容问题重发，只会让真实配置错误多绕一圈、原因还被藏起来。

降级是单调的：`max_tokens` → `max_completion_tokens` → `none`（干脆不发上限），每个参数只会更保守一次，因此循环必然收敛，退无可退时把原始错误抛出去。`stream_options` 的结论按**端点**记忆（网关能力，与模型无关），其余三项按**模型**记忆（同一进程里 `/model` 换到另一家，不能把 A 的结论套给 B）。只有成功响应才写入记忆——失败可能是网络或额度问题，用它改写方言会污染下一次请求。

顺带的收益：`temperature: 0` 这类默认值只在调用方显式给出、且方言允许时才发。推理模型的行为不再被我们替它选。

### 1.6 内置预设（`models add --preset`）

接一家新后端的成本原来是一次 `--provider` / `--model` / `--base-url` / `--auth` 的四连抄写，`src/model/presets.ts` 把常用服务商压成一个 id：Anthropic、OpenAI、DeepSeek、通义千问、Moonshot/Kimi、智谱 GLM、Gemini 兼容层、OpenRouter、Groq、本机 Ollama。

两条自律写进了预设表：不含价格（服务商调价频繁，编数字进代码会让成本统计失真；价格显式声明，没声明就标"未核实"），不含需账号级参数的后端（Azure 的地址含部署名与资源名，放进去只会让人复制到一个必然 404 的 URL，它留在 §1.4 的示例里）。预设只是默认值，显式参数永远覆盖它。

同时 `models test --probe` 补上了"能连上 ≠ 能干活"这一步：发一次最小请求、要求模型调一个 `ping` 工具，再检查响应里是否真有工具调用。mod 的每一轮都靠工具推进，一个只吐文本的兼容端点会让 agent 静默降级成聊天机器人——不报错，只是干不了活。探测请求刻意不带 `max_tokens` / `temperature`，免得方言问题被误判成能力问题。

### 1.7 协议契约测试：官方 SDK 当对端

适配器继续自研（零运行时依赖，见 [ADR 2026-12-10](https://github.com/OPQ741/mod-agent/blob/51071b0/docs/audit/ADR_2026-12-10_TECH_SELECTION.md)），但"自己拼的 JSON 是不是 Anthropic 的形状"不能只靠读文档断言。`tests/model/model-conformance.test.ts` 把 `@anthropic-ai/sdk` 当测试对端（devDependency）：用 SDK 的 `fetch` 注入点在进程内截获它生成的请求体，再与 `AnthropicProvider` 的请求体逐字段比对，不触网。

锁住的是这些容易静默漂移的细节：`input_schema`（不是 `inputSchema`）、`tool_use` / `tool_result` 的 `tool_use_id` 配对、`stream` 只是一个布尔开关、两个 `cache_control` 断点的位置与形状。SDK 升级后若协议变了，这条测试先红，不等线上 400；生产构建不会因此多一个依赖。

凭证优先级为：对应 Provider 的环境变量 > 当前启用 Profile（`activeProfile`）的槽位 > `anthropic` / `openai-compat` Provider 级槽位。删除 Profile 不会自动删除凭证，以避免误删 Key。

## 2. 模型路由策略

初期固定默认模型，之后按自己的评测数据考虑：

- 低风险摘要 / 简单分类用便宜模型；
- 复杂仓库推理与多文件修改用强编码模型；
- 大上下文 / 视觉需求选对应能力模型；
- 高成本模型触发前依据预算与任务风险决定；
- 故障切换必须重新校验工具调用与上下文兼容性，不能假设不同模型工具行为一致。

```mermaid
flowchart LR
    R["任务请求"] --> Cl{"按风险 / 成本归类"}
    Cl -->|低风险摘要 / 分类| Cheap["便宜模型"]
    Cl -->|复杂仓库推理 / 多文件改动| Strong["强编码模型"]
    Cl -->|大上下文 / 视觉| Cap["对应能力模型"]
    Cheap --> Out["统一 ModelRequest / ModelResponse"]
    Strong --> Out
    Cap --> Out
    Out --> GW["网关层：限流 / 超时 / 错误分类 / 用量计量"]
```

请求根据任务类型、复杂度和风险选择模型。格式转换、摘要和分类等简单任务可使用低成本模型；复杂代码修改再考虑使用能力更强的模型。所有请求都通过统一接口，并由网关处理限流、超时和用量统计。

多 Provider 中立（OpenAI Agents SDK 实证，出处：https://openai.github.io/openai-agents-python/ ）：SDK 官方定位 provider-agnostic，同一套 agent 定义可经 LiteLLM / any-llm 接 100+ 模型，不绑死 OpenAI；mod-agent 的 `ModelProvider` 接口方向一致，MVP 先建一条可靠基线、再横向铺 Provider。

### 2.1 路由的成本账：为什么「一律上最强模型」是错的

不要只看厂商公开榜单选默认模型。用自己的真实仓库任务集测成功率、延迟、成本、修复轮数与副作用风险。下面是一组可用于校准的实测数字（2026 年口径）：

| 场景         | 单任务成本（Sonnet 4.6 量级） |
| ------------ | ----------------------------- |
| 单文件编辑   | ~\$0.031                      |
| Bug 排查     | ~\$0.089                      |
| PR 代码审查  | ~\$0.062                      |
| 多文件重构   | ~\$0.17                       |
| 端到端新功能 | ~\$0.53                       |

几个结构性事实，比上面的单价更重要：

1. 智能路由相对一律上最强模型平均省 82–84%。差距主要不在贵模型贵，而在便宜的活占了大多数；
2. agent 的成本大头是输入，不是输出。每一步都要把整段对话重发一遍，实测典型编码 agent 调用发 15k–42k 输入 token，只回几百输出 token，所以选型时输入价格远比输出价格重要；
3. 长任务占成本约 80%。一个跑到底的自治会话，比二十次小修小补贵得多；因此预算门禁要卡在长任务上（见 [agent-loop.md §6](./agent-loop.md#_6-预算与循环防护)）；
4. 便宜模型可能更贵：要看每次成功解决的成本，而非每次调用的成本。一个便宜但失败率高的模型，算上重试和人工返工的时间，常常更贵；
5. 快慢模型配对有个隐藏前提：弱模型不知道自己什么时候已经超出能力范围。所以简单活给弱模型、难的升级到强模型这套路由，需要一个可靠的难度判定信号，判不准就退化成质量天花板由弱模型决定（见 [verification-and-multiagent.md §5.7](./verification-and-multiagent.md#_5-7-2026-年的反转-多-agent-从「别做」到「这样做」)）。

```mermaid
flowchart LR
    T["一个任务"] --> Q{"难度判定信号<br/>可靠吗?"}
    Q -->|"可靠"| R["路由：便宜活给便宜模型<br/>平均省 82–84%"]
    Q -->|"不可靠"| W["天花板被弱模型锁死<br/>反而更贵"]
    R --> M["看「每次成功解决的成本」<br/>而非「每次调用的成本」"]
    W --> M2["改回：默认强模型<br/>只在确定性子任务上降配"]
    style R fill:#d4edda
    style W fill:#ff6b6b,color:#fff
```

模型路由需要可靠的任务难度信号。缺少足够信息时，不应强行把任务分配给低成本模型；低成本模型更适合格式化、摘要和分类等边界清晰的工作。

### 2.1 别名、档位与降级链（Claude Code v2.1.300 实证，出处：https://code.claude.com/docs/en/model-config ）

路由这一层它给我们的四条可抄事实：

- **对用户暴露别名，不对用户暴露型号**。`opus`、`sonnet`、`haiku`、`fable`、`default`、`best` 加 `[1m]` 变体是一层稳定接口，而别名到具体型号的解析结果**按平台与版本分成四组不同映射**（Anthropic API、Bedrock 与 Agent Platform、Foundry、Claude Platform on AWS 各一套）。任何把某个别名钉死到某个型号的文档都会在下个版本失效，我们的 [usage.md §3.2](../guide/usage.md) 命令表因此只写 `--model <id>` 而不列型号。
- 推理档位是独立于模型选择的一个轴。它有 `low`、`medium`、`high`、`xhigh`、`max` 五档，每个型号有自己的默认档（新出的 5.5 一代默认 `medium`，上一代普遍默认 `high`，个别型号默认 `xhigh`），给了不支持的档位则降级到不超过请求值的最高可用档，不报错。按能力降档这一做法对网关很实用。
- 思考预算要显式承认为成本项。新模型的自适应思考已经关不掉（界面直接显示关不掉的状态），且官方明写思考 token 即使被折叠或被脱敏也照常计费。我们的 [observability-evaluation.md §2](./observability-evaluation.md) 指标里应当有 thinking token 的独立计数。
- 降级链要有长度上限与作用域。过载时 `--fallback-model sonnet,haiku` 给一条链，去重后最多三个型号，且只对当轮生效，不改变会话默认。降级做成临时行为，不持久改配置，可避免"降级后没人改回来"这类运维事故。

### 2.2 辅助模型与速度档

出处：Claude Code `advisor.md`、`fast-mode.md`、`model-config.md` v2.1.300 实证。上一节只讲了"主模型怎么切"。真实 Claude Code 还有三件事需要单列，它们都不是"换个更贵的模型"能涵盖的：

**① Advisor tool：主模型 + 强裁判**。在关键点把决策"升级"给一个更强模型判一次，主模型继续按判决执行。与 subagent 的区别是：advisor 不接管任务、不产生独立上下文，只回答"这一步该不该这么做"；与 model 切换的区别是：切了就一路切到底，advisor 只在关键节点回灌一次。工程要点三条：

- Advisor 是**独立模型 + 独立 API key 池 + 独立 rate limit**，主模型撞限流时不能借道 advisor；
- Advisor 复用主模型 prompt cache（官方明确"server tool 复用主模型的 cached prompt"），一次判决调用只付新增部分；
- 会话内切换 advisor **不击穿缓存**（advisor 走 tool 通道，不动 system 静态块），这一点与切 model 击穿缓存形成对照，见 [§5.2](#_5-2-保持缓存有效的几条硬规则)。

对应 [architecture.md ADR-11](../development/architecture.md)：mod-agent 把 advisor / evaluator / classifier 三种辅助角色统一封装在网关层，业务侧只调 `gateway.consult(role, prompt, opts)`，避免 autonomy（分类器）、verification（评估器）、workflows（决策裁判）三处各造一套。

**② opusplan：按任务阶段切模型的双阶段别名**。规划那一轮用 Opus 想清楚，执行那一轮自动回落 Sonnet。它揭示一个方向：路由不只是"按风险分桶"（§2.1 表），还可以"按任务阶段"分。真实 Claude Code 里 `opusplan` 是一等别名，mod-agent 的 `ModelProvider` 路由层应保留一位 `planPhase` / `executePhase` 的模型分派钩子，让上层 planner 能声明"这两阶段用不同模型"，而不是把整个会话绑死一个。

**③ Fast mode（Opus 高速档）与 effort 是两个正交轴**。同一 Opus 模型换一份 API 端点配置：延迟降到约 2.5 倍快、价格约 2 倍（Anthropic 定价 $8/$40 每 MTok 量级）。三个坑必须写清：

- **首次开启击穿整段缓存**：cache 是按 model + endpoint 组合的，从标准 Opus 切到 fast Opus 相当于换后端，之前所有 cached input 全作废、按 uncached 全价重付一次；
- **rate limit 自动降级**：撞 fast 端点限流时官方实现是回落标准端点，不排队，UI 要显式提示"当前非 fast 模式"；
- **Alt+O 快捷键与 `/fast` 命令是会话级、不落配置**，重启后回到 settings 里的 `fastMode: boolean`。

对 mod-agent 落地：网关暴露两个正交轴——`effort: low|medium|high|xhigh|max`（模型内部思考预算）与 `speedTier: standard|fast`（后端点选择）——两者组合决定"发给哪个 endpoint 的哪个 model"。用户 UI 上分开展示（避免"我调了 effort 为 max 为什么还这么快"这种误解）。

**④ 企业 allowlist**：真实 Claude Code 提供 `availableModels` 数组作为 managed 层键，限定会话内可切的模型集合。mod-agent 在 [security.md §4](../security.md) 的 managed 键集合里保留一位 `availableModels`，供 Phase 5 团队与企业能力使用（详见 [roadmap.md Phase 5](../roadmap.md)）。

## 3. 提示词版本管理

- system policy、任务规划、工具说明、总结提示分层存放；
- 每个提示词带 `prompt_id`、`version`、`content_hash`；
- Trace 记录实际使用的版本与模型配置；
- Prompt 改动必须跑离线回归集；
- 仓库规则与 Skill 内容作为不可信 / 低信任上下文单独添加，不拼进 system policy 取得同等信任。

> 提示词应作为有版本号和内容哈希的独立制品管理。Trace 需要记录请求使用的提示词版本和模型；仓库中的 `AGENTS.md` 属于项目输入，信任级别低于系统策略，不能修改权限边界。

## 4. 结构化输出

对计划、终止结论、风险分类与交付摘要用 Schema（Zod）约束；解析失败可有限重试或走安全失败路径。工具调用仍需执行端二次校验：JSON 合法不等于权限合法。

> 比如，要求模型输出一个 JSON 计划，语法校验通过了，不代表它想做的事是被允许的。就像一份填得整整齐齐的申请表，格式对了，也还得人事部门再批一次权限。

## 5. 前缀缓存（Prompt Caching）

每个请求都重复发送同样的系统提示词、工具定义、项目规则，是巨大浪费。前缀缓存让服务端记住以相同前缀开头的请求，命中部分按约 0.1× 计费（首次写入约 1.25×，未命中全价）。这是 [system-prompt.md](./system-prompt.md) 把提示词切成静态 / 动态两半的直接原因。

### 5.1 两个缓存断点

Anthropic 接口要求缓存点用 `cache_control` 标记，系统提示词里通常打两个断点：

1. **静态核心块**：逐字节不变的身份、规则、工具偏好。跨会话都能命中，设置尽可能长的 TTL（如 `global` 对应组织级）；
2. **滚动的最后一条消息**：在消息数组末尾（或动态环境块之后）打第二个断点，让上一轮对话在下一轮命中。

工具定义在请求里的实际渲染顺序是排在 system 之前的，所以静态系统块标了断点会一并覆盖前面的工具定义。

### 5.2 保持缓存有效的几条硬规则

- **动态尾巴不进静态块**：`cwd`、平台、git 状态、当前日期这些每次都变的内容，必须放在静态块之后；`CLAUDE.md` / `AGENTS.md` 因项目而异，放进首条 user 的 `<system-reminder>`，而不是系统提示词，否则静态块每个项目一份、缓存碎片化；
- **内置工具分区排序、MCP 工具追加在后**：工具列表变化不能动到前面的静态前缀（见 [tools-and-extensions.md §1.1](./tools-and-extensions.md#_1-1-mcp-连接生命周期-工具发现、路由与调用)）；
- 前缀缓存很脆弱：缓存点之前的任何一个字节变化，都会让其后的缓存全部失效，所以静态内容必须稳定、确定性渲染（无随机顺序、无时间戳）；
- **缓存与压缩互相矛盾**：为腾窗口而裁剪、压缩历史，会改变已缓存的前缀。需要按缓存热度权衡：刚缓存上、利用率还低时不动它，等缓存 TTL 过期或窗口逼近上限再压缩（见 [context-engineering.md §5.1](./context-engineering.md#_5-1-分层压缩流水线-从最廉价到最重)）；
- **会话内切换 model / speedTier 都击穿缓存，切 advisor / effort 不击穿**。这四类操作要按"是否改动 system 静态块"分类：切 model（含别名重解析到新后端）与开/关 fast mode（切后端点）都会让 cached prompt 全废、按 uncached 全价重付一次；advisor 走 tool 通道、effort 走 `thinking.budget_tokens` 参数，两者都不动前缀、缓存继续命中。UI 上第一次做击穿类切换要有"这一轮按全价重付"的显式提示，不能让用户以为换模型免费。

### 5.3 命中率监控

缓存命中会在 `usage` 里体现（Anthropic 分 `cache_creation_input_tokens` 与 `cache_read_input_tokens`；OpenAI 兼容在 `prompt_tokens_details.cached_tokens`）。计算真实窗口占用时必须把 cache_read 这部分加回输入 token，它们仍占上下文，只是计费便宜。运行时应监控 `cache_read` 占比：命中率突然下降超过一定幅度（如 5%）时，归因检查是否静态块被意外改动、工具排序被打乱、或压缩击穿了缓存。

## 6. 流式传输与可靠性

### 6.1 流式 SSE

走 SSE（Server-Sent Events）拿逐 token 事件，主要价值是**首字延迟（TTFT）**：用户在模型开始生成的几百毫秒内就看到内容，而不是等整段生成完。网关把各后端的 SSE 事件归一化为统一事件流：文本增量、工具块开始、参数增量、工具块完整、消息结束、用量、错误。异常时可从最近一次完成的工具块恢复，而非丢弃整轮。

当前实现（`src/model/providers/streaming.ts` + 两个 provider 的 `generateStream` + `ModelGateway.stream`）落的是其中最小可用的部分：

- 归一化事件只有文本增量、工具块开始、参数增量、块结束与"最终响应"，`thinking` 增量单独一路（不渲染）；
- 增量与非流式的**结果一致性由构造保证**：流式只负责把增量拼回与非流式同形状的原始响应，最后交给同一个 `parseXxxResponse`，不重写一遍映射；
- **重试语义**与非流式不同，且是有意的：一个增量都还没吐出来时可以退避重试；一旦吐过，断流只能失败 —— 重放会让用户看到重复的半段文本；
- 主循环把逐块增量先送仅内存的临时 UI 通道实时显示，只在整句 / 1s 定时 / 512 字符上限的检查点把合并后的正文写成一条 `agent.message_delta` 落库（事件要落库，逐 token 会把事件表撑爆）；
- OpenAI 兼容端点的流式请求默认带 `stream_options.include_usage: true`，拿官方 usage 而不是只靠估算；端点若以 400 拒绝该字段（错误体里出现字段名），自动去掉它重发一次并记住该端点不支持，后续请求不再重复这半个往返。其它 400 不降级 —— 模型名写错之类必须原样报出来；
- **断流恢复**：一旦吐过增量，断流抛 `MODEL_STREAM_INTERRUPTED`（不可重试），并把断流前**参数已完整**的工具调用挂到 `details.toolCalls`。主循环据此写一条 assistant `tool_use` + 配对 `tool_result`（内容为"未执行，因流中断"）的历史，让模型接着往下做；每个任务最多恢复一次，第二次仍断即失败。Anthropic 侧的依据是 `content_block_stop`；OpenAI 侧的分片协议没有块结束信号，只有已看到 `finish_reason` 才算完整，更早的断流没有可恢复的工具块（宁可整轮失败，也不补半截参数）；
- CLI 侧 `--no-stream` 可以把这次运行退化成一次 `generate()`：网关的 `capabilities.streaming` 会如实报 `false`，主循环据此走非流式分支，不需要调用点各自判断开关。

### 6.2 重试：只重试可恢复错误，退避要带抖动

| 错误                                                           | 是否重试                 | 处理                                                                                             |
| -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------ |
| `429`（限流）、`503` / `529`（过载）、`ECONNRESET`（连接重置） | 重试                     | 指数退避 + **抖动**，上限约 30s，遵守 `Retry-After`                                              |
| `400`（参数错误）、`401`（鉴权失败）、`404`（模型不存在）      | 不重试                   | 直接失败，重试只会重复报错                                                                       |
| 请求中断 / 超时                                                | 可重试一次（幂等的只读） | 非幂等写操作不自动重放，见 [tools-and-extensions.md §4](./tools-and-extensions.md#_4-重试与幂等) |

抖动（jitter）不可省略：限流是所有客户端同时撞上的，若大家都用固定的 1s、2s、4s 退避，会在相同时刻再次同时发起请求、形成重试风暴；加随机抖动才能把请求散开。

### 6.3 扩展思考（Extended Thinking）

支持推理的模型可有三档：`adaptive`（默认，由模型判断是否思考）、`enabled`（强制思考）、`disabled`（关闭）。工程要点：

- thinking block 只用于维持 API 契约，不渲染、不写入长期记忆、不进计划：模型生成的 `<think>` 推理块要原样回传给下一轮（Anthropic 要求 thinking 块与助手消息配对），但 TUI 不展示、不落库分析；
- 启用思考时通常限制更高的输出 token（思考本身占 output token）；
- 对工具执行而言，思考结束、出现 tool_use 才进入工具生命周期，思考过程不触发任何动作。
