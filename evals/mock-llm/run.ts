#!/usr/bin/env node
/**
 * Mock LLM 端到端测试：真实执行构建产物 CLI，对接本地 mock-llm/server.ts。
 *
 * 与 `evals/run.ts` 的区别：
 * - `pnpm run eval` 走 `--script`（ScriptedProvider），跳过 HTTP 与协议适配层；
 * - 本脚本走真实 HTTP + SSE，覆盖 `openai-compat` / `anthropic` 两个 provider 的请求拼装、
 *   流式分片解析、工具调用回灌、鉴权失败、429 重试与 400 错误注入，不联网、不用真实 API Key；
 * - 从 8 号场景起改为"配置在 settings.json 的 mock 档案"驱动（activeProfile + profiles +
 *   credentials.json），不再用 --provider / --base-url / --model 命令行参数，
 *   覆盖 ~/.mod 配置文件加载、权限规则（allow / deny / ask）、权限档位、计划模式、
 *   工具集（读写/搜索/符号/影响面/测试/命令/Git/计划）、预算、CLI 子命令与 worktree 隔离。
 *
 * 每个场景独立临时工作区（src/math.js 带 bug）与独立 HOME，不读取也不写真实 ~/.mod。
 * 产物（工作区、CLI stdout/stderr、mock 请求日志、report.json）落在仓库 artifacts/eval-mock/。
 * 用法：pnpm run eval:mock（或 dist 已构建时 node evals/mock-llm/run.ts [--json]）
 * 逐场景流式打印进度；失败退出码 1。
 */
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import chalk from 'chalk'
import { parseArgs } from '../lib/args.ts'
import {
  archiveReport,
  compareToBaseline,
  formatComparison,
  readBaseline,
  writeBaseline,
} from '../lib/results.ts'
import { startMockServer } from './server.ts'
import type { MockRoute, MockServer, MockRequestRecord } from './server.ts'
import type { EvalResultSummary } from '../lib/results.ts'

const SUITE = 'mock-llm'
const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'main.js')
const artifactsDir = path.join(repoRoot, 'artifacts', 'eval-mock')
const mcpFixtureEntry = path.join(repoRoot, 'evals', 'mock-llm', 'mcp-stdio-server.ts')
const API_KEY = 'sk-mock-mod-agent-1234567890'

const BUGGY_MATH = `export function add(a, b) {
  return a - b
}
`
const TEST_FILE = `import test from "node:test"
import assert from "node:assert/strict"
import { add } from "../src/math.js"

test("add sums two numbers", () => {
  assert.equal(add(2, 3), 5)
})
`
const PACKAGE_JSON = JSON.stringify(
  { name: 'mod-agent-mock-lab', private: true, type: 'module', scripts: { test: 'node --test' } },
  null,
  2,
)

interface Paths {
  caseDir: string
  workspace: string
  home: string
}

interface Meta extends Paths {
  baseUrl: string
}

interface CliResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

interface TaskWarningPayload {
  reason?: string
  folded?: number
  summarized?: boolean
}

/** CLI 的 json / stream-json 输出行，以及 task.warning 事件载荷的可访问字段。 */
interface JsonDoc {
  type?: string
  subtype?: string
  is_error?: boolean
  result?: string
  task_id?: string
  total_cost_usd?: number
  changed_files?: unknown[]
  permission_denials?: { toolName?: unknown }[]
  pending_approval?: { tool?: unknown }
  reason?: string
  folded?: number
  summarized?: boolean
  payload?: TaskWarningPayload
  [key: string]: unknown
}

interface ScenarioCtx extends Meta {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  requests: MockRequestRecord[]
  mathJs: string
  read: (rel: string) => string | undefined
  json: JsonDoc | undefined
}

interface ScenarioResult extends EvalResultSummary {
  exit: number | null
  durationMs: number
  requests: number
  failures: string[]
  stderrTail?: string
}

type TurnSpec = Record<string, unknown>

interface ScenarioDef {
  name: string
  args: (ctx: Meta) => string[]
  env?: (ctx: Meta) => Record<string, string>
  check?: (ctx: ScenarioCtx, failures: string[]) => void
  after?: (ctx: ScenarioCtx, failures: string[]) => void | Promise<void>
  before?: (mock: MockServer) => void
  files?: Record<string, string> | ((ctx: Paths) => Record<string, string>)
  turns?: TurnSpec[] | ((ctx: { workspace: string }) => TurnSpec[])
  routes?: MockRoute[] | ((ctx: Paths) => MockRoute[])
  settings?: Record<string, unknown> | ((ctx: Meta) => Record<string, unknown>)
  credentials?: Record<string, unknown> | ((ctx: Meta) => Record<string, unknown>)
  git?: boolean
}

interface ProfileEntry {
  provider: string
  model: string
  baseUrl: string
  authRequired: boolean
  allowPrivateNetwork: boolean
  [key: string]: unknown
}

interface UserSettings {
  activeProfile: string
  profiles: Record<string, ProfileEntry>
  mode: string
  permissionMode: string
  [key: string]: unknown
}

type McpServerConfig = {
  transport: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
}

interface TrustEntry {
  workspaceRoot: string
  serverName: string
  fingerprint: string
}

interface CliArgsOverrides {
  workspace: string
  baseUrl: string
  provider?: string
  model?: string
  prompt?: string
  permissionMode?: string
  outputFormat?: string
}

function prepareCaseDir(name: string): Paths {
  const caseDir = path.join(artifactsDir, name)
  const workspace = path.join(caseDir, 'workspace')
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  fs.mkdirSync(path.join(workspace, 'test'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'src', 'math.js'), BUGGY_MATH, 'utf8')
  fs.writeFileSync(path.join(workspace, 'test', 'math.test.js'), TEST_FILE, 'utf8')
  fs.writeFileSync(path.join(workspace, 'package.json'), PACKAGE_JSON, 'utf8')
  // 工作区外的文件：给路径逃逸用例验证 PathGuard 用
  fs.writeFileSync(path.join(caseDir, 'outside-secret.txt'), 'TOP_SECRET_OUTSIDE\n', 'utf8')
  const home = path.join(caseDir, 'home')
  fs.mkdirSync(home, { recursive: true })
  return { caseDir, workspace, home }
}

function initGitRepo(workspace: string): void {
  const run = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} 失败：${result.stderr || String(result.error)}`)
    }
  }
  run(['init'])
  run(['config', 'user.name', 'Mock Eval'])
  run(['config', 'user.email', 'mock-eval@example.invalid'])
  run(['config', 'commit.gpgsign', 'false'])
  run(['add', '-A'])
  run(['commit', '-m', 'chore: initial workspace'])
}

function gitOutput(workspace: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
  return (result.stdout ?? '').trim()
}

function runCli(
  args: string[],
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => (stdout += d))
    child.stderr?.on('data', (d: string) => (stderr += d))
    const timer = setTimeout(() => {
      stderr += '\n[mock-eval] CLI 超时，强制结束子进程\n'
      child.kill()
    }, 60_000)
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

/** 隔离 HOME：不读真实 Key、不写真实 ~/.mod 状态库与信任记录。 */
function baseEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.MOD_AGENT_PROVIDER
  delete env.MOD_AGENT_MANAGED_SETTINGS
  delete env.OPENAI_BASE_URL
  delete env.ANTHROPIC_BASE_URL
  delete env.OPENAI_API_KEY
  delete env.ANTHROPIC_API_KEY
  env.USERPROFILE = home
  env.HOME = home
  return { ...env, ...extra }
}

function tryParseJson(text: string): JsonDoc | undefined {
  try {
    return JSON.parse(text) as JsonDoc
  } catch {
    return undefined
  }
}

function expect(failures: string[], condition: unknown, message: string): void {
  if (!condition) failures.push(message)
}

/** 递归替换 turn / 文件模板里的 `{{root}}`。 */
function replaceTemplates<T>(value: T, replacements: Record<string, string>): T {
  if (typeof value === 'string') {
    let out: string = value
    for (const [key, replacement] of Object.entries(replacements)) {
      out = out.split(`{{${key}}}`).join(replacement)
    }
    return out as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => replaceTemplates(item, replacements)) as unknown as T
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        replaceTemplates(item, replacements),
      ]),
    ) as unknown as T
  }
  return value
}

/** 组装一次 headless CLI 调用的通用参数（命令行覆盖方式）；各场景只覆盖差异项。 */
function cliArgs({
  workspace,
  baseUrl,
  provider = 'openai-compat',
  model = provider === 'anthropic' ? 'mock-claude' : 'mock-gpt',
  prompt = '修复 src/math.js 中的 add 函数',
  permissionMode = 'acceptEdits',
  outputFormat = 'json',
}: CliArgsOverrides): string[] {
  const baseUrlArg = provider === 'anthropic' ? baseUrl : `${baseUrl}/v1`
  return [
    '-C',
    workspace,
    '-p',
    prompt,
    '--provider',
    provider,
    '--base-url',
    baseUrlArg,
    '--model',
    model,
    '--mode',
    'edit',
    '--permission-mode',
    permissionMode,
    '--bare',
    '--output-format',
    outputFormat,
    '--no-tui',
  ]
}

/**
 * 只依赖 ~/.mod/settings.json 的调用参数：不给 --provider / --base-url / --model / --permission-mode，
 * 全部由 user settings 层与 activeProfile 决定。
 */
function settingsArgs(
  ctx: { workspace: string },
  { prompt = '修复 src/math.js 中的 add 函数并说明修改' }: { prompt?: string } = {},
): string[] {
  return ['-C', ctx.workspace, '-p', prompt, '--bare', '--output-format', 'json', '--no-tui']
}

/** 生成用户级 settings.json：activeProfile 指向本地 mock 档案（OpenAI 兼容协议）。 */
function mockProfileSettings(baseUrl: string, extra: Record<string, unknown> = {}): UserSettings {
  return {
    activeProfile: 'mock',
    profiles: {
      mock: {
        provider: 'openai-compat',
        model: 'mock-gpt',
        baseUrl: `${baseUrl}/v1`,
        authRequired: true,
        allowPrivateNetwork: true,
      },
    },
    mode: 'edit',
    permissionMode: 'acceptEdits',
    ...extra,
  }
}

/** 生成用户级 settings.json：activeProfile 指向本地 mock 档案（Anthropic 协议）。 */
function mockAnthropicSettings(baseUrl: string, extra: Record<string, unknown> = {}): UserSettings {
  return {
    activeProfile: 'mock-anthropic',
    profiles: {
      'mock-anthropic': {
        provider: 'anthropic',
        model: 'mock-claude',
        baseUrl,
        authRequired: true,
        allowPrivateNetwork: true,
      },
    },
    mode: 'edit',
    permissionMode: 'acceptEdits',
    ...extra,
  }
}

const READ_EDIT_FINAL_TURNS = [
  { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
  {
    tool: 'repo.edit_file',
    input: {
      path: '{{root}}/src/math.js',
      oldString: 'return a - b',
      newString: 'return a + b',
    },
  },
  { text: '已修复 src/math.js：add 函数原实现为 a - b，已改为 a + b。' },
]

const DENIED_EDIT_TURNS = [
  { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
  {
    tool: 'repo.edit_file',
    input: {
      path: '{{root}}/src/math.js',
      oldString: 'return a - b',
      newString: 'return a + b',
    },
  },
  { text: '修改被权限策略拒绝，文件保持原样。' },
]

const TOUCH_SCRIPT = `import { writeFileSync } from "node:fs"
writeFileSync("out.txt", "ok\\n")
`

const COMPACT_README = `# Mock Lab

