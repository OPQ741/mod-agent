#!/usr/bin/env node
/**
 * 真实 PTY 下的 TUI 冒烟验证（可切换 mock / 真实大模型）。
 *
 * 默认依次验证两种 Ink 界面：
 * - fullscreen（默认备用屏）：整帧断言 logo、边框输入框、底栏与最终帧；
 * - scrollback（`--scrollback` 主屏）：静态历史留在原生滚动缓冲，动态区刷新等待状态；
 *
 * 与内存 IO 单测不同，本脚本真的分配伪终端、以交互方式启动构建产物 CLI，
 * 逐字输入 prompt、等待模型回复、输入 /exit，并对应用实际写出的整帧 / 输出做断言。
 *
 * 用法：
 *   pnpm run verify:tui-pty                  # 默认 mock 大模型（离线、无需 Key），两种界面都跑
 *   pnpm run verify:tui-pty -- --llm real    # 用本机已配置的真实大模型（~/.mod 或环境变量）
 *   pnpm run verify:tui-pty -- --screen scrollback
 *   node scripts/verify/verify-tui-pty.ts --help
 *
 * PTY 后端（不新增仓库依赖）：
 * - Linux / macOS：系统自带 `script` + `stty`；
 * - Windows：可选依赖 Python 包 pywinpty（`pip install pywinpty`）。可用
 *   MOD_AGENT_PTY_PYTHONPATH 指向额外模块目录（如 `pip install --target` 的结果）。
 *   缺少后端时默认明确跳过并退出 0；加 `--require-pty` 则视为失败（适合门禁）。
 *
 * 产物：artifacts/tui-pty/<target>/<screen>/（report.json、final-frame.txt、app-stdout.tee、
 * pty-raw.txt、mock-requests.jsonl、workspace、home）。退出码：验证失败为 1。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startMockServer, type MockServer } from '../../evals/mock-llm/server.ts'
import { fail, ok, paint, step, warn } from '../lib/term.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'main.js')
const teeHook = path.join(here, 'pty-tee.ts')
const pythonDriver = path.join(here, 'pty-windows-driver.py')
const artifactsRoot = path.join(repoRoot, 'artifacts', 'tui-pty')

const ROWS = 30
const COLS = 110
const MOCK_KEY = 'sk-mock-mod-agent-tui-0000'
const MOCK_MODEL = 'mock-tui-model'
const MOCK_REPLY =
  'MOCK_TUI_REPLY 你好，这是 mock 模型在真实终端里的回复。\n\n- 首行有强调圆点\n- 完成摘要已弱化'
const MOCK_PROMPT = '请回复一段测试文本'
const REAL_PROMPT = '请只回复一行：REAL_TUI_OK，不要调用任何工具。'
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g
// Ink（interactive + TTY）每帧被同步更新标记 ?2026h / ?2026l 包裹；旧手写整帧重绘的前缀保留作兜底。
const INK_FRAME_PREFIX = '\x1b[?2026h'
const INK_FRAME_SUFFIX = '\x1b[?2026l'
const LEGACY_FRAME_PREFIX = '\x1b[?7l\x1b[H'

type Target = 'mock' | 'real'
type Screen = 'fullscreen' | 'scrollback'

interface ResolvedCliOptions {
  help: false
  target: Target
  screen: Screen | 'all'
  timeout: number
  requirePty: boolean
  keepTee: boolean
}

type TuiStep =
  | {
      action: 'wait'
      name: string
      contains?: string | string[]
      containsAny?: string | string[]
      timeoutMs: number
    }
  | { action: 'sleep'; name: string; ms?: number }
  | { action: 'type'; name: string; text: string; enter?: boolean; delayMs?: number }
  | { action: 'wait_exit'; name: string; timeoutMs: number }

interface StepReport {
  name: string
  action: string
  ok: boolean
  elapsedMs: number
  error?: string
}

interface PtyRunResult {
  ok: boolean
  steps?: StepReport[]
  error?: string
  rawFile: string
}

interface CheckItem {
  name: string
  ok: boolean
  detail?: string
}

interface Frame {
  raw: string
  plain: string
}

interface ValidationResult {
  checks: CheckItem[]
  frames: Frame[]
  finalFrame: Frame | undefined
  finalPlain: string
}

interface PythonCandidate {
  bin: string
  args: string[]
}

type PtyBackend =
  | { kind: 'python-winpty'; python: PythonCandidate }
  | { kind: 'posix-script' }
  | { kind: 'unavailable'; reason: string }

function helpText(): string {
  return `真实 PTY TUI 验证（fullscreen / scrollback）

选项：
  --llm <mock|real>       使用本地 mock 大模型（默认）或本机配置的真实大模型
  --screen <all|fullscreen|scrollback>
                          验证哪种界面（默认 all）
  --timeout <ms>          等待模型完成 / 超时上限（默认 mock 30000，real 180000）
  --require-pty           找不到 PTY 后端时判失败而不是跳过
  --keep-tee              保留并打印 tee / 原始输出路径（产物本来就会落盘）
  -h, --help              显示帮助

环境变量：
  MOD_AGENT_PTY_PYTHONPATH  Windows 下额外的 Python 模块目录（pywinpty 所在处）
`
}

function parseCliArgs(): { help: true } | ResolvedCliOptions {
  const parsed = parseArgs({
    options: {
      llm: { type: 'string', default: 'mock' },
      screen: { type: 'string', default: 'all' },
      target: { type: 'string' },
      timeout: { type: 'string' },
      'require-pty': { type: 'boolean', default: false },
      'keep-tee': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  })
  const options = parsed.values
  if (options.help) return { help: true }
  const rawTarget = options.target ?? options.llm ?? 'mock'
  if (rawTarget !== 'mock' && rawTarget !== 'real') {
    throw new Error(`--llm 只能是 mock 或 real，收到 ${rawTarget}`)
  }
  const screen = options.screen ?? 'all'
  if (screen !== 'all' && screen !== 'fullscreen' && screen !== 'scrollback') {
    throw new Error(`--screen 只能是 all / fullscreen / scrollback，收到 ${screen}`)
  }
  const timeout =
    options.timeout === undefined
      ? rawTarget === 'real'
        ? 180_000
        : 30_000
      : Number(options.timeout)
  if (!Number.isFinite(timeout) || timeout < 1_000) {
    throw new Error(`--timeout 必须是 >= 1000 的毫秒数，收到 ${String(options.timeout)}`)
  }
  return {
    help: false,
    target: rawTarget,
    screen,
    timeout,
    requirePty: options['require-pty'] === true,
    keepTee: options['keep-tee'] === true,
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function appendNodeOption(env: NodeJS.ProcessEnv, extra: string): void {
  env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${extra}` : extra
}

function basePtyEnv(caseDir: string, target: Target, teeFile: string): NodeJS.ProcessEnv {
  const home = path.join(caseDir, 'home')
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NO_COLOR
  delete env.MOD_AGENT_TERM
  if (target === 'mock') {
    for (const key of [
      'MOD_AGENT_PROVIDER',
      'MOD_AGENT_MANAGED_SETTINGS',
      'OPENAI_BASE_URL',
      'ANTHROPIC_BASE_URL',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
    ]) {
      delete env[key]
    }
    env.HOME = home
    env.USERPROFILE = home
  }
  // 固定一套现代终端能力，保证颜色 / Unicode 符号在 PTY 外壳里稳定开启。
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.FORCE_COLOR = '3'
  if (process.platform === 'win32') env.WT_SESSION = '1'
  appendNodeOption(env, `--import "${pathToFileURL(teeHook).href}"`)
  env.MOD_AGENT_PTY_TEE = teeFile
  // preload 在 CLI 进程 exit 事件里写该标记文件；winpty 的 isalive() 在输出量大时
  // 可能不随子进程退出翻转，用它作为“CLI 进程确实结束”的可靠判据。
  env.MOD_AGENT_PTY_EXIT_MARKER = path.join(caseDir, 'exit-marker.txt')
  return env
}

function prepareCaseDir(
  target: Target,
  screen: Screen,
): { caseDir: string; workspace: string; home: string } {
  const caseDir = path.join(artifactsRoot, target, screen)
  fs.rmSync(caseDir, { recursive: true, force: true })
  const workspace = path.join(caseDir, 'workspace')
  const home = path.join(caseDir, 'home')
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'README.md'), '# mod-agent TUI PTY verification\n', 'utf8')
  return { caseDir, workspace, home }
}

function pythonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  const extra = process.env.MOD_AGENT_PTY_PYTHONPATH
  if (extra) {
    const current = process.env.PYTHONPATH
    env.PYTHONPATH = current ? `${extra}${path.delimiter}${current}` : extra
  }
  return env
}

function findPythonWithWinpty(): PythonCandidate | undefined {
  const env = pythonEnv()
  const candidates: PythonCandidate[] = [
    { bin: 'python', args: [] },
    { bin: 'py', args: ['-3'] },
  ]
  for (const candidate of candidates) {
    const version = spawnSync(candidate.bin, [...candidate.args, '--version'], {
      env,
      encoding: 'utf8',
    })
    if (version.error || version.status !== 0) continue
    const probe = spawnSync(candidate.bin, [...candidate.args, '-c', 'import winpty'], {
      env,
      encoding: 'utf8',
    })
    if (probe.status === 0) return candidate
  }
  return undefined
}

function detectBackend(): PtyBackend {
  if (process.platform === 'win32') {
    const python = findPythonWithWinpty()
    if (python) return { kind: 'python-winpty', python }
    return {
      kind: 'unavailable',
      reason:
        'Windows 真实 PTY 需要可选 Python 依赖 pywinpty；可执行 pip install pywinpty，' +
        '或用 MOD_AGENT_PTY_PYTHONPATH 指向已安装目录',
    }
  }
  const probe = spawnSync('sh', ['-c', 'command -v script && command -v stty'], {
    encoding: 'utf8',
  })
  if (probe.status !== 0) {
    return {
      kind: 'unavailable',
      reason: '未找到系统 script / stty（Linux util-linux 或 macOS 自带脚本工具）',
    }
  }
  return { kind: 'posix-script' }
}

function writeMockConfig(home: string, baseUrl: string): void {
  const modDir = path.join(home, '.mod')
  fs.mkdirSync(modDir, { recursive: true })
  const settings = {
    activeProfile: 'mock-tui',
    profiles: {
      'mock-tui': {
        provider: 'openai-compat',
        model: MOCK_MODEL,
        baseUrl: `${baseUrl}/v1`,
        authRequired: true,
        allowPrivateNetwork: true,
      },
    },
    mode: 'edit',
    permissionMode: 'acceptEdits',
    ui: { theme: 'default' },
  }
  fs.writeFileSync(
    path.join(modDir, 'settings.json'),
    `${JSON.stringify(settings, null, 2)}\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(modDir, 'credentials.json'),
    `${JSON.stringify({ 'mock-tui': MOCK_KEY }, null, 2)}\n`,
    'utf8',
  )
}

function buildCliArgs(target: Target, workspace: string, screen: Screen): string[] {
  const args = ['-C', workspace, '--trust-workspace', '--theme', 'default']
  if (screen === 'scrollback') args.push('--scrollback')
  if (target === 'mock') {
    args.push('--mode', 'edit', '--permission-mode', 'acceptEdits')
  } else {
    // 真实模型验证只读问答，避免自动化流程触发需要人工确认的写操作。
    args.push('--mode', 'ask')
  }
  return args
}

function buildSteps(target: Target, timeout: number, prompt: string): TuiStep[] {
  const completionWait: TuiStep =
    target === 'mock'
      ? {
          action: 'wait',
          name: 'mock 回复与收尾摘要',
          contains: ['MOCK_TUI_REPLY', '✓ 完成'],
          timeoutMs: timeout,
        }
      : {
          action: 'wait',
          name: '真实模型回复与收尾摘要',
          containsAny: ['✓ 完成', '✗ 失败', '⚠ 等待审批'],
          timeoutMs: timeout,
        }
  return [
    {
      action: 'wait',
      name: '启动画面就绪',
      contains: ['输入任务开始', '/help 查看命令'],
      // Ink 已打包进产物（不再运行时解析 es-toolkit/compat），冷启动通常是秒级；
      // 仍留 30s 余量覆盖 CI / 慢盘的首次加载。
      timeoutMs: 30_000,
    },
    // 初始帧会先以占位符渲染一次，稍等片刻让 REPL 真正接管按键输入。
    { action: 'sleep', name: '等待输入接管', ms: 500 },
    { action: 'type', name: '逐字输入 prompt', text: prompt, enter: true, delayMs: 18 },
    completionWait,
    { action: 'sleep', name: '等待终帧稳定', ms: 600 },
    { action: 'type', name: '输入 /exit', text: '/exit', enter: true, delayMs: 20 },
    { action: 'wait_exit', name: '/exit 退出进程', timeoutMs: 8_000 },
  ]
}

function toList(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value
  return value ? [value] : []
}

function runPosixPty({
  caseDir,
  workspace,
  env,
  cliArgs,
  steps,
}: {
  caseDir: string
  workspace: string
  env: NodeJS.ProcessEnv
  cliArgs: string[]
  steps: TuiStep[]
}): Promise<PtyRunResult> {
  const wrapper = path.join(caseDir, 'run-cli.sh')
  const command = [process.execPath, cliEntry, ...cliArgs]
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nstty rows ${ROWS} cols ${COLS} 2>/dev/null || true\nexec ${command
      .map(shellQuote)
      .join(' ')}\n`,
    'utf8',
  )
  fs.chmodSync(wrapper, 0o755)
  const scriptArgs =
    process.platform === 'darwin'
      ? ['-q', '/dev/null', '/bin/sh', wrapper]
      : ['-qefc', `sh ${shellQuote(wrapper)}`, '/dev/null']
  const child = spawn('script', scriptArgs, {
    cwd: workspace,
    env,
  })
  let raw = ''
  let exited = false
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => (raw += chunk))
  child.stderr.on('data', (chunk: string) => (raw += chunk))
  child.on('close', () => {
    exited = true
  })

  const plainNow = (): string => stripAnsi(raw)
  const waitFor = async (
    currentStep: Extract<TuiStep, { action: 'wait' }>,
  ): Promise<string | undefined> => {
    const contains = toList(currentStep.contains)
    const anyOf = toList(currentStep.containsAny)
    const deadline = Date.now() + currentStep.timeoutMs
    while (Date.now() < deadline) {
      const plain = plainNow()
      const allOk = contains.every((item) => plain.includes(item))
      const anyOk = anyOf.length === 0 || anyOf.some((item) => plain.includes(item))
      if (allOk && anyOk) return undefined
      if (exited) {
        await delay(150)
        const last = plainNow()
        const okAll = contains.every((item) => last.includes(item))
        const okAny = anyOf.length === 0 || anyOf.some((item) => last.includes(item))
        if (okAll && okAny) return undefined
        return `进程已退出，等待「${currentStep.name}」时未匹配到目标文本`
      }
      await delay(50)
    }
    return `等待「${currentStep.name}」超时（${currentStep.timeoutMs}ms）`
  }
  const typeText = async (currentStep: Extract<TuiStep, { action: 'type' }>): Promise<void> => {
    for (const ch of currentStep.text) {
      if (exited) return
      child.stdin.write(ch)
      await delay(currentStep.delayMs ?? 18)
    }
    if (currentStep.enter !== false) {
      await delay(120)
      child.stdin.write('\r')
    }
  }

  return (async () => {
    const stepReports: StepReport[] = []
    let failure: string | undefined
    for (const currentStep of steps) {
      const started = Date.now()
      let error: string | undefined
      if (currentStep.action === 'wait') error = await waitFor(currentStep)
      else if (currentStep.action === 'type') await typeText(currentStep)
      else if (currentStep.action === 'sleep') await delay(currentStep.ms ?? 100)
      else if (currentStep.action === 'wait_exit') {
        const deadline = Date.now() + currentStep.timeoutMs
        while (!exited && Date.now() < deadline) await delay(50)
        if (!exited) error = `进程在 ${currentStep.timeoutMs}ms 内没有退出`
      } else {
        error = `不支持的步骤动作：${String((currentStep as { action?: unknown }).action)}`
      }
      stepReports.push({
        name: currentStep.name,
        action: currentStep.action,
        ok: !error,
        elapsedMs: Date.now() - started,
        ...(error ? { error } : {}),
      })
      if (error) {
        failure = `${currentStep.name}: ${error}`
        break
      }
    }
    if (!exited) {
      child.kill()
      await delay(200)
    }
    const rawFile = path.join(caseDir, 'pty-raw.txt')
    fs.writeFileSync(rawFile, raw, 'utf8')
    return { ok: !failure, steps: stepReports, ...(failure ? { error: failure } : {}), rawFile }
  })()
}

function runPythonPty({
  caseDir,
  workspace,
  env,
  cliArgs,
  steps,
  python,
}: {
  caseDir: string
  workspace: string
  env: NodeJS.ProcessEnv
  cliArgs: string[]
  steps: TuiStep[]
  python: PythonCandidate
}): Promise<PtyRunResult> {
  const rawFile = path.join(caseDir, 'pty-raw.txt')
  const configPath = path.join(caseDir, 'pty-config.json')
  const config = {
    command: [process.execPath, cliEntry, ...cliArgs],
    cwd: workspace,
    env,
    rows: ROWS,
    cols: COLS,
    rawFile,
    steps,
    exitMarker: env.MOD_AGENT_PTY_EXIT_MARKER,
  }
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return new Promise((resolve) => {
    const child = spawn(python.bin, [...python.args, pythonDriver, configPath], {
      cwd: repoRoot,
      env: pythonEnv(),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => (stdout += chunk))
    child.stderr.on('data', (chunk: string) => (stderr += chunk))
    child.on('error', (error: Error) => {
      resolve({ ok: false, error: `无法启动 Python PTY 驱动：${error.message}`, rawFile })
    })
    child.on('close', () => {
      const line = stdout
        .split(/\r?\n/u)
        .reverse()
        .find((item) => item.startsWith('MOD_PTY_RESULT '))
      if (!line) {
        resolve({
          ok: false,
          error: `Python PTY 驱动没有返回结果：${(stderr || stdout).trim().slice(0, 600)}`,
          rawFile,
        })
        return
      }
      try {
        resolve(JSON.parse(line.slice('MOD_PTY_RESULT '.length)) as PtyRunResult)
      } catch (error) {
        resolve({ ok: false, error: `解析 Python PTY 结果失败：${errorText(error)}`, rawFile })
      }
    })
  })
}

function extractFrames(teeText: string): Frame[] {
  const isInk = teeText.includes(INK_FRAME_PREFIX)
  const split = isInk ? INK_FRAME_PREFIX : LEGACY_FRAME_PREFIX
  return teeText
    .split(split)
    .slice(1)
    .map((raw) => ({ raw: isInk ? (raw.split(INK_FRAME_SUFFIX)[0] ?? '') : raw }))
    .map(({ raw }) => ({
      raw,
      plain: stripAnsi(raw).replace(/\r\n/g, '\n'),
    }))
}

function chooseFinalFrame(frames: readonly Frame[], target: Target): Frame | undefined {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index]
    if (!frame) continue
    if (target === 'mock' && frame.plain.includes('✓ 完成')) return frame
    if (target === 'real' && (frame.plain.includes('✓ 完成') || frame.plain.includes('✗ 失败'))) {
      return frame
    }
  }
  return frames[frames.length - 1]
}

function makeChecker(
  checks: CheckItem[],
): (name: string, condition: unknown, detail?: string) => void {
  return (name, condition, detail) => {
    checks.push({ name, ok: Boolean(condition), ...(condition ? {} : { detail: detail ?? '' }) })
  }
}

function validateScrollback({
  teeFile,
  target,
  prompt,
}: {
  teeFile: string
  target: Target
  prompt: string
}): ValidationResult {
  const checks: CheckItem[] = []
  const check = makeChecker(checks)
  const teeText = fs.existsSync(teeFile) ? fs.readFileSync(teeFile, 'utf8') : ''
  const plain = stripAnsi(teeText).replace(/\r\n/g, '\n')
  const marker = '●'

  check(
    '未进入备用屏幕，保留终端原生滚动历史',
    !teeText.includes('\x1b[?1049h') &&
      !teeText.includes('\x1b[2J') &&
      !teeText.includes('\x1b[3J'),
    '滚动历史模式写了进入备用屏或全屏清屏序列',
  )
  check(
    '启动横幅展示模型与模式信息',
    plain.includes(`mod-agent v0.0.0 · ${MOCK_MODEL} · edit`) &&
      plain.includes('输入任务开始，/help 查看命令') &&
      plain.includes('✓ 就绪'),
    '输出缺少模型 / 模式 / 输入提示 / 就绪状态',
  )
  check(
    '用户输入行有提示符',
    plain.includes(`❯ ${prompt}`) || plain.includes(`> ${prompt}`),
    `输出找不到用户输入行「${prompt}」`,
  )
  check(
    '用户输入行仍带背景带',
    // eslint-disable-next-line no-control-regex
    /\x1b\[(?:40|48;5;\d+|48;2;[\d;]+)m(?:\x1b\[[0-9;]*m)*[^\r\n]*❯/.test(teeText),
    '用户输入行没有背景色 SGR',
  )
  if (target === 'mock') {
    check(
      '助手回复块保留强调圆点与完整正文',
      plain.includes(`${marker} AI 回复`) && plain.includes('MOCK_TUI_REPLY'),
      '输出找不到助手回复块标题或 MOCK_TUI_REPLY 正文',
    )
  } else {
    check(
      '助手回复块保留强调圆点',
      plain.includes(`${marker} AI 回复`),
      '输出找不到带强调圆点的助手回复块标题',
    )
  }
  const completionAt = teeText.lastIndexOf('✓ 完成')
  const summaryChunk =
    completionAt >= 0 ? teeText.slice(Math.max(0, completionAt - 400), completionAt + 1) : ''
  check(
    '收尾摘要已弱化为暗色',
    completionAt >= 0 && summaryChunk.includes('\x1b[2m'),
    '完成摘要缺少暗色 SGR（2m）样式',
  )
  check(
    '过程日志只留在动态区，不追加等待日志',
    !plain.includes('已等待') && !plain.includes('⋯'),
    '输出追加了等待日志 / 心跳行',
  )
  check(
    '静态历史内容完整（保留动态刷新记录）',
    plain.includes('MOCK_TUI_REPLY') && plain.length > 100,
    '输出内容过短，可能未进入滚动历史 TUI',
  )

  const lines = plain.trimEnd().split('\n')
  const finalPlain = lines.slice(-40).join('\n')
  return { checks, frames: [], finalFrame: undefined, finalPlain }
}

function validateFrames({
  teeFile,
  target,
  prompt,
  ascii,
}: {
  teeFile: string
  target: Target
  prompt: string
  ascii: boolean
}): ValidationResult {
  const checks: CheckItem[] = []
  const check = makeChecker(checks)
  const teeText = fs.existsSync(teeFile) ? fs.readFileSync(teeFile, 'utf8') : ''
  const frames = extractFrames(teeText)
  check('CLI 写出了可审计的整帧', frames.length > 0, `tee 文件 ${teeFile} 中未找到整帧标记`)
  const finalFrame = chooseFinalFrame(frames, target)
  if (!finalFrame) {
    return { checks, frames, finalFrame: undefined, finalPlain: '' }
  }
  const plain = finalFrame.plain
  const marker = ascii ? '*' : '●'

  check(
    '最终帧已回到就绪状态，无等待日志残留',
    plain.includes('✓ 就绪') &&
      !plain.includes('已等待') &&
      !plain.includes('等待模型响应') &&
      !plain.includes('⋯'),
    '最终帧仍残留等待日志或未回到就绪状态',
  )
  check(
    '用户输入行有提示符',
    plain.includes(`❯ ${prompt}`) || plain.includes(`> ${prompt}`),
    `最终帧找不到用户输入行「${prompt}」`,
  )
  if (target === 'mock') {
    check(
      '助手回复以强调圆点开头且正文完整',
      new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+MOCK_TUI_REPLY`).test(plain),
      `最终帧找不到「${marker} MOCK_TUI_REPLY」助手回复块`,
    )
    check(
      '头部展示模型与模式信息',
      plain.includes(`mod-agent v0.0.0 · ${MOCK_MODEL} · edit`) &&
        plain.includes('输入任务开始，/help 查看命令'),
      '最终帧缺少模型 / 模式 / 输入提示信息',
    )
  } else {
    check(
      '助手回复以强调圆点开头且正文非空',
      new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\S+`).test(plain),
      '最终帧找不到带强调圆点的助手回复',
    )
  }
  check(
    '输入框边框与底栏帮助 / 内存占用保留',
    (ascii
      ? plain.includes('+') && plain.includes('| >')
      : plain.includes('╭') && plain.includes('╰')) &&
      plain.includes('/help 命令') &&
      plain.includes('内存 '),
    '最终帧缺少输入框边框或底栏帮助 / 内存信息',
  )
  check(
    '用户输入行仍带背景带',
    // eslint-disable-next-line no-control-regex
    /\x1b\[(?:40|48;5;\d+|48;2;[\d;]+)m(?:\x1b\[[0-9;]*m)*[^\r\n]*❯/.test(finalFrame.raw),
    '最终帧用户输入行没有背景色 SGR',
  )
  check(
    '收尾摘要已弱化为暗色',
    // eslint-disable-next-line no-control-regex
    /\x1b\[2m[^\r\n]*✓ 完成/.test(finalFrame.raw),
    '最终帧的完成摘要没有被暗色 SGR（2m）包裹',
  )
  check('进程退出前保留了完整终帧', frames.length > 1, '整帧数量过少，可能未进入全屏 TUI')
  return { checks, frames, finalFrame, finalPlain: plain }
}

async function main(): Promise<number> {
  let options: ResolvedCliOptions
  try {
    const parsed = parseCliArgs()
    if (parsed.help) {
      console.log(helpText())
      return 0
    }
    options = parsed
  } catch (error) {
    console.error(fail(errorText(error)))
    return 2
  }
  if (!fs.existsSync(cliEntry)) {
    console.error(
      fail(`缺少构建产物 ${path.relative(repoRoot, cliEntry)}，请先运行 pnpm run build`),
    )
    return 1
  }

  const backend = detectBackend()
  if (backend.kind === 'unavailable') {
    const message = `跳过真实 PTY 验证：${backend.reason}`
    if (options.requirePty) {
      console.error(fail(message))
      return 1
    }
    console.log(warn(message))
    return 0
  }

  const screens: Screen[] =
    options.screen === 'all' ? ['fullscreen', 'scrollback'] : [options.screen]
  const backendLabel = backend.kind === 'posix-script' ? 'posix-script' : 'python-winpty'
  const prompt = options.target === 'mock' ? MOCK_PROMPT : REAL_PROMPT
  let allOk = true

  for (const screen of screens) {
    const { caseDir, workspace, home } = prepareCaseDir(options.target, screen)
    const teeFile = path.join(caseDir, 'app-stdout.tee')
    const env = basePtyEnv(caseDir, options.target, teeFile)
    const cliArgs = buildCliArgs(options.target, workspace, screen)
    const steps = buildSteps(options.target, options.timeout, prompt)
    console.log(
      step(
        `真实 PTY 验证（${screen}）：${options.target === 'mock' ? 'mock 大模型' : '真实大模型'} · ` +
          `${backendLabel} · ${COLS}×${ROWS}`,
      ),
    )

    let mock: MockServer | undefined
    let runResult: PtyRunResult
    try {
      if (options.target === 'mock') {
        mock = startMockServer({
          apiKey: MOCK_KEY,
          workspace,
          scenario: [{ text: MOCK_REPLY }],
          logFile: path.join(caseDir, 'mock-requests.jsonl'),
        })
        const { url } = await mock.listen(0)
        writeMockConfig(home, url)
      }
      runResult =
        backend.kind === 'posix-script'
          ? await runPosixPty({ caseDir, workspace, env, cliArgs, steps })
          : await runPythonPty({
              caseDir,
              workspace,
              env,
              cliArgs,
              steps,
              python: backend.python,
            })
    } finally {
      if (mock) await mock.close()
    }

    const validation =
      screen === 'scrollback'
        ? validateScrollback({ teeFile, target: options.target, prompt })
        : validateFrames({ teeFile, target: options.target, prompt, ascii: false })
    const checks = validation.checks
    const failedChecks = checks.filter((item) => !item.ok)
    const overallOk = runResult.ok && failedChecks.length === 0
    allOk = allOk && overallOk

    const report = {
      target: options.target,
      screen,
      backend: backendLabel,
      rows: ROWS,
      cols: COLS,
      prompt,
      ok: overallOk,
      run: runResult,
      checks,
      frames: validation.frames.length,
      artifacts: {
        report: path.join(caseDir, 'report.json'),
        finalFrame: path.join(caseDir, 'final-frame.txt'),
        appStdoutTee: teeFile,
        ptyRaw: path.join(caseDir, 'pty-raw.txt'),
      },
    }
    fs.mkdirSync(caseDir, { recursive: true })
    fs.writeFileSync(
      path.join(caseDir, 'report.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    )
    fs.writeFileSync(path.join(caseDir, 'final-frame.txt'), validation.finalPlain, 'utf8')

    if (!runResult.ok) {
      console.error(fail(`PTY 交互失败（${screen}）：${runResult.error ?? ''}`))
      for (const item of runResult.steps ?? []) {
        if (!item.ok) console.error(fail(`  ${item.name}：${item.error ?? ''}`))
      }
    }
    for (const item of checks) {
      if (item.ok) console.log(ok(item.name))
      else console.error(fail(`${item.name}${item.detail ? `（${item.detail}）` : ''}`))
    }
    if (options.keepTee) {
      console.log(paint.dim(`  tee：${teeFile}`))
      console.log(paint.dim(`  raw：${path.join(caseDir, 'pty-raw.txt')}`))
    }
    console.log(paint.dim(`  报告：${path.relative(repoRoot, path.join(caseDir, 'report.json'))}`))
    if (!overallOk && validation.finalPlain) {
      console.error(paint.dim('\n最终快照（截取最后 24 行）：'))
      const lines = validation.finalPlain.split('\n')
      for (const line of lines.slice(-24)) console.error(paint.dim(`  ${line}`))
    }
  }

  if (!allOk) return 1
  console.log(ok(`真实 PTY 验证通过（${options.target}：${screens.join(' + ')}）`))
  return 0
}

process.exitCode = await main()
