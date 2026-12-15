/**
 * 内置模型预设：把"接一家"从填五个字段降成填一个 id。
 *
 * 预设只是**默认值**，不是白名单 —— `models add --preset deepseek --model xxx`
 * 里显式给的参数永远覆盖预设，用户也可以完全不用预设、手写全部字段。
 *
 * 两条自律：
 * - **不写价格**。预设里塞价格等于替服务商报价，改了价没人会回来同步；
 *   窗口可以写（它影响压缩阈值，填小了是安全方向）；
 * - **不写需要账号级参数的东西**。Azure 的 baseUrl 含部署名与资源名，
 *   放进来只会让用户复制到一个必然 404 的地址 —— 它留在文档示例里。
 */

import type { ModelAuthStyle } from '../shared/transport'
import type { ModelProfile } from './profiles'

export interface ModelPreset {
  /** `mod models add --preset <id>` 用的短名。 */
  id: string
  /** 给 `models presets` 表格展示的品牌名。 */
  name: string
  provider: ModelProfile['provider']
  model: string
  baseUrl: string
  authRequired: boolean
  authStyle?: ModelAuthStyle
  contextWindowTokens?: number
  allowPrivateNetwork?: boolean
  /** 一句话说明：接的是什么、有什么坑。 */
  note: string
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    baseUrl: 'https://api.anthropic.com',
    authRequired: true,
    authStyle: 'x-api-key',
    contextWindowTokens: 200_000,
    note: '原生 Messages 协议；走官方代理时把 baseUrl 换成代理地址即可',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    provider: 'openai-compat',
    model: 'gpt-4.1',
    baseUrl: 'https://api.openai.com/v1',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 1_000_000,
    note: 'Chat Completions；o 系列 / gpt-5 的 max_tokens 字段名会自动切换',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    provider: 'openai-compat',
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 128_000,
    note: '兼容端点，按对话计费；推理模型用 deepseek-reasoner',
  },
  {
    id: 'qwen',
    name: '通义千问 / DashScope',
    provider: 'openai-compat',
    model: 'qwen3-coder-plus',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 256_000,
    note: '必须走 compatible-mode 路径；原生 DashScope 协议不支持',
  },
  {
    id: 'kimi',
    name: 'Moonshot / Kimi',
    provider: 'openai-compat',
    model: 'kimi-k2',
    baseUrl: 'https://api.moonshot.cn/v1',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 256_000,
    note: '长上下文友好；模型 id 随版本变化，必要时用 --model 覆盖',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    provider: 'openai-compat',
    model: 'glm-4.6',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 128_000,
    note: '兼容端点路径是 /api/paas/v4，不是 /v1',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    provider: 'openai-compat',
    model: 'gemini-2.5-pro',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 1_000_000,
    note: '只支持 OpenAI 兼容层；原生 generateContent 与 OAuth 免费额度不支持',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    provider: 'openai-compat',
    model: 'anthropic/claude-sonnet-4',
    baseUrl: 'https://openrouter.ai/api/v1',
    authRequired: true,
    authStyle: 'bearer',
    note: '模型 id 是 厂商/型号 形式；可用 --header 追加 HTTP-Referer 等统计头',
  },
  {
    id: 'groq',
    name: 'Groq',
    provider: 'openai-compat',
    model: 'llama-3.3-70b-versatile',
    baseUrl: 'https://api.groq.com/openai/v1',
    authRequired: true,
    authStyle: 'bearer',
    contextWindowTokens: 128_000,
    note: '低延迟推理；模型名随上架情况变化',
  },
  {
    id: 'ollama',
    name: 'Ollama（本机）',
    provider: 'openai-compat',
    model: 'qwen2.5-coder:7b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    authRequired: false,
    authStyle: 'none',
    allowPrivateNetwork: true,
    note: '匿名本地端点；models test 需要 --allow-private-network（预设已带上）',
  },
]

export function findModelPreset(id: string): ModelPreset | undefined {
  const normalized = id.trim().toLowerCase()
  return MODEL_PRESETS.find((preset) => preset.id === normalized)
}

/** 报错时把可选值直接列出来，省一次 `models presets`。 */
export function presetIds(): string {
  return MODEL_PRESETS.map((preset) => preset.id).join(' | ')
}