${'lorem ipsum dolor sit amet consectetur adipiscing elit\n'.repeat(40)}`

/** 用户级配置落盘：settings.json + credentials.json（测试永远用临时 HOME）。 */
function writeUserConfig(home: string, settings: unknown, credentials: unknown): void {
  if (!settings && !credentials) return
  const dir = path.join(home, '.mod')
  fs.mkdirSync(dir, { recursive: true })
  if (settings) {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      `${JSON.stringify(settings, null, 2)}\n`,
      'utf8',
    )
  }
  if (credentials) {
    fs.writeFileSync(
      path.join(dir, 'credentials.json'),
      `${JSON.stringify(credentials, null, 2)}\n`,
      'utf8',
    )
  }
}

/** MCP 测试对端的配置：指向 evals/mock-llm/mcp-stdio-server.ts，探针落场景目录。 */
function mockMcpServer(caseDir: string): McpServerConfig {
  return {
    transport: 'stdio',
    command: process.execPath,
    args: [mcpFixtureEntry],
    env: { MCP_PROBE_FILE: path.join(caseDir, 'mcp-probe.jsonl') },
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableValue(record[key])]),
  )
}

/**
 * 复刻 src/mcp/trust.ts 的配置指纹（sha256 of stable JSON）：
 * Zod 解析后的 stdio 配置含默认 args/env/timeoutMs，指纹按展开后的有效配置计算。
 */
function mcpTrustEntry(
  workspace: string,
  serverName: string,
  config: Record<string, unknown>,
): TrustEntry {
  const effective = { transport: 'stdio', args: [], env: {}, timeoutMs: 10000, ...config }
  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(stableValue({ serverName, config: effective })))
    .digest('hex')
  return { workspaceRoot: fs.realpathSync(workspace), serverName, fingerprint }
}

/** 从 stream-json 输出里解析事件行。 */
function parseEventLines(text: string): JsonDoc[] {
  return text
    .split('\n')
    .map((line) => tryParseJson(line.trim()))
    .filter((event): event is JsonDoc => event !== undefined)
}

/* ------------------------------- 场景 ------------------------------- */

const scenarios: ScenarioDef[] = [
  {
    name: '1-openai-stream-edit',
    // 默认流式；openai-compat；acceptEdits 允许无 TTY 下写文件
    args: (ctx) => cliArgs({ ...ctx, prompt: '修复 src/math.js 中的 add 函数并说明修改' }),
    env: () => ({ OPENAI_API_KEY: API_KEY }),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(failures, ctx.json?.type === 'result', 'stdout 不是单个 result JSON')
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success，实际 ${ctx.json?.subtype}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('已修复'),
        `result 应包含「已修复」：${ctx.json?.result}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      expect(failures, !ctx.mathJs.includes('return a - b'), 'math.js 仍残留旧实现')
      expect(
        failures,
        Array.isArray(ctx.json?.changed_files) &&
          ctx.json.changed_files.some((f) => String(f).endsWith(path.join('src', 'math.js'))),
        `changed_files 应包含 src/math.js：${JSON.stringify(ctx.json?.changed_files)}`,
      )

      const reqs = ctx.requests
      expect(
        failures,
        reqs.length === 3,
        `mock 应收到 3 次请求（read → edit → final），实际 ${reqs.length}`,
      )
      expect(
        failures,
        reqs.every((r) => r.path === '/v1/chat/completions'),
        '请求路径应全是 /v1/chat/completions',
      )
      expect(
        failures,
        reqs.every((r) => r.authOk === true),
        '所有请求都应携带正确的 Bearer Key',
      )
      expect(
        failures,
        reqs.every((r) => r.body.stream === true),
        '默认应走流式（body.stream === true）',
      )
      expect(failures, reqs[0]?.body.messages?.[0]?.role === 'system', '首条消息应为 system prompt')
      expect(
        failures,
        Array.isArray(reqs[0]?.body.tools) &&
          reqs[0].body.tools.some((t) => t.function?.name === 'repo.read_file') &&
          reqs[0].body.tools.some((t) => t.function?.name === 'repo.edit_file'),
        '请求体应声明 repo.read_file / repo.edit_file 工具',
      )
      expect(
        failures,
        reqs[1]?.lastToolResultText?.includes('a - b') ?? false,
        `第 2 次请求应带回 read_file 的工具结果：${JSON.stringify(reqs[1]?.lastToolResultText)}`,
      )
      expect(
        failures,
        reqs[2]?.lastToolResultText?.includes('Edited') ?? false,
        `第 3 次请求应带回 edit_file 的成功结果：${JSON.stringify(reqs[2]?.lastToolResultText)}`,
      )
    },
  },
  {
    name: '2-openai-nonstream-edit',
    args: (ctx) => [...cliArgs(ctx), '--no-stream'],
    env: () => ({ OPENAI_API_KEY: API_KEY }),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success，实际 ${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      const reqs = ctx.requests
      expect(failures, reqs.length === 3, `mock 应收到 3 次请求，实际 ${reqs.length}`)
      expect(
        failures,
        reqs.every((r) => r.body.stream === undefined),
        '--no-stream 时不应带 body.stream',
      )
      expect(
        failures,
        reqs.every((r) => r.authOk === true),
        '所有请求都应鉴权成功',
      )
    },
  },
  {
    name: '3-openai-headless-default-deny',
    // headless + default 权限档：没有审批人，写操作应被拒绝且文件不变
    args: (ctx) => cliArgs({ ...ctx, permissionMode: 'default' }),
    env: () => ({ OPENAI_API_KEY: API_KEY }),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0（任务完成但被拒绝），实际 ${ctx.code}`)
      expect(failures, ctx.mathJs.includes('return a - b'), `math.js 不应被修改：${ctx.mathJs}`)
      expect(
        failures,
        Array.isArray(ctx.json?.permission_denials) &&
          ctx.json.permission_denials.some((d) => d.toolName === 'repo.edit_file'),
        `permission_denials 应记录 repo.edit_file：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('修改未生效'),
        `模型收到的应是拒绝结果：${ctx.json?.result}`,
      )
      expect(
        failures,
        ctx.requests[2]?.lastToolResultText?.includes('TOOL_PERMISSION_DENIED') ?? false,
        `第 3 次请求应带回 TOOL_PERMISSION_DENIED：${JSON.stringify(ctx.requests[2]?.lastToolResultText)}`,
      )
    },
  },
  {
    name: '4-openai-auth-failure',
    // 虚拟 Key 故意传错：mock 返回 401，CLI 应直接失败且不重试
    args: (ctx) => cliArgs(ctx),
    env: () => ({ OPENAI_API_KEY: 'sk-wrong-key' }),
    check(ctx, failures) {
      expect(failures, ctx.code === 1, `退出码应为 1，实际 ${ctx.code}`)
      expect(failures, ctx.json?.is_error === true, 'json 输出应标记 is_error')
      expect(
        failures,
        ctx.json?.subtype === 'error_during_execution',
        `subtype 应为 error_during_execution，实际 ${ctx.json?.subtype}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('HTTP 401'),
        `result 应包含 HTTP 401：${ctx.json?.result}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('invalid api key'),
        `result 应包含 mock 返回的错误信息：${ctx.json?.result}`,
      )
      expect(failures, ctx.requests.length === 1, `401 不应重试，实际请求数 ${ctx.requests.length}`)
      expect(failures, ctx.requests[0]?.authOk === false, 'mock 应看到错误的 Key')
      expect(failures, ctx.mathJs.includes('return a - b'), 'math.js 不应被修改')
    },
  },
  {
    name: '5-anthropic-stream-edit',
    args: (ctx) => cliArgs({ ...ctx, provider: 'anthropic' }),
    env: () => ({ ANTHROPIC_API_KEY: API_KEY }),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success，实际 ${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      const reqs = ctx.requests
      expect(failures, reqs.length === 3, `mock 应收到 3 次请求，实际 ${reqs.length}`)
      expect(
        failures,
        reqs.every((r) => r.path === '/v1/messages'),
        '请求路径应全是 /v1/messages',
      )
      expect(
        failures,
        reqs.every((r) => r.authOk === true),
        '所有请求都应携带正确的 x-api-key',
      )
      expect(
        failures,
        reqs.every((r) => r.headers['anthropic-version'] === '2023-06-01'),
        '请求应带 anthropic-version: 2023-06-01',
      )
      expect(
        failures,
        reqs.every((r) => r.body.stream === true),
        '应走流式（body.stream === true）',
      )
      expect(
        failures,
        Array.isArray(reqs[0]?.body.tools) &&
          reqs[0].body.tools.some((t) => t.name === 'repo.read_file' && t.input_schema),
        'Anthropic 请求体应使用 input_schema 声明工具',
      )
      expect(
        failures,
        typeof reqs[0]?.body.system === 'string' && reqs[0].body.system.length > 0,
        'Anthropic 请求体应有独立 system 字段',
      )
      expect(
        failures,
        reqs[2]?.lastToolResultText?.includes('Edited') ?? false,
        `第 3 次请求应带回 edit_file 的成功结果：${JSON.stringify(reqs[2]?.lastToolResultText)}`,
      )
    },
  },
  {
    name: '6-openai-429-retry',
    before(scenarioMock) {
      scenarioMock.failNext(1) // 第一个推理请求返回 429，验证退避重试
    },
    args: (ctx) => cliArgs(ctx),
    env: () => ({ OPENAI_API_KEY: API_KEY }),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success，实际 ${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      expect(
        failures,
        ctx.requests.length === 4,
        `应多出 1 次重试请求（共 4 次），实际 ${ctx.requests.length}`,
      )
      expect(
        failures,
        JSON.stringify(ctx.requests[0]?.body) === JSON.stringify(ctx.requests[1]?.body),
        '重试请求应与首次请求完全一致',
      )
    },
  },
  {
    name: '7-openai-stream-json-format',
    args: (ctx) => cliArgs({ ...ctx, outputFormat: 'stream-json' }),
    env: () => ({ OPENAI_API_KEY: API_KEY }),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      const lines = ctx.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
      let allJson = true
      let last
      for (const line of lines) {
        const parsed = tryParseJson(line)
        if (!parsed) allJson = false
        last = parsed ?? last
      }
      expect(failures, lines.length > 0, 'stream-json 应有输出')
      expect(failures, allJson, 'stream-json 每一行都应是合法 JSON')
      expect(failures, last?.type === 'result', `最后一行应为 result，实际 ${last?.type}`)
      expect(failures, last?.subtype === 'success', `subtype 应为 success，实际 ${last?.subtype}`)
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
    },
  },
  {
    name: '8-settings-profile-openai',
    // 不带任何模型/端点命令行参数，全部来自临时 HOME 的 ~/.mod/settings.json + credentials.json
    turns: READ_EDIT_FINAL_TURNS,
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success，实际 ${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('已修复'),
        `result 应包含「已修复」：${ctx.json?.result}`,
      )
      const reqs = ctx.requests
      expect(failures, reqs.length === 3, `mock 应收到 3 次请求，实际 ${reqs.length}`)
      expect(
        failures,
        reqs.every((r) => r.path === '/v1/chat/completions' && r.authOk === true),
        '应走 /v1/chat/completions 且凭证取自 credentials.json 的 mock 槽位',
      )
      expect(
        failures,
        reqs.every((r) => r.body.model === 'mock-gpt'),
        `请求体 model 应来自 settings.json 档案：${String(reqs[0]?.body.model)}`,
      )
    },
  },
  {
    name: '9-settings-profile-anthropic',
    turns: READ_EDIT_FINAL_TURNS,
    settings: (ctx) => mockAnthropicSettings(ctx.baseUrl),
    credentials: () => ({ 'mock-anthropic': API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success，实际 ${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      const reqs = ctx.requests
      expect(failures, reqs.length === 3, `mock 应收到 3 次请求，实际 ${reqs.length}`)
      expect(
        failures,
        reqs.every((r) => r.path === '/v1/messages' && r.authOk === true),
        '应走 /v1/messages 且 x-api-key 来自 credentials.json 的 mock-anthropic 槽位',
      )
      expect(
        failures,
        reqs.every((r) => r.body.model === 'mock-claude'),
        `请求体 model 应来自 settings.json 档案：${String(reqs[0]?.body.model)}`,
      )
    },
  },
  {
    name: '10-settings-allow-rule-headless',
    // default 档在无 TTY 下默认拒绝，但 permissions.allow 显式放行了 repo.edit_file
    turns: READ_EDIT_FINAL_TURNS,
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissionMode: 'default',
        permissions: { allow: ['repo.edit_file'], ask: [], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 应被 allow 规则放行的编辑修复`)
      expect(
        failures,
        !Array.isArray(ctx.json?.permission_denials) || ctx.json.permission_denials.length === 0,
        `不应有权限拒绝：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
      expect(
        failures,
        ctx.requests.length === 3,
        `mock 应收到 3 次请求，实际 ${ctx.requests.length}`,
      )
    },
  },
  {
    name: '11-settings-deny-rule-beats-accept-edits',
    // deny 永远优先：即使 permissionMode=acceptEdits 也拒绝编辑
    turns: DENIED_EDIT_TURNS,
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissionMode: 'acceptEdits',
        permissions: { allow: [], ask: [], deny: ['repo.edit_file'] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0（任务完成），实际 ${ctx.code}`)
      expect(failures, ctx.mathJs.includes('return a - b'), `deny 规则应阻止编辑：${ctx.mathJs}`)
      expect(
        failures,
        Array.isArray(ctx.json?.permission_denials) &&
          ctx.json.permission_denials.some((d) => d.toolName === 'repo.edit_file'),
        `permission_denials 应记录 repo.edit_file：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
      expect(
        failures,
        ctx.requests[2]?.lastToolResultText?.includes('TOOL_PERMISSION_DENIED') ?? false,
        `模型应收到 TOOL_PERMISSION_DENIED：${JSON.stringify(ctx.requests[2]?.lastToolResultText)}`,
      )
    },
  },
  {
    name: '12-settings-ask-rule-headless-denied',
    // ask 规则在 headless（无审批人）下不能自动放行：审批被拒，任务停在 approval_required
    turns: DENIED_EDIT_TURNS,
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissionMode: 'acceptEdits',
        permissions: { allow: [], ask: ['repo.edit_file'], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 2, `退出码应为 2（审批被拒），实际 ${ctx.code}`)
      expect(
        failures,
        ctx.json?.subtype === 'approval_required',
        `subtype 应为 approval_required，实际 ${ctx.json?.subtype}`,
      )
      expect(
        failures,
        ctx.mathJs.includes('return a - b'),
        `ask 规则不应自动放行编辑：${ctx.mathJs}`,
      )
      expect(
        failures,
        ctx.json?.pending_approval?.tool === 'repo.edit_file',
        `pending_approval.tool 应为 repo.edit_file：${JSON.stringify(ctx.json?.pending_approval)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('Explicit ask rule'),
        `result 应说明 ask 规则命中：${ctx.json?.result}`,
      )
      expect(
        failures,
        ctx.requests.length === 2,
        `编辑在审批阶段被拦下，不应有第 3 次请求：${ctx.requests.length}`,
      )
    },
  },
  {
    name: '13-settings-plan-mode-readonly',
    // mode=plan 时写工具直接从工具表过滤掉，即使 permissionMode=bypassPermissions
    turns: DENIED_EDIT_TURNS,
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, { mode: 'plan', permissionMode: 'bypassPermissions' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0（任务完成），实际 ${ctx.code}`)
      expect(failures, ctx.mathJs.includes('return a - b'), `plan 模式应保持只读：${ctx.mathJs}`)
      const toolResult = String(ctx.requests[2]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('not available in the current task mode'),
        `模型应收到写工具不可用的说明：${toolResult}`,
      )
      expect(
        failures,
        Array.isArray(ctx.json?.permission_denials) &&
          ctx.json.permission_denials.some((d) => d.toolName === 'repo.edit_file'),
        `permission_denials 应记录被模式过滤的 repo.edit_file：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
    },
  },
  {
    name: '14-command-run-allow-rule',
    // default 档 + 精确 allow 规则放行 command.run，命令真实执行并写出 out.txt
    files: { 'scripts/touch.mjs': TOUCH_SCRIPT },
    turns: [
      {
        tool: 'command.run',
        input: {
          executable: 'node',
          args: ['scripts/touch.mjs'],
          cwd: '{{root}}',
          reason: 'e2e allowed command',
        },
      },
      { text: '命令已执行，out.txt 已生成。' },
    ],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissionMode: 'default',
        permissions: { allow: ['command.run(node scripts/touch.mjs)'], ask: [], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(
        failures,
        ctx.read('out.txt') === 'ok\n',
        `out.txt 应为 ok\\n：${JSON.stringify(ctx.read('out.txt'))}`,
      )
      expect(
        failures,
        ctx.requests.length === 2,
        `mock 应收到 2 次请求，实际 ${ctx.requests.length}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('命令已执行'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '15-command-run-denied-headless',
    // 没有 allow 规则：acceptEdits 下 command 风险需要确认，headless 无审批人 → 拒绝且命令未执行
    files: { 'scripts/touch.mjs': TOUCH_SCRIPT },
    turns: [
      {
        tool: 'command.run',
        input: {
          executable: 'node',
          args: ['scripts/touch.mjs'],
          cwd: '{{root}}',
          reason: 'e2e denied command',
        },
      },
      { text: '命令被权限策略拒绝。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'acceptEdits' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 2, `退出码应为 2（审批被拒），实际 ${ctx.code}`)
      expect(
        failures,
        ctx.json?.subtype === 'approval_required',
        `subtype 应为 approval_required，实际 ${ctx.json?.subtype}`,
      )
      expect(failures, ctx.read('out.txt') === undefined, '命令不应被执行（out.txt 不应存在）')
      expect(
        failures,
        ctx.json?.pending_approval?.tool === 'command.run',
        `pending_approval.tool 应为 command.run：${JSON.stringify(ctx.json?.pending_approval)}`,
      )
      expect(
        failures,
        ctx.requests.length === 1,
        `命令未被放行，不应有第 2 次请求：${ctx.requests.length}`,
      )
      expect(
        failures,
        ctx.stderr.includes('非交互环境：拒绝 command.run'),
        `stderr 应说明非交互环境拒绝：${ctx.stderr.slice(-300)}`,
      )
    },
  },
  {
    name: '16-path-escape-blocked',
    // 即使 bypassPermissions，读工作区外的文件也要被 PathGuard 拦下且不泄露内容
    turns: [
      { tool: 'repo.read_file', input: { path: '{{root}}/../outside-secret.txt' } },
      { text: '路径在工作区外，读取被拒绝。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'bypassPermissions' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      const toolResult = String(ctx.requests[1]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('PATH_POLICY_VIOLATION'),
        `模型应收到 PATH_POLICY_VIOLATION：${toolResult}`,
      )
      expect(failures, !toolResult.includes('TOP_SECRET_OUTSIDE'), '工作区外文件内容不应泄露给模型')
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('路径在工作区外'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '17-bypass-immune-env-denied',
    // .env 属于 bypass-immune 路径：bypassPermissions 也不能读
    files: { '.env': 'API_KEY=topsecret\n' },
    turns: [
      { tool: 'repo.read_file', input: { path: '{{root}}/.env' } },
      { text: '凭据文件被禁止读取。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'bypassPermissions' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0（任务完成），实际 ${ctx.code}`)
      const toolResult = String(ctx.requests[1]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('TOOL_PERMISSION_DENIED') || toolResult.includes('bypass-immune'),
        `模型应收到权限拒绝：${toolResult}`,
      )
      expect(failures, !toolResult.includes('topsecret'), '.env 内容不应泄露给模型')
      expect(
        failures,
        Array.isArray(ctx.json?.permission_denials) &&
          ctx.json.permission_denials.some((d) => d.toolName === 'repo.read_file'),
        `permission_denials 应记录 repo.read_file：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
    },
  },
  {
    name: '18-unknown-tool-call',
    // 模型调用不存在的工具：执行器回 TOOL_NOT_FOUND 给模型，任务继续到最终回答
    turns: [{ tool: 'repo.no_such_tool', input: {} }, { text: '工具不存在，已结束。' }],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0，实际 ${ctx.code}`)
      expect(
        failures,
        ctx.requests.length === 2,
        `mock 应收到 2 次请求，实际 ${ctx.requests.length}`,
      )
      expect(
        failures,
        ctx.requests[1]?.lastToolResultText?.includes('TOOL_NOT_FOUND') ?? false,
        `模型应收到 TOOL_NOT_FOUND：${JSON.stringify(ctx.requests[1]?.lastToolResultText)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('工具不存在'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '19-openai-injected-400-error',
    // 剧本注入 HTTP 400：CLI 不重试、直接失败并带上 mock 的错误信息
    turns: [
      {
        type: 'error',
        status: 400,
        message: 'bad request from mock',
        errorType: 'invalid_request_error',
      },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 1, `退出码应为 1，实际 ${ctx.code}`)
      expect(failures, ctx.json?.is_error === true, 'json 输出应标记 is_error')
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('HTTP 400'),
        `result 应包含 HTTP 400：${ctx.json?.result}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('bad request from mock'),
        `result 应包含 mock 的错误信息：${ctx.json?.result}`,
      )
      expect(failures, ctx.requests.length === 1, `400 不应重试，实际请求数 ${ctx.requests.length}`)
    },
  },
  {
    name: '20-settings-inline-layer-override',
    // 用户层 permissionMode=default 会拒写；CLI 层 --settings 内联 JSON 覆盖标量后放行
    turns: READ_EDIT_FINAL_TURNS,
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'default' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => [
      ...settingsArgs(ctx),
      '--settings',
      JSON.stringify({ permissionMode: 'acceptEdits' }),
    ],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(
        failures,
        ctx.mathJs.includes('return a + b'),
        `--settings 层应覆盖 permissionMode 并放行编辑`,
      )
      expect(
        failures,
        ctx.requests.length === 3,
        `mock 应收到 3 次请求，实际 ${ctx.requests.length}`,
      )
    },
  },
  {
    name: '21-mode-ask-readonly-tools',
    // settings.mode=ask：本轮写工具从工具表过滤，即使 permissionMode=acceptEdits
    turns: DENIED_EDIT_TURNS,
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, { mode: 'ask', permissionMode: 'acceptEdits' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0（任务完成），实际 ${ctx.code}`)
      expect(failures, ctx.mathJs.includes('return a - b'), `ask 模式应保持只读：${ctx.mathJs}`)
      const toolResult = String(ctx.requests[2]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('not available in the current task mode'),
        `模型应收到写工具不可用说明：${toolResult}`,
      )
      expect(
        failures,
        Array.isArray(ctx.json?.permission_denials) &&
          ctx.json.permission_denials.some((d) => d.toolName === 'repo.edit_file'),
        `permission_denials 应记录 repo.edit_file：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
    },
  },
  {
    name: '22-permission-dontask-denies-write',
    // dontAsk：未在 allow 里的写操作一律拒绝，不进入审批阻塞
    turns: DENIED_EDIT_TURNS,
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'dontAsk' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0（任务完成），实际 ${ctx.code}`)
      expect(failures, ctx.mathJs.includes('return a - b'), `dontAsk 应拒绝写操作：${ctx.mathJs}`)
      expect(
        failures,
        Array.isArray(ctx.json?.permission_denials) &&
          ctx.json.permission_denials.some((d) => d.toolName === 'repo.edit_file'),
        `permission_denials 应记录 repo.edit_file：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
      expect(
        failures,
        ctx.requests[2]?.lastToolResultText?.includes('TOOL_PERMISSION_DENIED') ?? false,
        `模型应收到 TOOL_PERMISSION_DENIED：${JSON.stringify(ctx.requests[2]?.lastToolResultText)}`,
      )
    },
  },
  {
    name: '23-permission-bypass-command',
    // bypassPermissions：command.run 不需要 allow 规则也能执行（bypass-immune 除外）
    files: { 'scripts/touch.mjs': TOUCH_SCRIPT },
    turns: [
      {
        tool: 'command.run',
        input: {
          executable: 'node',
          args: ['scripts/touch.mjs'],
          cwd: '{{root}}',
          reason: 'e2e bypass command',
        },
      },
      { text: '命令已在 bypass 模式下执行。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'bypassPermissions' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.read('out.txt') === 'ok\n',
        `out.txt 应为 ok\\n：${JSON.stringify(ctx.read('out.txt'))}`,
      )
      expect(
        failures,
        !Array.isArray(ctx.json?.permission_denials) || ctx.json.permission_denials.length === 0,
        `不应有权限拒绝：${JSON.stringify(ctx.json?.permission_denials)}`,
      )
      expect(
        failures,
        ctx.requests.length === 2,
        `mock 应收到 2 次请求，实际 ${ctx.requests.length}`,
      )
    },
  },
  {
    name: '24-tools-readonly-suite',
    // 只读工具全家桶：list_files → search_text → symbols → definition → impact
    turns: [
      { tool: 'repo.list_files', input: { path: '{{root}}' } },
      {
        tool: 'repo.search_text',
        input: { pattern: 'return a - b', path: '{{root}}', withLines: true },
      },
      { tool: 'repo.symbols', input: { query: 'add' } },
      { tool: 'repo.definition', input: { symbol: 'add' } },
      { tool: 'repo.impact', input: { changedPaths: ['src/math.js'] } },
      { text: '只读探针完成。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.requests.length === 6,
        `mock 应收到 6 次请求，实际 ${ctx.requests.length}`,
      )
      const resultOf = (index: number): string =>
        String(ctx.requests[index]?.lastToolResultText ?? '')
      expect(
        failures,
        resultOf(1).includes('math.test.js') || resultOf(1).includes('math.js'),
        `list_files 应列出工作区文件：${resultOf(1).slice(0, 300)}`,
      )
      expect(
        failures,
        resultOf(2).includes('return a - b'),
        `search_text 应命中旧实现：${resultOf(2).slice(0, 300)}`,
      )
      expect(
        failures,
        resultOf(3).includes('add'),
        `symbols 应找到 add 声明：${resultOf(3).slice(0, 300)}`,
      )
      expect(
        failures,
        resultOf(4).includes('math.js'),
        `definition 应定位到 src/math.js：${resultOf(4).slice(0, 300)}`,
      )
      expect(
        failures,
        resultOf(5).includes('math.test.js') || resultOf(5).includes('test/math.test.js'),
        `impact 应列出受影响的测试文件：${resultOf(5).slice(0, 300)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('只读探针完成'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '25-tools-write-file',
    // repo.write_file 新建文件（非覆盖）
    turns: [
      {
        tool: 'repo.write_file',
        input: { path: '{{root}}/notes/new-file.txt', content: 'hello from mock\n' },
      },
      { text: '已创建 notes/new-file.txt。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.read('notes/new-file.txt') === 'hello from mock\n',
        `notes/new-file.txt 内容不对：${JSON.stringify(ctx.read('notes/new-file.txt'))}`,
      )
      expect(
        failures,
        Array.isArray(ctx.json?.changed_files) &&
          ctx.json.changed_files.some((f) =>
            String(f).endsWith(path.join('notes', 'new-file.txt')),
          ),
        `changed_files 应包含 notes/new-file.txt：${JSON.stringify(ctx.json?.changed_files)}`,
      )
      expect(
        failures,
        ctx.requests.length === 2,
        `mock 应收到 2 次请求，实际 ${ctx.requests.length}`,
      )
    },
  },
  {
    name: '26-tools-test-run',
    // test.run 显式命令跑 node --test，验证测试工具能真实执行并回传输出
    turns: [
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { tool: 'test.run', input: { cwd: '{{root}}', command: ['node', '--test'] } },
      { text: '已修复并运行测试，测试通过。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'bypassPermissions' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(failures, ctx.mathJs.includes('return a + b'), `math.js 未被修复：${ctx.mathJs}`)
      expect(
        failures,
        ctx.requests.length === 4,
        `mock 应收到 4 次请求，实际 ${ctx.requests.length}`,
      )
      const toolResult = String(ctx.requests[3]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('pass 1') || toolResult.includes('passed'),
        `test.run 应回传测试通过结果：${toolResult.slice(0, 400)}`,
      )
      expect(
        failures,
        !toolResult.includes('fail 1'),
        `test.run 不应有失败用例：${toolResult.slice(0, 400)}`,
      )
    },
  },
  {
    name: '27-tools-git-flow',
    // Git 工具闭环：status → read → edit → diff → stage → commit → status
    git: true,
    turns: [
      { tool: 'repo.git_status', input: { path: '{{root}}' } },
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { tool: 'repo.read_diff', input: { path: '{{root}}' } },
      {
        tool: 'repo.git_stage',
        input: { path: '{{root}}', files: ['{{root}}/src/math.js'] },
      },
      {
        tool: 'repo.git_commit',
        input: { path: '{{root}}', message: 'fix: correct add implementation' },
      },
      { tool: 'repo.git_status', input: { path: '{{root}}' } },
      { text: '已提交修复。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { permissionMode: 'bypassPermissions' }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.requests.length === 8,
        `mock 应收到 8 次请求，实际 ${ctx.requests.length}`,
      )
      expect(
        failures,
        gitOutput(ctx.workspace, ['log', '-1', '--pretty=%s']) ===
          'fix: correct add implementation',
        `最新提交信息不对：${gitOutput(ctx.workspace, ['log', '-1', '--pretty=%s'])}`,
      )
      expect(
        failures,
        gitOutput(ctx.workspace, ['status', '--porcelain', '--untracked-files=no']) === '',
        `提交后工作区应干净：${gitOutput(ctx.workspace, ['status', '--porcelain', '--untracked-files=no'])}`,
      )
      const diffResult = String(ctx.requests[4]?.lastToolResultText ?? '')
      expect(
        failures,
        diffResult.includes('-  return a - b') && diffResult.includes('+  return a + b'),
        `read_diff 应包含修复前后差异：${diffResult.slice(0, 300)}`,
      )
      const statusResult = String(ctx.requests[1]?.lastToolResultText ?? '')
      expect(
        failures,
        statusResult.includes('"dirty": false'),
        `初始 git_status 应为干净工作区：${statusResult.slice(0, 300)}`,
      )
      const finalStatus = String(ctx.requests[7]?.lastToolResultText ?? '')
      expect(
        failures,
        finalStatus.includes('Working tree clean'),
        `提交后 git_status 应为干净：${finalStatus.slice(0, 300)}`,
      )
      const commitResult = String(ctx.requests[6]?.lastToolResultText ?? '')
      expect(
        failures,
        commitResult.includes('fix: correct add implementation'),
        `git_commit 结果应回传提交信息：${commitResult.slice(0, 300)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('已提交修复'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '28-tools-plan-mode-flow',
    // 模型先 tool_search 激活延迟工具，再 enter_plan_mode → 工具表移除写工具 → exit_plan_mode → 恢复编辑
    turns: [
      { tool: 'tool_search', input: { query: 'plan mode' } },
      { tool: 'plan.enter_plan_mode', input: { reason: '需要先规划再修改' } },
      {
        tool: 'plan.exit_plan_mode',
        input: {
          plan: {
            summary: '修复 src/math.js 的 add 实现',
            steps: [
              {
                id: 's1',
                objective: '修正 add 函数并验证',
                filesLikelyAffected: ['src/math.js'],
                toolsAllowed: ['repo.read_file', 'repo.edit_file'],
                doneWhen: ['node --test 通过'],
              },
            ],
            validation: [{ command: ['node', '--test'], purpose: '运行单元测试' }],
          },
        },
      },
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { text: '计划已提交并完成修复。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.requests.length === 6,
        `mock 应收到 6 次请求，实际 ${ctx.requests.length}`,
      )
      const toolResult = (index: number): string =>
        String(ctx.requests[index]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult(1).includes('plan.enter_plan_mode'),
        `tool_search 应激活 plan.enter_plan_mode：${toolResult(1).slice(0, 300)}`,
      )
      const toolNames = (index: number): string[] =>
        (ctx.requests[index]?.body.tools ?? []).map((t) => t.function?.name ?? t.name ?? '')
      expect(
        failures,
        toolNames(0).includes('repo.edit_file'),
        `进入 plan 模式前应有写工具：${toolNames(0).join(',')}`,
      )
      expect(
        failures,
        !toolNames(2).includes('repo.edit_file'),
        `进入 plan 模式后写工具应从工具表移除：${toolNames(2).join(',')}`,
      )
      expect(
        failures,
        toolNames(3).includes('repo.edit_file'),
        `退出 plan 模式后写工具应恢复：${toolNames(3).join(',')}`,
      )
      expect(
        failures,
        ctx.mathJs.includes('return a + b'),
        `exit_plan_mode 后应能完成编辑：${ctx.mathJs}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('计划已提交'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '29-budget-max-rounds',
    // settings.budget.maxRounds=1：模型持续调用工具时应在预算处终止并报 error_max_turns
    turns: [{ tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } }],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl, { budget: { maxRounds: 1 } }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(failures, ctx.code === 1, `退出码应为 1（预算耗尽），实际 ${ctx.code}`)
      expect(failures, ctx.json?.is_error === true, 'json 输出应标记 is_error')
      expect(
        failures,
        ctx.json?.subtype === 'error_max_turns',
        `subtype 应为 error_max_turns，实际 ${ctx.json?.subtype}`,
      )
      expect(
        failures,
        ctx.requests.length <= 2,
        `maxRounds=1 不应继续请求第 3 次，实际 ${ctx.requests.length}`,
      )
      expect(failures, ctx.mathJs.includes('return a - b'), '预算终止时文件不应被修改')
    },
  },
  {
    name: '30-cli-models-test-probe',
    // `mod models test mock --probe`：/models 列表检查 + 最小工具调用探测（不进入主循环）
    turns: [{ tool: 'ping', input: { value: 'ok' } }],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: () => ['models', 'test', 'mock', '--probe'],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.stdout.includes('工具调用探测通过'),
        `stdout 应报告探测通过：${ctx.stdout}`,
      )
      expect(failures, ctx.stdout.includes('ping'), `stdout 应提到探测调用的工具名：${ctx.stdout}`)
      const reqs = ctx.requests
      expect(
        failures,
        reqs.length === 2 &&
          reqs[0]?.path === '/v1/models' &&
          reqs[1]?.path === '/v1/chat/completions',
        `请求应依次为 /v1/models 与 /v1/chat/completions：${JSON.stringify(reqs.map((r) => r.path))}`,
      )
      expect(
        failures,
        reqs.every((r) => r.authOk === true),
        '列表检查与探测请求都应带正确 Key',
      )
      expect(
        failures,
        reqs[1]?.body.model === 'mock-gpt',
        `探测请求 model 应来自档案：${String(reqs[1]?.body.model)}`,
      )
    },
  },
  {
    name: '31-cli-config-validate-ok',
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: () => ['config', 'validate'],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.stdout.includes('配置校验通过'),
        `stdout 应输出「配置校验通过」：${ctx.stdout}`,
      )
      expect(
        failures,
        ctx.stdout.includes('模型档案：通过'),
        `stdout 应校验模型档案：${ctx.stdout}`,
      )
    },
  },
  {
    name: '32-cli-config-validate-invalid',
    // 非法字段值：配置校验应报错并以非 0 退出
    settings: (ctx) => ({
      ...mockProfileSettings(ctx.baseUrl),
      permissionMode: 'not-a-real-mode',
    }),
    credentials: () => ({ mock: API_KEY }),
    args: () => ['config', 'validate'],
    check(ctx, failures) {
      expect(failures, ctx.code === 1, `退出码应为 1，实际 ${ctx.code}`)
      const output = `${ctx.stdout}\n${ctx.stderr}`
      expect(
        failures,
        output.includes('配置校验未通过') || output.includes('配置校验失败'),
        `输出应说明校验失败：${output.slice(-400)}`,
      )
      expect(
        failures,
        output.includes('permissionMode') || output.includes('invalid'),
        `输出应指出非法字段：${output.slice(-400)}`,
      )
    },
  },
  {
    name: '33-cli-models-list',
    settings: (ctx) => {
      const base = mockProfileSettings(ctx.baseUrl)
      return {
        ...base,
        profiles: {
          ...base.profiles,
          'mock-anthropic': {
            provider: 'anthropic',
            model: 'mock-claude',
            baseUrl: ctx.baseUrl,
            authRequired: true,
            allowPrivateNetwork: true,
          },
        },
      }
    },
    credentials: () => ({ mock: API_KEY, 'mock-anthropic': API_KEY }),
    args: () => ['models', 'list'],
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `退出码应为 0，实际 ${ctx.code}`)
      expect(failures, ctx.stdout.includes('mock'), `stdout 应列出 mock 档案：${ctx.stdout}`)
      expect(failures, ctx.stdout.includes('mock-gpt'), `stdout 应显示 mock 的模型：${ctx.stdout}`)
      expect(
        failures,
        ctx.stdout.includes('mock-anthropic') && ctx.stdout.includes('mock-claude'),
        `stdout 应列出 mock-anthropic 档案：${ctx.stdout}`,
      )
    },
  },
  {
    name: '34-cli-trust-untrust',
    args: (ctx) => ['trust', '--yes', '-C', ctx.workspace],
    check(ctx, failures) {
      expect(failures, ctx.code === 0, `trust 退出码应为 0，实际 ${ctx.code}`)
      expect(failures, ctx.stdout.includes('已信任工作区'), `trust 输出不对：${ctx.stdout}`)
    },
    async after(ctx, failures) {
      const untrust = await runCli(['untrust', '-C', ctx.workspace], {
        cwd: ctx.workspace,
        env: baseEnv(ctx.home),
      })
      expect(failures, untrust.code === 0, `untrust 退出码应为 0，实际 ${untrust.code}`)
      expect(
        failures,
        untrust.stdout.includes('已撤销工作区信任'),
        `untrust 输出不对：${untrust.stdout}`,
      )
      fs.writeFileSync(path.join(ctx.caseDir, 'untrust-stdout.txt'), untrust.stdout, 'utf8')
    },
  },
  {
    name: '35-worktree-isolation',
    // --worktree：会话与工具根切到 .mod-worktrees 下的独立检出，主检出保持原样
    // 注意：mock 剧本里的 {{root}} 是主检出路径，worktree 会话里会被 PathGuard 拒绝，
    // 所以这里只让模型给出最终文本，专注验证 worktree 装配与隔离。
    git: true,
    turns: [{ text: '已在独立 worktree 中完成任务。' }],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => [...settingsArgs(ctx), '--worktree', '--verbose'],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(
        failures,
        ctx.mathJs.includes('return a - b'),
        `主检出的 math.js 不应被改动：${ctx.mathJs}`,
      )
      expect(
        failures,
        ctx.stderr.includes('[worktree]'),
        `stderr 应输出 worktree 提示：${ctx.stderr.slice(-300)}`,
      )
      const requestText = JSON.stringify(ctx.requests[0]?.body.messages ?? [])
      expect(
        failures,
        requestText.includes('.mod-worktrees'),
        '模型请求应包含 worktree 路径（会话根已切到独立检出）',
      )
      const worktreesRoot = path.join(ctx.caseDir, '.mod-worktrees')
      let checkoutExists = false
      if (fs.existsSync(worktreesRoot)) {
        for (const entry of fs.readdirSync(worktreesRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (fs.existsSync(path.join(worktreesRoot, entry.name, 'src', 'math.js'))) {
            checkoutExists = true
          }
        }
      }
      expect(failures, checkoutExists, `worktree 检出应包含仓库文件（${worktreesRoot}）`)
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('已在独立 worktree 中完成任务'),
        `result 应为最终文本：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '36-resume-from-approval',
    // 首次运行停在审批点（awaiting_approval），改配置去掉 ask 规则后用 --resume <task_id> 继续完成
    turns: [
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { text: '恢复后已修复 src/math.js。' },
    ],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissions: { allow: [], ask: ['repo.edit_file'], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    async after(ctx, failures) {
      expect(
        failures,
        ctx.code === 2,
        `首次运行应停在审批点（退出码 2），实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'approval_required',
        `首次运行 subtype 应为 approval_required：${ctx.json?.subtype}`,
      )
      expect(failures, ctx.mathJs.includes('return a - b'), `审批前不应修改文件：${ctx.mathJs}`)
      const taskId = ctx.json?.task_id
      expect(failures, typeof taskId === 'string' && taskId.length > 0, `缺少 task_id：${taskId}`)
      if (typeof taskId !== 'string' || taskId.length === 0) return

      writeUserConfig(ctx.home, mockProfileSettings(ctx.baseUrl), { mock: API_KEY })
      const resumed = await runCli(
        ['-C', ctx.workspace, '--resume', taskId, '--bare', '--output-format', 'json', '--no-tui'],
        { cwd: ctx.workspace, env: baseEnv(ctx.home) },
      )
      fs.writeFileSync(path.join(ctx.caseDir, 'resume-stdout.txt'), resumed.stdout, 'utf8')
      fs.writeFileSync(path.join(ctx.caseDir, 'resume-stderr.txt'), resumed.stderr, 'utf8')
      const resumedJson = tryParseJson(resumed.stdout)
      expect(
        failures,
        resumed.code === 0,
        `--resume 退出码应为 0，实际 ${resumed.code}；stderr=${resumed.stderr.slice(-400)}`,
      )
      expect(
        failures,
        resumedJson?.subtype === 'success',
        `--resume subtype 应为 success：${resumedJson?.subtype}`,
      )
      expect(
        failures,
        resumedJson?.task_id === taskId,
        `--resume 应沿用原任务 id：${resumedJson?.task_id} != ${taskId}`,
      )
      expect(
        failures,
        String(resumedJson?.result ?? '').includes('恢复后已修复'),
        `--resume result 不对：${resumedJson?.result}`,
      )
      expect(
        failures,
        (ctx.read('src/math.js') ?? '').includes('return a + b'),
        `--resume 后 math.js 应已修复：${ctx.read('src/math.js')}`,
      )
      expect(
        failures,
        ctx.requests.length === 5,
        `两次运行合计应有 5 次 mock 请求：${ctx.requests.length}`,
      )
      const resumedRequestText = JSON.stringify(ctx.requests[2]?.body.messages ?? [])
      expect(
        failures,
        resumedRequestText.includes('Approval required'),
        '--resume 的模型请求应带上首次运行的审批结果上下文',
      )
    },
  },
  {
    name: '37-continue-latest-task',
    // --continue：不传任务 id，自动找到同工作区最新未终止任务（awaiting_approval）继续
    turns: [
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
      {
        tool: 'repo.edit_file',
        input: {
          path: '{{root}}/src/math.js',
          oldString: 'return a - b',
          newString: 'return a + b',
        },
      },
      { text: '继续任务后已修复 src/math.js。' },
    ],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissions: { allow: [], ask: ['repo.edit_file'], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    async after(ctx, failures) {
      expect(failures, ctx.code === 2, `首次运行退出码应为 2，实际 ${ctx.code}`)
      expect(
        failures,
        ctx.json?.subtype === 'approval_required',
        `首次运行 subtype 应为 approval_required：${ctx.json?.subtype}`,
      )
      const taskId = ctx.json?.task_id
      if (typeof taskId !== 'string' || taskId.length === 0) {
        failures.push(`缺少 task_id：${taskId}`)
        return
      }
      writeUserConfig(ctx.home, mockProfileSettings(ctx.baseUrl), { mock: API_KEY })
      const continued = await runCli(
        [
          '-C',
          ctx.workspace,
          '--continue',
          '--bare',
          '--output-format',
          'json',
          '--no-tui',
          '--verbose',
        ],
        { cwd: ctx.workspace, env: baseEnv(ctx.home) },
      )
      fs.writeFileSync(path.join(ctx.caseDir, 'continue-stdout.txt'), continued.stdout, 'utf8')
      fs.writeFileSync(path.join(ctx.caseDir, 'continue-stderr.txt'), continued.stderr, 'utf8')
      const continuedJson = tryParseJson(continued.stdout)
      expect(
        failures,
        continued.code === 0,
        `--continue 退出码应为 0，实际 ${continued.code}；stderr=${continued.stderr.slice(-400)}`,
      )
      expect(
        failures,
        continuedJson?.subtype === 'success',
        `--continue subtype 应为 success：${continuedJson?.subtype}`,
      )
      expect(
        failures,
        continuedJson?.task_id === taskId,
        `--continue 应接在原任务上：${continuedJson?.task_id} != ${taskId}`,
      )
      expect(
        failures,
        continued.stderr.includes('继续任务') && continued.stderr.includes(taskId),
        `stderr 应提示继续的任务 id：${continued.stderr.slice(-300)}`,
      )
      expect(
        failures,
        (ctx.read('src/math.js') ?? '').includes('return a + b'),
        `--continue 后 math.js 应已修复：${ctx.read('src/math.js')}`,
      )
      expect(
        failures,
        String(continuedJson?.result ?? '').includes('继续任务后已修复'),
        `--continue result 不对：${continuedJson?.result}`,
      )
    },
  },
  {
    name: '38-subagent-spawn-readonly',
    // agent.spawn：子 Agent 走独立只读会话（mode=plan、无写工具）；mock 用 routes 区分父子请求
    turns: [
      { tool: 'agent.spawn', input: { task: '侦察 src/math.js', maxRounds: 4 } },
      { text: '父任务已汇总子任务侦察结果。' },
    ],
    routes: () => [
      {
        match: (body) => {
          const names = (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
          return !names.includes('repo.edit_file')
        },
        scenario: [
          { tool: 'repo.read_file', input: { path: '{{root}}/src/math.js' } },
          { text: '子任务结论：src/math.js 的 add 返回 a - b。' },
        ],
      },
    ],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        permissions: { allow: ['agent.spawn'], ask: [], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(failures, ctx.requests.length === 4, `应有 4 次 mock 请求：${ctx.requests.length}`)
      const childFirst = ctx.requests[1]
      const childTools = (childFirst?.body.tools ?? []).map((t) => t.function?.name ?? t.name)
      expect(
        failures,
        !childTools.includes('repo.edit_file') && !childTools.includes('agent.spawn'),
        `子 Agent 工具表应只有只读工具：${childTools.join(',')}`,
      )
      expect(
        failures,
        JSON.stringify(childFirst?.body.messages ?? []).includes('mode: plan'),
        '子 Agent 请求的环境块应标记 mode: plan',
      )
      const childResult = String(ctx.requests[2]?.lastToolResultText ?? '')
      expect(
        failures,
        childResult.includes('return a - b'),
        `子 Agent 应读到 math.js 内容：${childResult.slice(0, 200)}`,
      )
      const parentResult = String(ctx.requests[3]?.lastToolResultText ?? '')
      expect(
        failures,
        parentResult.includes('"status": "completed"') && parentResult.includes('"childTaskId"'),
        `父任务应收到子任务完成结果：${parentResult.slice(0, 300)}`,
      )
      expect(
        failures,
        parentResult.includes('子任务结论'),
        `父任务工具结果应包含子任务 summary：${parentResult.slice(0, 300)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('父任务已汇总'),
        `result 不对：${ctx.json?.result}`,
      )
      expect(failures, ctx.mathJs.includes('return a - b'), '只读子任务不应修改文件')
    },
  },
  {
    name: '39-context-compaction',
    // 上下文压缩：小窗口 + 低阈值触发规则折叠，必要时调用 LLM 摘要（mock routes 应答摘要请求）
    files: { 'README.md': COMPACT_README },
    routes: () => [
      {
        match: (body) => {
          const system = (body.messages ?? []).find((m) => m.role === 'system')
          const text =
            typeof system?.content === 'string' ? system.content : JSON.stringify(system ?? '')
          return text.includes('You compress an AI coding agent')
        },
        scenario: [{ text: '摘要：已确认 README.md 包含 Mock Lab 说明。' }],
      },
      {
        // 折叠/摘要会缩短主会话历史，assistant 消息数不再单调递增，改用服务端计数推进剧本
        sequential: true,
        match: () => true,
        scenario: [
          ...Array.from({ length: 8 }, () => ({
            tool: 'repo.read_file',
            input: { path: '{{root}}/README.md' },
          })),
          { text: '多次读取后完成任务。' },
        ],
      },
    ],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        profiles: {
          mock: {
            provider: 'openai-compat',
            model: 'mock-gpt',
            baseUrl: `${ctx.baseUrl}/v1`,
            authRequired: true,
            allowPrivateNetwork: true,
            contextWindowTokens: 1500,
          },
        },
        limits: { compactionThreshold: 0.2 },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => [
      '-C',
      ctx.workspace,
      '-p',
      '多次读取 README.md 并总结',
      '--bare',
      '--output-format',
      'stream-json',
      '--no-tui',
    ],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      const events = parseEventLines(ctx.stdout)
      const warnings = events
        .filter((event) => event.type === 'task.warning')
        .map((event) =>
          event.payload && typeof event.payload === 'object' ? event.payload : event,
        )
      const compactions = warnings.filter((payload) => payload.reason === 'context_compacted')
      expect(failures, compactions.length > 0, '应至少发出一次 context_compacted 事件')
      expect(
        failures,
        compactions.some((item) => (item.folded ?? 0) > 0),
        `应有规则折叠（folded > 0）：${JSON.stringify(compactions.slice(0, 3))}`,
      )
      expect(
        failures,
        compactions.some((item) => item.summarized === true),
        `应调用摘要器并标记 summarized：${JSON.stringify(compactions.slice(0, 3))}`,
      )
      const summaryRequests = ctx.requests.filter((request) =>
        JSON.stringify(request.body.messages ?? []).includes('You compress an AI coding agent'),
      )
      expect(failures, summaryRequests.length > 0, '应至少发出一次摘要请求')
      const finalEvent = events.find((event) => event.type === 'result')
      expect(
        failures,
        finalEvent?.subtype === 'success',
        `最终结果应为 success：${JSON.stringify(finalEvent)}`,
      )
      expect(
        failures,
        String(finalEvent?.result ?? '').includes('多次读取后完成任务'),
        `最终文本不对：${finalEvent?.result}`,
      )
      expect(failures, ctx.mathJs.includes('return a - b'), '只读场景不应改动 math.js')
    },
  },
  {
    name: '40-budget-max-cost-usd',
    // --max-cost：定价拉高后第二次请求后成本超限；验收失败回循环顶部被预算门禁拦下，报 error_max_budget_usd
    turns: [
      { tool: 'repo.write_file', input: { path: '{{root}}/notes.txt', content: 'hello\n' } },
      { text: '我已修复 src/math.js' },
    ],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, {
        profiles: {
          mock: {
            provider: 'openai-compat',
            model: 'mock-gpt',
            baseUrl: `${ctx.baseUrl}/v1`,
            authRequired: true,
            allowPrivateNetwork: true,
            pricing: { inputUsdPerMTok: 100, outputUsdPerMTok: 100 },
          },
        },
        permissionMode: 'bypassPermissions',
        permissions: { allow: ['test.run'], ask: [], deny: [] },
      }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => [
      '-C',
      ctx.workspace,
      '-p',
      '修复 src/math.js',
      '--output-format',
      'json',
      '--no-tui',
      '--max-cost',
      '0.5',
    ],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 1,
        `退出码应为 1（预算耗尽），实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(failures, ctx.json?.is_error === true, 'json 输出应标记 is_error')
      expect(
        failures,
        ctx.json?.subtype === 'error_max_budget_usd',
        `subtype 应为 error_max_budget_usd：${ctx.json?.subtype}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('Budget exceeded on costUsd'),
        `result 应说明成本超限：${ctx.json?.result}`,
      )
      expect(
        failures,
        typeof ctx.json?.total_cost_usd === 'number' && ctx.json.total_cost_usd > 0.5,
        `total_cost_usd 应超过 0.5：${ctx.json?.total_cost_usd}`,
      )
      expect(failures, ctx.requests.length === 2, `应有 2 次 mock 请求：${ctx.requests.length}`)
      expect(
        failures,
        ctx.read('notes.txt') === 'hello\n',
        `首轮 write_file 应已落盘：${JSON.stringify(ctx.read('notes.txt'))}`,
      )
      expect(failures, ctx.mathJs.includes('return a - b'), '未修复的 math.js 应保持原样')
    },
  },
  {
    name: '41-skills-project-activate',
    // 项目技能发现（.mod/skills）→ 系统提示词带技能索引 → tool_search 激活 → skill.<slug> 读正文
    files: {
      '.mod/skills/demo-skill/SKILL.md':
        '---\nname: demo-skill\ndescription: Demo skill for mock e2e\nwhen: when user says demo\n---\n# Demo Skill\n\nDo the demo thing.\n',
    },
    turns: [
      { tool: 'tool_search', input: { query: 'demo-skill' } },
      { tool: 'skill.demo-skill', input: {} },
      { text: '已按 demo-skill 完成。' },
    ],
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => [
      '-C',
      ctx.workspace,
      '-p',
      '使用 demo-skill 执行任务',
      '--output-format',
      'json',
      '--no-tui',
      '--no-validation',
    ],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-500)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      const firstPrompt = JSON.stringify(ctx.requests[0]?.body.messages ?? [])
      expect(
        failures,
        firstPrompt.includes('demo-skill') && firstPrompt.includes('Demo skill for mock e2e'),
        '首轮请求应包含技能索引（名称与描述）',
      )
      const searchResult = String(ctx.requests[1]?.lastToolResultText ?? '')
      expect(
        failures,
        searchResult.includes('skill.demo-skill') && searchResult.includes('activated'),
        `tool_search 应激活 skill.demo-skill：${searchResult.slice(0, 200)}`,
      )
      const skillResult = String(ctx.requests[2]?.lastToolResultText ?? '')
      expect(
        failures,
        skillResult.includes('Do the demo thing.') && skillResult.includes('"source": "project"'),
        `skill 工具应返回正文与来源：${skillResult.slice(0, 300)}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('已按 demo-skill 完成'),
        `result 不对：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '42-mcp-stdio-server',
    // MCP：信任指纹放行 → 真实 stdio 握手/tools.list/tools/call → tool_search 激活 → untrusted 包装回传
    turns: [
      { tool: 'tool_search', input: { query: 'echo' } },
      { tool: 'mcp.demo.echo', input: { text: 'hello-mcp' } },
      { text: 'MCP 工具调用完成。' },
    ],
    settings: (ctx) => {
      const config = mockMcpServer(ctx.caseDir)
      return mockProfileSettings(ctx.baseUrl, {
        permissions: { allow: ['mcp.demo.echo'], ask: [], deny: [] },
        mcpServers: { demo: config },
        trust: { workspaces: [], entries: [mcpTrustEntry(ctx.workspace, 'demo', config)] },
      })
    },
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-600)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(failures, ctx.requests.length === 3, `应有 3 次 mock 请求：${ctx.requests.length}`)
      const searchResult = String(ctx.requests[1]?.lastToolResultText ?? '')
      expect(
        failures,
        searchResult.includes('mcp.demo.echo') && searchResult.includes('activated'),
        `tool_search 应激活 mcp.demo.echo：${searchResult.slice(0, 200)}`,
      )
      const toolResult = String(ctx.requests[2]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('ECHO:hello-mcp'),
        `MCP 工具结果应包含 ECHO:hello-mcp：${toolResult.slice(0, 300)}`,
      )
      expect(
        failures,
        toolResult.includes('UNTRUSTED EXTERNAL CONTENT from MCP server'),
        `MCP 结果应带 untrusted 包装：${toolResult.slice(0, 300)}`,
      )
      const probeFile = path.join(ctx.caseDir, 'mcp-probe.jsonl')
      const probe = fs.existsSync(probeFile) ? fs.readFileSync(probeFile, 'utf8') : ''
      expect(failures, probe.length > 0, '应生成 MCP 探针日志（真实 stdio 往返）')
      expect(
        failures,
        probe.includes('"method":"initialize"') &&
          probe.includes('"method":"tools/list"') &&
          probe.includes('"method":"tools/call"'),
        'MCP 线协议应依次包含 initialize / tools/list / tools/call',
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('MCP 工具调用完成'),
        `result 不对：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '43-mcp-untrusted-denied',
    // 未信任的 MCP server 在非交互环境不得启动：不 spawn 进程、工具不出现
    turns: [{ text: '未启动 MCP 也能完成。' }],
    settings: (ctx) =>
      mockProfileSettings(ctx.baseUrl, { mcpServers: { demo: mockMcpServer(ctx.caseDir) } }),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => settingsArgs(ctx),
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(
        failures,
        ctx.stderr.includes('MCP 信任') && ctx.stderr.includes('demo'),
        `stderr 应提示未信任的 MCP server：${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        !fs.existsSync(path.join(ctx.caseDir, 'mcp-probe.jsonl')),
        '未信任时不应启动 MCP 子进程（探针文件不应存在）',
      )
      const tools = (ctx.requests[0]?.body.tools ?? []).map((t) => t.function?.name ?? t.name)
      expect(
        failures,
        !tools.includes('mcp.demo.echo'),
        `未信任 server 的工具不应进入工具表：${tools.join(',')}`,
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('未启动 MCP 也能完成'),
        `result 不对：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '44-plugin-bundle-skill-mcp',
    // 插件 bundle：plugin.json 声明的 skills 与 mcpServers 都能加载（技能来自 plugin:demo-bundle）
    files: (ctx) => {
      const config = mockMcpServer(ctx.caseDir)
      const manifest = {
        name: 'demo-bundle',
        version: '1.0.0',
        description: 'Mock plugin bundle',
        skills: ['skills'],
        mcpServers: { demo: config },
      }
      return {
        '.mod/plugins/demo-bundle/plugin.json': `${JSON.stringify(manifest, null, 2)}\n`,
        '.mod/plugins/demo-bundle/skills/review-skill/SKILL.md':
          '---\nname: review-skill\ndescription: Plugin review skill\n---\n# Review\n\nCheck the diff.\n',
      }
    },
    turns: [
      { tool: 'tool_search', input: { query: 'review-skill' } },
      { tool: 'skill.review-skill', input: {} },
      { tool: 'tool_search', input: { query: 'echo' } },
      { tool: 'mcp.demo.echo', input: { text: 'plugin-mcp' } },
      { text: '插件技能与 MCP 均可用。' },
    ],
    settings: (ctx) => {
      const config = mockMcpServer(ctx.caseDir)
      return mockProfileSettings(ctx.baseUrl, {
        permissions: { allow: ['mcp.demo.echo'], ask: [], deny: [] },
        trust: { workspaces: [], entries: [mcpTrustEntry(ctx.workspace, 'demo', config)] },
      })
    },
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => [
      '-C',
      ctx.workspace,
      '-p',
      '使用插件技能和 MCP',
      '--output-format',
      'json',
      '--no-tui',
      '--no-validation',
    ],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-600)}`,
      )
      expect(
        failures,
        ctx.json?.subtype === 'success',
        `subtype 应为 success：${ctx.json?.subtype}`,
      )
      expect(
        failures,
        JSON.stringify(ctx.requests[0]?.body.messages ?? []).includes('review-skill'),
        '首轮请求应包含插件技能索引',
      )
      const skillResult = String(ctx.requests[2]?.lastToolResultText ?? '')
      expect(
        failures,
        skillResult.includes('plugin:demo-bundle') && skillResult.includes('Check the diff.'),
        `插件技能结果应标注来源并返回正文：${skillResult.slice(0, 300)}`,
      )
      const toolResult = String(ctx.requests[4]?.lastToolResultText ?? '')
      expect(
        failures,
        toolResult.includes('ECHO:plugin-mcp'),
        `插件 MCP 工具结果应包含 ECHO:plugin-mcp：${toolResult.slice(0, 300)}`,
      )
      expect(
        failures,
        fs.existsSync(path.join(ctx.caseDir, 'mcp-probe.jsonl')),
        '插件声明的 MCP server 应真实完成握手（探针文件存在）',
      )
      expect(
        failures,
        String(ctx.json?.result ?? '').includes('插件技能与 MCP 均可用'),
        `result 不对：${ctx.json?.result}`,
      )
    },
  },
  {
    name: '45-repl-non-tty-exits',
    // 非 TTY 启动交互 REPL：打印横幅后因 stdin 结束立即优雅退出，不发起模型请求
    settings: (ctx) => mockProfileSettings(ctx.baseUrl),
    credentials: () => ({ mock: API_KEY }),
    args: (ctx) => ['-C', ctx.workspace, '--bare', '--no-tui'],
    check(ctx, failures) {
      expect(
        failures,
        ctx.code === 0,
        `退出码应为 0，实际 ${ctx.code}；stderr=${ctx.stderr.slice(-400)}`,
      )
      expect(
        failures,
        ctx.stdout.includes('mod-agent') && ctx.stdout.includes('mock-gpt'),
        `stdout 应打印 REPL 横幅：${ctx.stdout.slice(0, 300)}`,
      )
      expect(failures, ctx.requests.length === 0, `不应发起模型请求：${ctx.requests.length}`)
    },
  },
]

/* ------------------------------- 执行 ------------------------------- */

async function runScenario(def: ScenarioDef): Promise<ScenarioResult> {
  const { caseDir, workspace, home } = prepareCaseDir(def.name)
  const filesDef =
    typeof def.files === 'function' ? def.files({ caseDir, workspace, home }) : def.files
  for (const [rel, content] of Object.entries(filesDef ?? {})) {
    const target = path.join(workspace, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, replaceTemplates(content, { root: workspace }), 'utf8')
  }
  if (def.git) initGitRepo(workspace)

  const turns = def.turns
    ? replaceTemplates(typeof def.turns === 'function' ? def.turns({ workspace }) : def.turns, {
        root: workspace,
      })
    : undefined
  const routesDef =
    typeof def.routes === 'function' ? def.routes({ caseDir, workspace, home }) : def.routes
  const routes = routesDef ? replaceTemplates(routesDef, { root: workspace }) : undefined
  const scenarioMock = startMockServer({
    apiKey: API_KEY,
    workspace,
    logFile: path.join(caseDir, 'mock-requests.jsonl'),
    ...(turns ? { scenario: turns } : {}),
    ...(routes ? { routes } : {}),
  })
  const { url: scenarioUrl } = await scenarioMock.listen(0)
  if (def.before) def.before(scenarioMock)

  const meta: Meta = { caseDir, workspace, home, baseUrl: scenarioUrl }
  const settings = typeof def.settings === 'function' ? def.settings(meta) : def.settings
  const credentials =
    typeof def.credentials === 'function' ? def.credentials(meta) : def.credentials
  writeUserConfig(home, settings, credentials)

  const args = def.args(meta)
  const env = baseEnv(home, def.env ? def.env(meta) : {})
  const started = Date.now()
  const run = await runCli(args, { cwd: workspace, env })
  const durationMs = Date.now() - started

  const readWorkspaceFile = (rel: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(workspace, rel), 'utf8')
    } catch {
      return undefined
    }
  }
  const ctx: ScenarioCtx = {
    ...run,
    ...meta,
    requests: scenarioMock.requests,
    mathJs: readWorkspaceFile('src/math.js') ?? '',
    read: readWorkspaceFile,
    json: tryParseJson(run.stdout),
  }

  const failures: string[] = []
  try {
    if (def.check) def.check(ctx, failures)
    if (def.after) await def.after(ctx, failures)
  } catch (err) {
    failures.push(`断言抛错：${err instanceof Error ? err.stack : String(err)}`)
  }
  await scenarioMock.close()

  fs.writeFileSync(path.join(caseDir, 'cli-stdout.txt'), run.stdout, 'utf8')
  fs.writeFileSync(path.join(caseDir, 'cli-stderr.txt'), run.stderr, 'utf8')

  return {
    name: def.name,
    passed: failures.length === 0,
    exit: run.code,
    durationMs,
    requests: scenarioMock.requests.length,
    failures,
    ...(failures.length > 0 ? { stderrTail: run.stderr.slice(-1000) } : {}),
  }
}

async function main() {
  try {
    await fs.promises.access(cliEntry)
  } catch {
    throw new Error('找不到 dist/cli/main.js：请先运行 pnpm run build（pnpm run eval:mock 已包含）')
  }

  const options = parseArgs(process.argv.slice(2), {
    booleans: ['json', 'update-baseline'],
    values: ['only', 'concurrency', 'baseline'],
  })
  const jsonMode = options.json
  const only = options.only
  const selected = only ? scenarios.filter((item) => item.name.includes(only)) : scenarios
  if (selected.length === 0) throw new Error(`没有匹配 ${only ?? ''} 的场景`)
  if (options.updateBaseline && options.only) {
    throw new Error('--update-baseline 需要跑全部场景，不能与 --only 同用')
  }
  if (options.updateBaseline && options.baseline) {
    throw new Error('--baseline 与 --update-baseline 不能同时使用')
  }
  const parsedConcurrency = Number(options.concurrency ?? 4)
  const concurrency =
    Number.isInteger(parsedConcurrency) && parsedConcurrency > 0 ? parsedConcurrency : 4
  fs.rmSync(artifactsDir, { recursive: true, force: true })
  fs.mkdirSync(artifactsDir, { recursive: true })

  const total = selected.length
  process.stderr.write(
    `\n${chalk.bold.cyan('▶ Mock LLM E2E')} ${chalk.dim(`· ${total} 个场景 · 并发 ${Math.min(concurrency, total)}`)}\n` +
      `  ${chalk.dim('产物目录：')}${chalk.cyan(path.relative(repoRoot, artifactsDir))}\n\n`,
  )

  const startedAt = Date.now()
  const results: ScenarioResult[] = new Array<ScenarioResult>(selected.length)
  let nextIndex = 0
  let completed = 0
  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++
      if (index >= selected.length) return
      const def = selected[index]
      if (!def) return
      let result: ScenarioResult
      try {
        result = await runScenario(def)
      } catch (err) {
        result = {
          name: def.name,
          passed: false,
          exit: null,
          durationMs: 0,
          requests: 0,
          failures: [`场景启动失败：${err instanceof Error ? err.stack : String(err)}`],
        }
      }
      results[index] = result
      completed += 1
      if (!jsonMode) {
        const label = `${chalk.dim(`[${String(completed).padStart(2)}/${total}]`)} ${def.name}`
        const seconds = `${(result.durationMs / 1000).toFixed(1)}s`
        if (result.passed) {
          process.stderr.write(
            `  ${label} ${chalk.green('✔ 通过')} ${chalk.dim(`${seconds} · ${result.requests} 次 mock 请求`)}\n`,
          )
        } else {
          process.stderr.write(
            `  ${label} ${chalk.red('✘ 失败')} ${chalk.dim(`${seconds} · ${result.requests} 次 mock 请求`)}\n`,
          )
          for (const failure of result.failures) {
            process.stderr.write(`      ${chalk.red('•')} ${chalk.red(failure)}\n`)
          }
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()))

  const passed = results.filter((result) => result.passed).length
  const failed = results.length - passed
  const durationMs = Date.now() - startedAt
  const baseline = await readBaseline(repoRoot, SUITE, options.baseline)
  const comparison = compareToBaseline(baseline, results, undefined, {
    fullSuite: !options.only,
  })
  const report = {
    version: 2,
    suite: SUITE,
    total: results.length,
    passed,
    failed,
    durationMs,
    artifactsDir,
    comparison,
    results,
  }
  fs.writeFileSync(
    path.join(artifactsDir, 'report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  )
  let baselineNote
  if (options.updateBaseline) {
    const target = await writeBaseline(repoRoot, SUITE, results)
    baselineNote = `已更新基线：${path.relative(repoRoot, target).split(path.sep).join('/')}`
  }
  const archived = await archiveReport(repoRoot, SUITE, report)

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stderr.write(
      `\n  ${chalk.dim('─'.repeat(56))}\n` +
        `  ${failed === 0 ? chalk.green('✔') : chalk.red('✘')} ${chalk.bold(`通过 ${passed}/${results.length}`)}` +
        `${failed > 0 ? ` · ${chalk.red(`失败 ${failed}`)}` : ''}` +
        ` · ${chalk.dim(`用时 ${(durationMs / 1000).toFixed(1)}s`)}\n` +
        `  ${chalk.dim(formatComparison(comparison))}\n` +
        `${baselineNote ? `  ${chalk.dim(baselineNote)}\n` : ''}` +
        `  ${chalk.dim('详细报告：')}${chalk.cyan(path.relative(repoRoot, path.join(artifactsDir, 'report.json')))}\n` +
        `  ${chalk.dim('历史留档：')}${chalk.cyan(path.relative(repoRoot, archived.archivePath).split(path.sep).join('/'))}\n\n`,
    )
  }
  if (failed > 0) process.exitCode = 1
}

await main()
