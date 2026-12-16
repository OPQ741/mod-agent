#!/usr/bin/env node
/**
 * Mock LLM 端到端测试：真实执行构建产物 CLI，对接本地 mock-llm/server.mjs。
 *
 * 与 `evals/run.mjs` 的区别：
 * - `pnpm run eval` 走 `--script`（ScriptedProvider），跳过 HTTP 与协议适配层；
 * - 本脚本走真实 HTTP + SSE，覆盖 `openai-compat` / `anthropic` 两个 provider 的请求拼装、
 *   流式分片解析、工具调用回灌、鉴权失败与 429 重试，不联网、不用真实 API Key。
 *
 * 每个场景独立临时工作区（src/math.js 带 bug）与独立 HOME，不读取也不写真实 ~/.mod。
 * 用法：pnpm run eval:mock（或 dist 已构建时 node evals/mock-llm/run.mjs）
 * stdout 输出 JSON 摘要，stderr 输出人读结果；失败退出码 1。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockServer } from './server.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'main.js')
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

const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-mock-eval-'))

function makeWorkspace(name) {
  const workspace = path.join(runRoot, name, 'workspace')
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  fs.mkdirSync(path.join(workspace, 'test'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'src', 'math.js'), BUGGY_MATH, 'utf8')
  fs.writeFileSync(path.join(workspace, 'test', 'math.test.js'), TEST_FILE, 'utf8')
  fs.writeFileSync(path.join(workspace, 'package.json'), PACKAGE_JSON, 'utf8')
  const home = path.join(runRoot, name, 'home')
  fs.mkdirSync(home, { recursive: true })
  return { workspace, home }
}

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    const timer = setTimeout(() => {
      stderr += '\n[mock-eval] CLI 超时，强制结束子进程\n'
      child.kill()
    }, 60_000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

/** 隔离 HOME：不读真实 Key、不写真实 ~/.mod 状态库与信任记录。 */
function baseEnv(home, extra = {}) {
  const env = { ...process.env }
  delete env.MOD_AGENT_PROVIDER
  delete env.OPENAI_BASE_URL
  delete env.ANTHROPIC_BASE_URL
  delete env.OPENAI_API_KEY
  delete env.ANTHROPIC_API_KEY
  env.USERPROFILE = home
  env.HOME = home
  return { ...env, ...extra }
}

function tryParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function expect(failures, condition, message) {
  if (!condition) failures.push(message)
}

/** 组装一次 headless CLI 调用的通用参数；各场景只覆盖差异项。 */
function cliArgs({
  workspace,
  baseUrl,
  provider = 'openai-compat',
  model = provider === 'anthropic' ? 'mock-claude' : 'mock-gpt',
  prompt = '修复 src/math.js 中的 add 函数',
  permissionMode = 'acceptEdits',
  outputFormat = 'json',
}) {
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

/* ------------------------------- 场景 ------------------------------- */

const scenarios = [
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
]

/* ------------------------------- 执行 ------------------------------- */

async function runScenario(def) {
  const { workspace, home } = makeWorkspace(def.name)
  const scenarioMock = startMockServer({
    apiKey: API_KEY,
    workspace,
    logFile: path.join(runRoot, def.name, 'mock-requests.jsonl'),
  })
  const { url: scenarioUrl } = await scenarioMock.listen(0)
  if (def.before) def.before(scenarioMock)

  const args = def.args({ workspace, baseUrl: scenarioUrl })
  const env = baseEnv(home, def.env ? def.env() : {})
  const started = Date.now()
  const run = await runCli(args, { cwd: workspace, env })
  const durationMs = Date.now() - started

  const ctx = {
    ...run,
    workspace,
    requests: scenarioMock.requests,
    mathJs: fs.readFileSync(path.join(workspace, 'src', 'math.js'), 'utf8'),
    json: tryParseJson(run.stdout),
  }
  await scenarioMock.close()

  const failures = []
  try {
    def.check(ctx, failures)
  } catch (err) {
    failures.push(`断言抛错：${err instanceof Error ? err.stack : String(err)}`)
  }

  fs.writeFileSync(path.join(runRoot, def.name, 'cli-stdout.txt'), run.stdout, 'utf8')
  fs.writeFileSync(path.join(runRoot, def.name, 'cli-stderr.txt'), run.stderr, 'utf8')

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

  const startedAt = Date.now()
  const results = []
  for (const def of scenarios) {
    results.push(await runScenario(def))
  }

  const passed = results.filter((result) => result.passed).length
  const report = {
    version: 1,
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Date.now() - startedAt,
    artifactsDir: runRoot,
    results,
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  process.stderr.write(
    `\nMock LLM E2E：${passed}/${results.length} 通过，用时 ${(report.durationMs / 1000).toFixed(1)}s\n`,
  )
  for (const result of results) {
    process.stderr.write(
      `${result.passed ? '✓' : '✗'} ${result.name} (exit=${result.exit}, ${result.durationMs}ms, mock 请求 ${result.requests} 次)` +
        `${result.failures.length > 0 ? `\n  - ${result.failures.join('\n  - ')}` : ''}\n`,
    )
  }
  process.stderr.write(`产物目录：${runRoot}\n`)
  if (passed !== results.length) process.exitCode = 1
}

await main()
