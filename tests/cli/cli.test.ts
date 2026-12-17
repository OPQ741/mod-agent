/**
 * CLI 端到端测试（ADR-7 CLI-first / usage.md §4）。
 *
 * 用 `runCli(argv, { io: createMemoryIo(), cwd, homeDir, env })` 把 CLI 当库来调：
 * 不 fork 子进程、不碰真实 HOME、不联网（模型走 `--script` 回放）。
 *
 * 三条硬要求在这里被逐条验证：
 * 1. stdout 只有机器可读的结果，日志与提示一律走 stderr；
 * 2. `--output-format json` 是一个对象，`stream-json` 是每行一个对象 + 末尾 result；
 * 3. 退出码就是成败：0 成功、1 失败、2 被人打断或挡在审批上。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { runCli } from '../../src/cli/index'
import { createMemoryIo } from '../../src/cli/io'
import { renderEventText, parseOutputFormat, buildJsonResult } from '../../src/cli/ui/render'
import { createInteractivePrompter, createDenyResolver } from '../../src/cli/approval'
import { EXIT_ERROR, EXIT_OK, EXIT_BLOCKED } from '../../src/runtime/driver'
import { SqliteStore } from '../../src/store/sqlite'
import { TrustStore } from '../../src/config/trust-store'
import { ModelProfileSchema } from '../../src/model/profiles'
import { saveModelProfiles } from '../../src/config/settings'
import { saveProfileCredential } from '../../src/cli/credentials'
import { removeTempDir, type TempWorkspace } from '../helpers'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) await removeTempDir(dir)
  }
})

async function tempDir(prefix = 'mod-cli-'): Promise<string> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const dir = await fs.realpath(raw)
  temps.push(dir)
  return dir
}

interface CliRun {
  code: number
  stdout: string
  stderr: string
}

async function run(
  argv: string[],
  options: {
    cwd: string
    homeDir: string
    env?: NodeJS.ProcessEnv
    isTty?: boolean
    answers?: string[]
  },
): Promise<CliRun> {
  const io = createMemoryIo({
    isTty: options.isTty ?? false,
    ...(options.answers ? { answers: options.answers } : {}),
  })
  const code = await runCli(argv, {
    io,
    cwd: options.cwd,
    homeDir: options.homeDir,
    // 不继承真实环境：避免宿主上的 ANTHROPIC_API_KEY / MOD_AGENT_* 影响断言
    env: options.env ?? {},
    // 首次配置要求输入/输出都是 TTY；测试里跟随 isTty 一起开
    isOutputTty: options.isTty ?? false,
  })
  return { code, stdout: io.stdoutText(), stderr: io.stderrText() }
}

/** 一个"读一个文件然后收尾"的离线脚本。 */
async function writeScript(dir: string, steps: unknown[]): Promise<string> {
  const file = path.join(dir, 'script.json')
  await fs.writeFile(file, JSON.stringify(steps), 'utf8')
  return file
}

/** 把临时目录变成有提交的 Git 仓库（worktree 用例的前提）。 */
async function initGitRepo(dir: string): Promise<void> {
  const git = async (args: readonly string[]) =>
    promisify(execFile)('git', args as string[], { cwd: dir, windowsHide: true, shell: false })
  await git(['init', '-b', 'main'])
  await git(['config', 'user.email', 'test@example.com'])
  await git(['config', 'user.name', 'Test'])
  await fs.writeFile(path.join(dir, 'README.md'), '# repo\n', 'utf8')
  await git(['add', '.'])
  await git(['commit', '-m', 'init'])
}

async function setup(): Promise<{ cwd: string; homeDir: string; workspace: TempWorkspace }> {
  const homeDir = await tempDir('mod-home-')
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'mod-cliws-'))
  const cwd = await fs.realpath(raw)
  temps.push(cwd)
  const workspace = {
    root: cwd,
    async cleanup() {},
    async write(relPath: string, content: string) {
      const target = path.join(cwd, relPath)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, 'utf8')
      return target
    },
    async read(relPath: string) {
      return fs.readFile(path.join(cwd, relPath), 'utf8')
    },
    async exists(relPath: string) {
      try {
        await fs.access(path.join(cwd, relPath))
        return true
      } catch {
        return false
      }
    },
    abs(relPath: string) {
      return path.join(cwd, relPath)
    },
  } satisfies TempWorkspace
  return { cwd, homeDir, workspace }
}

/* ------------------------------------------------------------------ *
 * 元命令
 * ------------------------------------------------------------------ */

describe('CLI · 工作区信任命令', () => {
  it('trust --yes 保存长期信任；untrust 同时撤销工作区和 MCP Server 信任', async () => {
    const { cwd, homeDir } = await setup()
    const store = new TrustStore(homeDir)
    const fingerprint = 'a'.repeat(64)

    expect(await store.isWorkspaceTrusted(cwd)).toBe(false)
    const blocked = await run(['trust'], { cwd, homeDir })
    expect(blocked.code).toBe(EXIT_BLOCKED)
    expect(blocked.stderr).toContain('mod trust --yes')

    const trusted = await run(['trust', '--yes'], { cwd, homeDir })
    expect(trusted.code).toBe(EXIT_OK)
    expect(trusted.stdout).toContain('已信任工作区')
    expect(await store.isWorkspaceTrusted(cwd)).toBe(true)

    await store.trust(cwd, 'demo', fingerprint)
    expect(await store.isTrusted(cwd, 'demo', fingerprint)).toBe(true)

    const revoked = await run(['untrust'], { cwd, homeDir })
    expect(revoked.code).toBe(EXIT_OK)
    expect(revoked.stdout).toContain('已撤销工作区信任')
    expect(await store.isWorkspaceTrusted(cwd)).toBe(false)
    expect(await store.isTrusted(cwd, 'demo', fingerprint)).toBe(false)
  })

  it('TTY 下 trust 命令要求用户明确确认', async () => {
    const { cwd, homeDir } = await setup()
    const declined = await run(['trust'], { cwd, homeDir, isTty: true, answers: ['n'] })
    expect(declined.code).toBe(EXIT_BLOCKED)
    expect(declined.stdout).not.toContain('已信任工作区')

    const accepted = await run(['trust'], { cwd, homeDir, isTty: true, answers: ['y'] })
    expect(accepted.code).toBe(EXIT_OK)
    expect(accepted.stdout).toContain('已信任工作区')
  })
})

describe('CLI · 元命令', () => {
  it('--help 列出主选项与子命令，退出码 0', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--help'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('--print')
    expect(result.stdout).toContain('--output-format')
    expect(result.stdout).toContain('--output-style')
    expect(result.stdout).toContain('doctor')
    expect(result.stdout).toContain('config')
    // worktree 是一个真实能力，--help 里不该再写"暂未实现"
    expect(result.stdout).toContain('--worktree')
    expect(result.stdout).not.toContain('暂未实现')
  })

  it('--output-style 拒绝未知值', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--output-style', 'not-a-style', '--print', 'hello'], {
      cwd,
      homeDir,
    })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('--output-style 非法：not-a-style')
  })

  it('--output-style 接受内置风格且不区分大小写', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const result = await run(
      ['--output-style', 'Concise', '--print', 'hello', '--script', script],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
  })

  it('显式 --worktree：创建独立检出执行任务，并打印保存改动的位置', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const result = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })

    expect(result.code).toBe(EXIT_OK)
    // 提示走 stderr：stdout 必须保持机器可读
    expect(result.stderr).toContain('独立工作区')
    expect(result.stdout).not.toContain('独立工作区')

    const printed = /独立工作区：(.+)/.exec(result.stderr)?.[1]?.trim()
    expect(printed).toBeTruthy()
    const wtPath = printed as string
    temps.push(wtPath)
    await expect(fs.access(wtPath)).resolves.toBeUndefined()
    // 检出必须在主检出之外，否则隔离名存实亡
    expect(wtPath.startsWith(`${cwd}${path.sep}`)).toBe(false)
    // 结束时会告诉用户改动留在哪里
    expect(result.stderr).toContain('改动保留在')
  })

  it('--resume 回到任务原来的 worktree，而不是当前主检出', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const askScript = await writeScript(cwd, [{ type: 'ask', question: 'continue?' }])
    const first = await run(
      [
        '-p',
        'start in worktree',
        '--script',
        askScript,
        '--worktree',
        '--mode',
        'edit',
        '--permission-mode',
        'bypassPermissions',
        '--output-format',
        'json',
      ],
      { cwd, homeDir },
    )
    expect(first.code).toBe(EXIT_BLOCKED)
    const taskId = (JSON.parse(first.stdout) as { task_id?: string }).task_id
    expect(taskId).toBeTruthy()
    const wtPath = (/独立工作区：(.+)/.exec(first.stderr)?.[1] ?? '').trim()
    expect(wtPath).not.toBe('')
    temps.push(wtPath)

    const resumeScript = await writeScript(cwd, [
      {
        type: 'tool_use',
        callId: 'call_resume_write',
        toolName: 'repo.write_file',
        args: { path: path.join(wtPath, 'resume.txt'), content: 'resumed\n' },
      },
      { type: 'final', summary: 'done' },
    ])
    const second = await run(
      [
        '--resume',
        taskId as string,
        '--script',
        resumeScript,
        '--permission-mode',
        'bypassPermissions',
        '--output-format',
        'json',
      ],
      { cwd, homeDir },
    )
    expect(second.code).toBe(EXIT_OK)
    expect(second.stderr).toContain('[恢复] 使用任务原工作区')
    await expect(fs.readFile(path.join(wtPath, 'resume.txt'), 'utf8')).resolves.toBe('resumed\n')
    // 主检出不能出现同名文件：恢复如果落错工作区，这条断言会立刻失败
    await expect(fs.access(path.join(cwd, 'resume.txt'))).rejects.toThrow()
  })

  it('repo.git_commit 真正提交已暂存改动，且不会顺手把未暂存文件加进去', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    await fs.writeFile(path.join(cwd, 'staged.txt'), 'staged\n', 'utf8')
    await fs.writeFile(path.join(cwd, 'unstaged.txt'), 'unstaged\n', 'utf8')
    await promisify(execFile)('git', ['add', 'staged.txt'], {
      cwd,
      windowsHide: true,
      shell: false,
    })

    const script = await writeScript(cwd, [
      {
        type: 'tool_use',
        callId: 'call_git_commit',
        toolName: 'repo.git_commit',
        args: { path: cwd, message: 'feat: commit staged only' },
      },
      { type: 'final', summary: 'committed' },
    ])
    const result = await run(
      [
        '-p',
        'commit staged',
        '--script',
        script,
        '--mode',
        'edit',
        '--permission-mode',
        'bypassPermissions',
      ],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)

    const subject = await promisify(execFile)('git', ['log', '-1', '--pretty=%s'], {
      cwd,
      windowsHide: true,
      shell: false,
    })
    expect(subject.stdout.trim()).toBe('feat: commit staged only')
    // unstaged.txt 必须还在工作区：工具如果偷偷 git add -A，它就会进这次提交
    const status = await promisify(execFile)('git', ['status', '--porcelain'], {
      cwd,
      windowsHide: true,
      shell: false,
    })
    expect(status.stdout).toContain('?? unstaged.txt')
  })

  it('--worktree 在非 Git 目录中失败，并说明需要 Git 仓库', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const result = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })

    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('Git 仓库')
  })

  it('--version 输出 package.json 里的版本', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--version'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('未知子命令 → 非 0 退出（不能悄悄当成任务去跑）', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['definitely-not-a-command'], { cwd, homeDir })
    expect(result.code).not.toBe(EXIT_OK)
  })
})

/* ------------------------------------------------------------------ *
 * worktree 管理
 * ------------------------------------------------------------------ */

describe('CLI · worktree 管理', { timeout: 60_000 }, () => {
  it('list 能看到托管检出；clean 在干净时删除它', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const first = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })
    expect(first.code).toBe(EXIT_OK)
    const wtPath = (/独立工作区：(.+)/.exec(first.stderr)?.[1] ?? '').trim()
    expect(wtPath).not.toBe('')

    const listed = await run(['worktree', 'list', '--json'], { cwd, homeDir })
    expect(listed.code).toBe(EXIT_OK)
    const items = JSON.parse(listed.stdout) as Array<{
      path: string
      branch: string
      status: { dirty: boolean; changedFiles: number; unmergedCommits: number }
    }>
    expect(items.map((item) => item.path)).toContain(wtPath)
    expect(items[0]?.branch).toMatch(/^mod-agent\//)
    // 干净检出必须自报干净：list 的价值就是"能不能直接 clean"
    expect(items[0]?.status).toMatchObject({ dirty: false, unmergedCommits: 0 })

    const textListed = await run(['worktree', 'list'], { cwd, homeDir })
    expect(textListed.stdout).toContain('干净')

    const cleaned = await run(['worktree', 'clean'], { cwd, homeDir })
    expect(cleaned.code).toBe(EXIT_OK)
    expect(cleaned.stdout).toContain('已删除')
    await expect(fs.access(wtPath)).rejects.toThrow()
  })

  it('worktree diff 能看到该任务留下的未提交改动（--stat 只给统计）', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const first = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })
    expect(first.code).toBe(EXIT_OK)
    const wtPath = (/独立工作区：(.+)/.exec(first.stderr)?.[1] ?? '').trim()
    temps.push(wtPath)

    const listed = await run(['worktree', 'list', '--json'], { cwd, homeDir })
    const items = JSON.parse(listed.stdout) as Array<{ branch: string }>
    const taskId = (items[0]?.branch ?? '').replace(/^mod-agent\//, '')
    expect(taskId).not.toBe('')

    // agent 的改动通常不提交：diff 看的就是工作区里这一份
    await fs.writeFile(path.join(wtPath, 'README.md'), '# changed by agent\n', 'utf8')
    // 新文件是 agent 最常见产物：未跟踪也要能看到内容，而不是只给一个文件名
    await fs.writeFile(path.join(wtPath, 'new.txt'), 'brand new\n', 'utf8')
    const diff = await run(['worktree', 'diff', taskId], { cwd, homeDir })
    expect(diff.code).toBe(EXIT_OK)
    expect(diff.stdout).toContain('-# repo')
    expect(diff.stdout).toContain('+# changed by agent')
    expect(diff.stdout).toContain('+brand new')

    const stat = await run(['worktree', 'diff', taskId, '--stat'], { cwd, homeDir })
    expect(stat.code).toBe(EXIT_OK)
    expect(stat.stdout).toContain('README.md')
    expect(stat.stdout).toContain('new.txt')

    const missing = await run(['worktree', 'diff', 'no-such-task'], { cwd, homeDir })
    expect(missing.code).toBe(EXIT_ERROR)
    expect(missing.stderr).toContain('没有找到')
  })

  it('reject-hunk 需要 diff 快照 hash，且只撤销匹配的 Hunk', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const first = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })
    const wtPath = (/独立工作区：(.+)/.exec(first.stderr)?.[1] ?? '').trim()
    temps.push(wtPath)
    const listed = await run(['worktree', 'list', '--json'], { cwd, homeDir })
    const items = JSON.parse(listed.stdout) as Array<{ branch: string }>
    const taskId = (items[0]?.branch ?? '').replace(/^mod-agent\//, '')
    await fs.writeFile(path.join(wtPath, 'README.md'), '# changed by agent\n', 'utf8')

    const diff = await run(['worktree', 'diff', taskId, '--json'], { cwd, homeDir })
    const document = JSON.parse(diff.stdout) as {
      files: Array<{ path: string; hunks: Array<{ patchHash: string }> }>
    }
    const hunk = document.files.find((file) => file.path === 'README.md')?.hunks[0]
    expect(hunk?.patchHash).toMatch(/^[0-9a-f]{64}$/)

    const stale = await run(
      ['worktree', 'reject-hunk', taskId, 'README.md', '0', '--patch-hash', '0'.repeat(64)],
      { cwd, homeDir },
    )
    expect(stale.code).toBe(EXIT_ERROR)
    expect(stale.stderr).toContain('patch hash 不匹配')

    const rejected = await run(
      ['worktree', 'reject-hunk', taskId, 'README.md', '0', '--patch-hash', hunk!.patchHash],
      { cwd, homeDir },
    )
    expect(rejected.code).toBe(EXIT_OK)
    expect(rejected.stdout).toContain('已拒绝')
    await expect(
      fs
        .readFile(path.join(wtPath, 'README.md'), 'utf8')
        .then((content) => content.replace(/\r\n/gu, '\n')),
    ).resolves.toBe('# repo\n')
  })

  it('clean 默认不删有未提交改动的检出，--force 才丢工作', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const first = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })
    const wtPath = (/独立工作区：(.+)/.exec(first.stderr)?.[1] ?? '').trim()
    await fs.writeFile(path.join(wtPath, 'dirty.txt'), 'keep me\n', 'utf8')
    temps.push(wtPath)

    const refused = await run(['worktree', 'clean'], { cwd, homeDir })
    expect(refused.code).toBe(EXIT_ERROR)
    expect(refused.stderr).toContain('未提交改动')
    await expect(fs.access(wtPath)).resolves.toBeUndefined()

    const forced = await run(['worktree', 'clean', '--force'], { cwd, homeDir })
    expect(forced.code).toBe(EXIT_OK)
    await expect(fs.access(wtPath)).rejects.toThrow()
  })

  it('clean --force 遇到未合并提交：删检出、保留分支（提交不能悄悄丢）', async () => {
    const { cwd, homeDir } = await setup()
    await initGitRepo(cwd)
    const script = await writeScript(cwd, [{ type: 'final', summary: 'ok' }])
    const first = await run(['-p', 'do it', '--script', script, '--worktree'], { cwd, homeDir })
    const wtPath = (/独立工作区：(.+)/.exec(first.stderr)?.[1] ?? '').trim()
    expect(wtPath).not.toBe('')

    const listed = await run(['worktree', 'list', '--json'], { cwd, homeDir })
    const branch = (JSON.parse(listed.stdout) as Array<{ branch: string }>)[0]?.branch
    expect(branch).toMatch(/^mod-agent\//)

    // 在 worktree 里提交一次：内容已离开工作区，但仍只存在于这条分支上
    await promisify(execFile)('git', ['commit', '--allow-empty', '-m', 'wip'], {
      cwd: wtPath,
      windowsHide: true,
      shell: false,
    })

    const forced = await run(['worktree', 'clean', '--force'], { cwd, homeDir })
    expect(forced.code).toBe(EXIT_OK)
    expect(forced.stdout).toContain('保留')
    await expect(fs.access(wtPath)).rejects.toThrow()

    // 分支必须还在：删 checkout 可以，删提交不行
    const branches = await promisify(execFile)('git', ['branch', '--list', branch as string], {
      cwd,
      windowsHide: true,
      shell: false,
    })
    expect(String(branches.stdout)).toContain(branch)
  })
})

/* ------------------------------------------------------------------ *
 * doctor / config
 * ------------------------------------------------------------------ */

describe('CLI · doctor 与 config', () => {
  it('doctor：人读输出，含工作区 / 运行时 / 存储 / 沙箱 / 工具 / 策略版本', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['doctor'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('工作区')
    expect(result.stdout).toContain('运行时')
    expect(result.stdout).toContain('存储')
    expect(result.stdout).toContain('沙箱')
    expect(result.stdout).toContain('工具')
    expect(result.stdout).toContain('策略版本')
    expect(result.stdout).toContain('模型窗口')
    expect(result.stdout).toContain('计费单价')
    expect(result.stdout).toContain('模型后端')
    expect(result.stdout).toContain('模型端点')
    expect(result.stdout).toContain('未指定模型')
    expect(result.stdout).toContain('凭证')
  })

  it('缺少模型凭证：不创建任务，直接给出环境变量与自检入口', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', '解释一下架构', '--mode', 'ask'], { cwd, homeDir })

    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('未配置模型凭证')
    expect(result.stderr).toContain('ANTHROPIC_API_KEY')
    expect(result.stderr).toContain('mod doctor')
    // 预检发生在 createTask 之前：不应该出现 queued / executing 这类假状态
    expect(result.stderr).not.toContain('queued')
    expect(result.stderr).not.toContain('executing')

    const store = await SqliteStore.open(path.join(homeDir, '.mod', 'state.sqlite'))
    if (store.store) {
      expect(await store.store.listTasks()).toHaveLength(0)
      await store.store.close()
    }
  })

  it('交互式 /doctor 人读输出，任务缺凭证时停在 REPL 而不是创建失败任务', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run([], {
      cwd,
      homeDir,
      isTty: true,
      // 0 = 跳过首次配置；这个用例要验证的是“没 Key 也能继续用本地命令”
      answers: ['0', '/doctor', '解释一下架构', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('模型后端')
    expect(result.stdout).toContain('凭证 缺失')
    expect(result.stdout).toContain('ANTHROPIC_API_KEY')
    expect(result.stdout).not.toContain('"workspaceRoot"')
    expect(result.stderr).toContain('未配置模型凭证')
    expect(result.stderr).not.toContain('queued')
    expect(result.stderr).not.toContain('executing')
  })

  it('首次交互缺凭证：选择 Anthropic 后隐藏写入 Key，provider/模型进 settings，终端不回显 Key', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run([], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['1', 'sk-ant-first-run', 'claude-sonnet-4-5', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('首次运行：未检测到模型凭证')
    expect(result.stdout).toContain('已就绪')
    expect(result.stdout).not.toContain('sk-ant-first-run')
    expect(result.stderr).not.toContain('sk-ant-first-run')

    const file = path.join(homeDir, '.mod', 'credentials.json')
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as { keys?: Record<string, unknown> }
    // 凭证文件只放 Key：provider 的唯一归属是 settings.json
    expect(parsed).toEqual({ anthropic: 'sk-ant-first-run' })

    const settings = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'settings.json'), 'utf8'),
    ) as { provider?: string; model?: string }
    expect(settings.provider).toBe('anthropic')
    expect(settings.model).toBe('claude-sonnet-4-5')
  })

  it('首次交互选择稍后配置：不写文件，仍能进入 REPL', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run([], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['0', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('已跳过配置')
    await expect(fs.access(path.join(homeDir, '.mod', 'credentials.json'))).rejects.toThrow()
  })

  it('首次交互选择 OpenAI 兼容：Key 进 credentials，provider/Base URL 进 settings', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run([], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['2', 'sk-openai-first-run', 'http://localhost:11434/v1', '', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('已就绪：OpenAI 兼容')
    expect(result.stdout).not.toContain('sk-openai-first-run')

    const raw = await fs.readFile(path.join(homeDir, '.mod', 'credentials.json'), 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['openai-compat'])
    expect(parsed['openai-compat']).toBe('sk-openai-first-run')
    expect(raw).not.toContain('baseUrl')

    const settings = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'settings.json'), 'utf8'),
    ) as { provider?: string; baseUrl?: string }
    expect(settings.provider).toBe('openai-compat')
    expect(settings.baseUrl).toBe('http://localhost:11434/v1')
  })

  it('doctor --json：可被 JSON.parse，且沙箱覆盖声明是数组', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['doctor', '--json'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    const parsed: unknown = JSON.parse(result.stdout)
    const report = parsed as {
      sandbox: { coverage: string[] }
      tools: string[]
      storeKind: string
      model: { contextWindowTokens: number; windowSource: string }
    }
    expect(Array.isArray(report.sandbox.coverage)).toBe(true)
    expect(report.tools.length).toBeGreaterThan(0)
    expect(['memory', 'sqlite']).toContain(report.storeKind)
    expect(report.model.contextWindowTokens).toBeGreaterThan(0)
  })

  it('doctor 明确声明沙箱未覆盖的部分（不许把受限子进程说成完整沙箱）', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['doctor'], { cwd, homeDir })
    if (result.stdout.includes('restricted-subprocess')) {
      expect(result.stdout).toMatch(/NOT covered/i)
    }
  })

  it('doctor -C <dir> 真的诊断那个目录（不能悄悄诊断当前目录）', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['doctor', '-C', cwd, '--json'], { cwd: process.cwd(), homeDir })
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as { workspaceRoot: string }
    // realpath 后比较：大小写与分隔符在 Windows 上会漂
    expect(await fs.realpath(parsed.workspaceRoot)).toBe(await fs.realpath(cwd))
  })

  it('config show -C <dir> 同样生效', async () => {
    const { cwd, homeDir } = await setup()
    await fs.writeFile(
      path.join(cwd, 'settings.local.json'),
      JSON.stringify({ mode: 'ask' }),
      'utf8',
    )
    const result = await run(['--trust-workspace', 'config', 'show', '-C', cwd, '--json'], {
      cwd: process.cwd(),
      homeDir,
    })
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as {
      settings: { mode?: string }
      layers: Array<{ name: string }>
    }
    expect(parsed.settings.mode).toBe('ask')
    expect(parsed.layers.map((l) => l.name)).toContain('project')
  })

  it('--settings 内联 JSON 生效（CLI 层优先级高于项目层）', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(
      ['config', 'show', '--settings', JSON.stringify({ permissionMode: 'acceptEdits' }), '--json'],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as { settings: { permissionMode?: string } }
    expect(parsed.settings.permissionMode).toBe('acceptEdits')
  })

  it('config show --json 不回显配置层原文（误放进去的 Key 不能被打印）', async () => {
    const { cwd, homeDir } = await setup()
    await fs.writeFile(
      path.join(cwd, 'settings.local.json'),
      JSON.stringify({ mode: 'ask', apiKey: 'sk-ant-MUST-NOT-PRINT' }),
      'utf8',
    )
    const result = await run(['--trust-workspace', 'config', 'show', '-C', cwd, '--json'], {
      cwd: process.cwd(),
      homeDir,
    })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).not.toContain('MUST-NOT-PRINT')
    const parsed = JSON.parse(result.stdout) as { layers: Array<Record<string, unknown>> }
    expect(parsed.layers.length).toBeGreaterThan(0)
    expect(parsed.layers.every((layer) => !('values' in layer))).toBe(true)
  })

  it('config show --json：给出生效配置与分层来源', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['config', 'show', '--json'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as { settings: { mode?: string }; layers: unknown[] }
    expect(parsed.settings).toBeDefined()
    expect(Array.isArray(parsed.layers)).toBe(true)
  })

  it('config show（人读）列出分层', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['config', 'show'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('生效分层')
  })
})

/* ------------------------------------------------------------------ *
 * 自定义模型与端点
 * ------------------------------------------------------------------ */

describe('CLI · 自定义模型与端点', () => {
  it('config show 反映 --model / --provider / --base-url，并去掉端点末尾斜杠', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(
      [
        '--model',
        'deepseek-chat',
        '--provider',
        'openai',
        '--base-url',
        'https://api.deepseek.com/v1/',
        'config',
        'show',
        '--json',
      ],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as {
      settings: { model?: string; provider?: string; baseUrl?: string }
    }
    expect(parsed.settings.model).toBe('deepseek-chat')
    expect(parsed.settings.provider).toBe('openai-compat')
    expect(parsed.settings.baseUrl).toBe('https://api.deepseek.com/v1')
  })

  it('config set-key：隐藏输入写入凭证文件，终端不回显 Key', async () => {
    const { cwd, homeDir } = await setup()
    await fs.mkdir(path.join(homeDir, '.mod'), { recursive: true })
    await fs.writeFile(
      path.join(homeDir, '.mod', 'settings.json'),
      JSON.stringify({ provider: 'anthropic', model: 'claude-sonnet-4' }),
      'utf8',
    )

    const result = await run(['config', 'set-key'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['sk-ant-set-key'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('API Key 已写入')
    expect(result.stdout).not.toContain('sk-ant-set-key')
    expect(result.stderr).not.toContain('sk-ant-set-key')

    const parsed = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'credentials.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual(['anthropic'])
    expect(parsed.anthropic).toBe('sk-ant-set-key')
  })

  it('config set-key --provider：写进指定槽位，并与 settings.provider 不一致时告警', async () => {
    const { cwd, homeDir } = await setup()
    await fs.mkdir(path.join(homeDir, '.mod'), { recursive: true })
    await fs.writeFile(
      path.join(homeDir, '.mod', 'settings.json'),
      JSON.stringify({ provider: 'openai-compat', model: 'gpt-4o' }),
      'utf8',
    )

    const result = await run(['config', 'set-key', '--provider', 'anthropic'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['sk-ant-other-slot'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('后端 anthropic')
    expect(result.stderr).toContain('settings.provider 是 openai-compat')
    const parsed = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'credentials.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(parsed.anthropic).toBe('sk-ant-other-slot')
  })

  it('config set-key 非交互：拒绝写入并指向环境变量', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['config', 'set-key'], { cwd, homeDir })

    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('不支持隐藏输入')
    expect(result.stderr).toContain('ANTHROPIC_API_KEY')
    await expect(fs.access(path.join(homeDir, '.mod', 'credentials.json'))).rejects.toThrow()
  })

  it('非法 --provider → 退出码 1，且说清可选值', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', 'hi', '--provider', 'bedrock'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('--provider 非法')
    expect(result.stderr).toContain('anthropic | openai-compat')
  })

  it('非法 --base-url（非 http(s)）→ 退出码 1，不进入任务流程', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', 'hi', '--base-url', 'ftp://example.com'], {
      cwd,
      homeDir,
    })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('--base-url 必须是 http(s) 地址')
    expect(result.stderr).not.toContain('queued')
  })

  it('--base-url 内嵌用户名密码 → 拒绝，避免凭证进 shell history', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(
      ['--print', 'hi', '--base-url', 'https://test-user:test-password@llm.example/v1'],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('不要内嵌用户名/密码')
    expect(result.stderr).not.toContain('secret')
  })

  it('doctor 报告实际使用的模型端点（全局参数在诊断命令上也生效）', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(
      ['--provider', 'openai-compat', '--base-url', 'https://llm.internal.example/v1', 'doctor'],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('模型端点    https://llm.internal.example/v1')
  })

  it('交互式 /models：列出并在当前会话切换到独立凭证的跨 Provider Profile', async () => {
    const { cwd, homeDir } = await setup()
    const profile = ModelProfileSchema.parse({
      provider: 'openai-compat',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      authRequired: true,
    })
    await saveModelProfiles({ deepseek: profile }, homeDir)
    await saveProfileCredential({ profileId: 'deepseek', apiKey: 'deepseek-test-key' }, homeDir)

    const result = await run(['--model', 'claude-sonnet-4'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['0', '/models', '/models use deepseek', '/model', '/doctor', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('deepseek · openai-compat · deepseek-chat')
    expect(result.stdout).toContain('已切换模型档案 deepseek')
    expect(result.stdout).toContain('当前模型 deepseek-chat')
    expect(result.stdout).toContain('后端 openai-compat')
    expect(result.stdout).toContain('Model Profile 凭证')
    const saved = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(saved.activeProfile).toBe('deepseek')
    expect(saved).not.toHaveProperty('model')
    expect(saved).not.toHaveProperty('credentialRef')
  })

  it('交互式 /model：查看当前模型，跨后端切换被拒并给出重启命令', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--model', 'claude-sonnet-4'], {
      cwd,
      homeDir,
      isTty: true,
      // 0 = 跳过首次配置；随后是 REPL 的斜杠命令
      answers: ['0', '/model', '/model gpt-4o', '/exit'],
    })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('当前模型 claude-sonnet-4')
    expect(result.stdout).toContain('https://api.anthropic.com')
    expect(result.stderr).toContain('只能切换同一后端的模型')
    expect(result.stderr).toContain('mod --provider openai-compat --model gpt-4o')
  })

  it('交互式 /model：同一后端内切换模型成功', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--model', 'claude-sonnet-4'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['0', '/model', '/model claude-opus-4', '/exit'],
    })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('已切换：模型 claude-opus-4')
    expect(result.stdout).toContain('后端 anthropic')
  })

  it('交互式 /tasks 列出已持久化任务并校验数量范围', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [{ type: 'final', summary: 'task created' }])
    const created = await run(['--print', 'create task', '--script', script], { cwd, homeDir })
    expect(created.code).toBe(EXIT_OK)

    const result = await run(['--model', 'claude-sonnet-4'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['0', '/tasks', '/tasks 1', '/tasks 51', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('最近 1 个任务')
    expect(result.stdout).toContain('completed')
    expect(result.stdout).toContain('create task')
    expect(result.stderr).toContain('用法：/tasks [数量]')
  })

  it('交互式 /task 显示持久化任务详情但不回显原始请求', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [{ type: 'final', summary: 'task created' }])
    const created = await run(
      [
        '--print',
        'A'.repeat(120) + ' PRIVATE_REQUEST_BODY_MARKER',
        '--script',
        script,
        '--output-format',
        'json',
      ],
      { cwd, homeDir },
    )
    expect(created.code).toBe(EXIT_OK)
    const taskId = (JSON.parse(created.stdout) as { task_id: string }).task_id

    const result = await run(['--model', 'claude-sonnet-4'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['0', '/task ' + taskId, '/task missing-task', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('任务 ' + taskId)
    expect(result.stdout).toContain('状态：completed')
    expect(result.stdout).toContain('用量：')
    expect(result.stdout).toContain('预算：')
    expect(result.stdout).toContain('最近事件')
    expect(result.stdout).toContain('task.completed')
    expect(result.stdout).not.toContain('PRIVATE_REQUEST_BODY_MARKER')
    expect(result.stderr).toContain('找不到任务：missing-task')
  })

  it('交互式 /approvals 显示空队列并校验数量范围', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--model', 'claude-sonnet-4'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['0', '/approvals', '/approvals 51', '/exit'],
    })

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('(当前没有待处理审批)')
    expect(result.stderr).toContain('用法：/approvals [数量]')
  })

  it('交互式 /permissions 显示有效权限档位、规则数量与沙箱约束', async () => {
    const { cwd, homeDir } = await setup()
    const settings = {
      permissionMode: 'acceptEdits',
      permissions: {
        allow: ['repo.read_file'],
        ask: ['command.run'],
        deny: ['repo.write_file'],
      },
      sandbox: {
        enabled: false,
        requireIsolation: false,
        requireRootless: false,
        failIfUnavailable: true,
        networkMode: 'limited',
      },
    }
    const result = await run(
      ['--settings', JSON.stringify(settings), '--model', 'claude-sonnet-4'],
      {
        cwd,
        homeDir,
        isTty: true,
        answers: ['0', '/permissions', '/exit'],
      },
    )

    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('权限档位：acceptEdits')
    expect(result.stdout).toContain('allow 1 · ask 1 · deny 1')
    expect(result.stdout).toContain('沙箱：disabled · 网络 limited')
    expect(result.stdout).toContain('强制隔离：否 · rootless：否')
    expect(result.stdout).toContain('不可用时失败：是')
  })

  it('缺模型：不创建任务，说明会退化成 default 并给出三种指定方式', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', 'hi'], {
      cwd,
      homeDir,
      env: { OPENAI_API_KEY: 'sk-test' },
    })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('未指定模型')
    expect(result.stderr).toContain('--model')
    expect(result.stderr).toContain('settings.json')
    expect(result.stderr).toContain('/model')
    // 直接给出可修改的用户配置文件绝对路径与可复制的配置片段
    expect(result.stderr).toContain(path.join(homeDir, '.mod', 'settings.json'))
    expect(result.stderr).toContain('"model": "<模型 id>"')
    // 预检发生在 createTask 之前：不该留下一条 queued/executing 的假任务
    expect(result.stderr).not.toContain('queued')
    expect(result.stderr).not.toContain('executing')
  })

  it('交互式缺模型：报错后留在 REPL，用 /model 指定即可继续', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run([], {
      cwd,
      homeDir,
      isTty: true,
      env: { OPENAI_API_KEY: 'sk-test' },
      answers: ['解释一下', '/model deepseek-chat', '/exit'],
    })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stderr).toContain('未指定模型')
    expect(result.stdout).toContain('已切换：模型 deepseek-chat')
  })
})

/* ------------------------------------------------------------------ *
 * headless --print
 * ------------------------------------------------------------------ */

describe('CLI · config validate/path', () => {
  it('validate 同时校验 settings、models 和 credentials；path 不暴露 HOME', async () => {
    const { cwd, homeDir } = await setup()
    const valid = await run(['config', 'validate'], { cwd, homeDir })
    expect(valid.code).toBe(EXIT_OK)
    expect(valid.stdout).toContain('模型档案：通过')
    expect(valid.stdout).toContain('凭证文件：通过')

    const paths = await run(['config', 'path'], { cwd, homeDir })
    expect(paths.code).toBe(EXIT_OK)
    expect(paths.stdout).toContain('~/.mod/settings.json')
    expect(paths.stdout).toContain('~/.mod/credentials.json')
    expect(paths.stdout).not.toContain('models.json')
    expect(paths.stdout).not.toContain('trust-store.json')
    expect(paths.stdout).not.toContain(homeDir)
  })

  it('validate 对 settings 顶层拼写错误返回失败退出码', async () => {
    const { cwd, homeDir } = await setup()
    await fs.mkdir(path.join(homeDir, '.mod'), { recursive: true })
    await fs.writeFile(
      path.join(homeDir, '.mod', 'settings.json'),
      JSON.stringify({ model: 'gpt-4o-mini', baseURL: 'https://api.example.com/v1' }),
      'utf8',
    )
    const result = await run(['config', 'validate'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('配置校验未通过')
    expect(result.stderr).toContain('baseURL')
  })

  it('provider 拼写错误：提示来源文件与合法取值，config validate 返回失败', async () => {
    const { cwd, homeDir } = await setup()
    const settingsFile = path.join(homeDir, '.mod', 'settings.json')
    await fs.mkdir(path.dirname(settingsFile), { recursive: true })
    await fs.writeFile(
      settingsFile,
      JSON.stringify({ provider: 'authropic', model: 'claude-sonnet-4' }),
      'utf8',
    )
    const result = await run(['config', 'validate'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain(settingsFile)
    expect(result.stderr).toContain('authropic')
    expect(result.stderr).toContain('anthropic | openai-compat')
  })
  it('validate 检测损坏的模型档案并返回失败退出码', async () => {
    const { cwd, homeDir } = await setup()
    await fs.mkdir(path.join(homeDir, '.mod'), { recursive: true })
    await fs.writeFile(path.join(homeDir, '.mod', 'settings.json'), '{broken', 'utf8')
    const result = await run(['config', 'validate'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('不是合法 JSON')
  })
})

describe('CLI · 未知模型画像诊断', () => {
  it('未知模型显式标注上下文窗口和价格均为默认回退估算', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--model', 'my-local-qwen', 'doctor'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('未知模型，按默认值')
    // 画像里没有核实过的价格时，doctor 必须说"未核实"，而不是给出一个像报价的数字
    expect(result.stdout).toContain('未核实：默认估算，不代表真实价格')
  })

  it('查到画像但没有价格的模型（如 qwen3-coder）同样标注未核实', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--model', 'qwen3-coder-plus', 'doctor'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('256000 tokens')
    expect(result.stdout).toContain('未核实：默认估算，不代表真实价格')
  })
})

describe('CLI · 启动诊断', () => {
  it('--verbose 输出启动阶段耗时，普通模式不输出', async () => {
    const { cwd, homeDir } = await setup()
    const verbose = await run(['--print', 'hello', '--verbose'], { cwd, homeDir })
    expect(verbose.stderr).toContain('[启动]')
    expect(verbose.stderr).toContain('Provider 与凭证解析')
    const normal = await run(['--print', 'hello'], { cwd, homeDir })
    expect(normal.stderr).not.toContain('[启动]')
  })
})

describe('CLI · models Profile 管理', () => {
  it('models add/list/use/remove 完整管理用户级模型档案', async () => {
    const { cwd, homeDir } = await setup()
    const add = await run(
      [
        'models',
        'add',
        '--id',
        'deepseek',
        '--provider',
        'openai-compat',
        '--model',
        'deepseek-chat',
        '--base-url',
        'https://api.deepseek.com/v1',
        '--context-window',
        '64000',
      ],
      { cwd, homeDir },
    )
    expect(add.code, add.stderr).toBe(EXIT_OK)
    expect(add.stdout).toContain('已保存模型档案 deepseek')

    const list = await run(['models', 'list'], { cwd, homeDir })
    expect(list.code).toBe(EXIT_OK)
    expect(list.stdout).toContain('deepseek-chat')

    const use = await run(['models', 'use', 'deepseek'], { cwd, homeDir })
    expect(use.code).toBe(EXIT_OK)
    const settings = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(settings.activeProfile).toBe('deepseek')
    expect(settings).not.toHaveProperty('model')
    expect(settings).not.toHaveProperty('provider')

    const remove = await run(['models', 'remove', 'deepseek'], { cwd, homeDir })
    expect(remove.code).toBe(EXIT_OK)
    const after = await run(['models', 'list'], { cwd, homeDir })
    expect(after.stdout).toContain('尚无模型档案')
  })

  it('models set-key 隐藏写入 Profile 独立凭证，槽位即档案 ID', async () => {
    const { cwd, homeDir } = await setup()
    const add = await run(
      [
        'models',
        'add',
        '--id',
        'deepseek',
        '--provider',
        'openai-compat',
        '--model',
        'deepseek-chat',
        '--base-url',
        'https://api.deepseek.com/v1',
      ],
      { cwd, homeDir },
    )
    expect(add.code, add.stderr).toBe(EXIT_OK)

    const setKey = await run(['models', 'set-key', 'deepseek'], {
      cwd,
      homeDir,
      isTty: true,
      answers: ['sk-profile-secret'],
    })
    expect(setKey.code, setKey.stderr).toBe(EXIT_OK)
    expect(setKey.stdout).toContain('的独立凭证')
    expect(setKey.stdout).not.toContain('sk-profile-secret')
    expect(setKey.stderr).not.toContain('sk-profile-secret')

    const credentials = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'credentials.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(credentials.deepseek).toBe('sk-profile-secret')

    const use = await run(['models', 'use', 'deepseek'], { cwd, homeDir })
    expect(use.code).toBe(EXIT_OK)
    const settings = JSON.parse(
      await fs.readFile(path.join(homeDir, '.mod', 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(settings.activeProfile).toBe('deepseek')
  })

  it('models edit 更新已有档案且保留未指定字段', async () => {
    const { cwd, homeDir } = await setup()
    const add = await run(
      [
        'models',
        'add',
        '--id',
        'local',
        '--provider',
        'openai-compat',
        '--model',
        'qwen2.5-coder',
        '--base-url',
        'http://127.0.0.1:11434/v1',
        '--name',
        'Local Qwen',
      ],
      { cwd, homeDir },
    )
    expect(add.code, add.stderr).toBe(EXIT_OK)
    const edit = await run(
      ['models', 'edit', 'local', '--model', 'qwen3-coder', '--auth', 'required'],
      { cwd, homeDir },
    )
    expect(edit.code).toBe(EXIT_OK)
    const list = await run(['models', 'list'], { cwd, homeDir })
    expect(list.stdout).toContain('qwen3-coder')
    expect(list.stdout).toContain('http://127.0.0.1:11434/v1')
  })

  it('models test 对 required 的 OpenAI-compatible Profile 在联网前检查凭证', async () => {
    const { cwd, homeDir } = await setup()
    const add = await run(
      [
        'models',
        'add',
        '--id',
        'hosted-test',
        '--provider',
        'openai-compat',
        '--model',
        'deepseek-chat',
        '--base-url',
        'https://127.0.0.1:1/v1',
        '--auth',
        'required',
      ],
      { cwd, homeDir },
    )
    expect(add.code, add.stderr).toBe(EXIT_OK)

    const result = await run(['models', 'test', 'hosted-test'], { cwd, homeDir, env: {} })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stdout).toContain('该 Profile 要求认证')
    expect(result.stdout).toContain('OPENAI_API_KEY')
    expect(result.stdout).not.toContain('连接失败')
  })

  it('Anthropic Profile 始终要求认证，即使用户传入 --auth optional', async () => {
    const { cwd, homeDir } = await setup()
    const add = await run(
      [
        'models',
        'add',
        '--id',
        'anthropic-test',
        '--provider',
        'anthropic',
        '--model',
        'claude-sonnet',
        '--base-url',
        'https://127.0.0.1:1',
        '--auth',
        'optional',
      ],
      { cwd, homeDir },
    )
    expect(add.code, add.stderr).toBe(EXIT_OK)

    const result = await run(['models', 'test', 'anthropic-test'], { cwd, homeDir, env: {} })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stdout).toContain('ANTHROPIC_API_KEY')
    expect(result.stdout).not.toContain('连接失败')
  })

  it('托管兼容端点可声明必须认证，缺 Key 时在创建任务前失败', async () => {
    const { cwd, homeDir } = await setup()
    const add = await run(
      [
        'models',
        'add',
        '--id',
        'hosted',
        '--provider',
        'openai-compat',
        '--model',
        'deepseek-chat',
        '--base-url',
        'https://api.deepseek.com/v1',
        '--auth',
        'required',
      ],
      { cwd, homeDir },
    )
    expect(add.code, add.stderr).toBe(EXIT_OK)
    expect((await run(['models', 'use', 'hosted'], { cwd, homeDir })).code).toBe(EXIT_OK)
    const request = await run(['--print', 'hello'], { cwd, homeDir })
    expect(request.code).toBe(EXIT_ERROR)
    expect(request.stderr).toContain('未配置模型凭证')
    expect(request.stderr).toContain('OPENAI_API_KEY')
  })

  it('models add 重复 ID 需要 --force，非法端点拒绝保存', async () => {
    const { cwd, homeDir } = await setup()
    const args = [
      'models',
      'add',
      '--id',
      'local',
      '--provider',
      'openai-compat',
      '--model',
      'qwen',
      '--base-url',
      'http://127.0.0.1:11434/v1',
    ]
    expect((await run(args, { cwd, homeDir })).code).toBe(EXIT_OK)
    const duplicate = await run(args, { cwd, homeDir })
    expect(duplicate.code).toBe(EXIT_ERROR)
    expect(duplicate.stderr).toContain('--force')
    const invalid = await run([...args.slice(0, -1), 'ftp://example.com'], { cwd, homeDir })
    expect(invalid.code).toBe(EXIT_ERROR)
  })
})

describe('CLI · headless --print', () => {
  it('text 格式：结果进 stdout，事件与提示进 stderr', async () => {
    const { cwd, homeDir, workspace } = await setup()
    await workspace.write('src/a.ts', 'export const a = 1\n')
    const script = await writeScript(homeDir, [
      {
        type: 'tool_use',
        callId: 'c1',
        toolName: 'repo.read_file',
        args: { path: workspace.abs('src/a.ts') },
      },
      { type: 'final', summary: '读完了' },
    ])

    const result = await run(
      ['--print', '读一下 src/a.ts', '--script', script, '--permission-mode', 'acceptEdits'],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('读完了')
    // 事件行不能污染 stdout
    expect(result.stdout).not.toContain('[工具]')
    expect(result.stderr).toContain('[工具]')
  })

  it('json 格式：stdout 是**一个** JSON 对象，带 usage 与 total_cost_usd', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [{ type: 'final', summary: 'done' }])
    const result = await run(['--print', 'hi', '--script', script, '--output-format', 'json'], {
      cwd,
      homeDir,
    })
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as {
      type: string
      subtype: string
      is_error: boolean
      result: string
      total_cost_usd: number
      usage: { rounds: number }
    }
    expect(parsed.type).toBe('result')
    expect(parsed.subtype).toBe('success')
    expect(parsed.is_error).toBe(false)
    expect(parsed.result).toBe('done')
    expect(typeof parsed.total_cost_usd).toBe('number')
    expect(parsed.usage.rounds).toBe(1)
  })

  it('stream-json 格式：每行一个事件，最后一行是 result', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [{ type: 'final', summary: 'streamed' }])
    const result = await run(
      ['--print', 'hi', '--script', script, '--output-format', 'stream-json'],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
    const lines = result.stdout
      .trim()
      .split('\n')
      .filter((l) => l.length > 0)
    expect(lines.length).toBeGreaterThan(1)
    const parsed = lines.map((l) => JSON.parse(l) as { type?: string })
    expect(parsed[parsed.length - 1]?.type).toBe('result')
    // 中间必须能看到真实事件
    expect(parsed.some((p) => p.type === 'task.status_changed')).toBe(true)
  })

  it('--no-stream 关掉流式：事件流里没有增量行，结果照样完整', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [{ type: 'final', summary: 'streamed' }])

    // 默认（--script 回放也走流式）：应该能看到 agent.message_delta
    const on = await run(['--print', 'hi', '--script', script, '--output-format', 'stream-json'], {
      cwd,
      homeDir,
    })
    expect(on.stdout).toContain('agent.message_delta')

    const off = await run(
      ['--print', 'hi', '--script', script, '--output-format', 'stream-json', '--no-stream'],
      { cwd, homeDir },
    )
    expect(off.code).toBe(EXIT_OK)
    expect(off.stdout).not.toContain('agent.message_delta')
    const last = off.stdout.trim().split('\n').pop()
    expect((JSON.parse(last ?? '{}') as { result?: string }).result).toBe('streamed')
  })

  it('缺需求 → 退出码 1，且把原因写到 stderr', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', ''], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('缺少需求')
  })

  it('非法 --mode → 退出码 1，不落到默认分支去跑任务', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', 'hi', '--mode', 'chaos'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('--mode 非法')
  })

  it('非法 --permission-mode → 退出码 1', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', 'hi', '--permission-mode', 'yolo'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('--permission-mode 非法')
  })

  it('非法 --output-format → 退出码 1', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--print', 'hi', '--output-format', 'yaml'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
  })

  it('任务失败 → 退出码 1（脚本耗尽时循环没在该停的地方停下）', async () => {
    const { cwd, homeDir, workspace } = await setup()
    await workspace.write('src/a.ts', 'x\n')
    // 只给一条会失败的工具调用，后面没有 final：脚本必然耗尽
    const script = await writeScript(homeDir, [
      {
        type: 'tool_use',
        callId: 'c1',
        toolName: 'repo.read_file',
        args: { path: workspace.abs('nope.ts') },
      },
    ])
    const result = await run(['--print', '读一个不存在的文件', '--script', script], {
      cwd,
      homeDir,
    })
    expect(result.code).toBe(EXIT_ERROR)
  })

  it('--bare：不加载仓库规则，也不自动跑验证', async () => {
    const { cwd, homeDir, workspace } = await setup()
    await workspace.write('AGENTS.md', '# 规则：绝不能提到 CANARY\n')
    const script = await writeScript(homeDir, [{ type: 'final', summary: 'ok' }])
    const result = await run(['--print', 'hi', '--script', script, '--bare'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_OK)
    expect(result.stderr).not.toContain('CANARY')
  })

  it('--resume 未知任务 → 退出码 1 且给出可操作的提示', async () => {
    const { cwd, homeDir } = await setup()
    const result = await run(['--resume', 'task_does_not_exist'], { cwd, homeDir })
    expect(result.code).toBe(EXIT_ERROR)
    expect(result.stderr).toContain('找不到任务')
  })
})

/* ------------------------------------------------------------------ *
 * 审批：非交互一律拒绝
 * ------------------------------------------------------------------ */

describe('CLI · 审批', () => {
  it('headless（无 TTY）：需要审批的动作直接被拒，而不是静默放行', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [
      {
        type: 'tool_use',
        callId: 'c1',
        toolName: 'command.run',
        args: {
          executable: process.execPath,
          args: ['--version'],
          cwd,
          reason: 'smoke',
          timeoutMs: 120_000,
          networkProfile: 'none',
          onTimeout: 'kill',
        },
      },
      { type: 'final', summary: '被挡住了，但任务收尾' },
    ])
    const result = await run(
      [
        '--print',
        '跑一条命令',
        '--script',
        script,
        '--mode',
        'edit',
        '--permission-mode',
        'default',
        '--output-format',
        'json',
      ],
      { cwd, homeDir },
    )
    expect(result.code).toBe(EXIT_OK)
    const parsed = JSON.parse(result.stdout) as {
      permission_denials: Array<{ toolName: string; reason: string }>
    }
    expect(parsed.permission_denials.map((d) => d.toolName)).toContain('command.run')
    // 拒绝必须带理由，否则模型只能瞎猜为什么被拒
    expect(parsed.permission_denials[0]?.reason.length ?? 0).toBeGreaterThan(0)
  })

  it('有 TTY 时真的会问人：回答 1 就放行并继续执行', async () => {
    const { cwd, homeDir } = await setup()
    const args = {
      executable: process.execPath,
      args: ['--version'],
      cwd,
      reason: 'smoke',
      timeoutMs: 120_000,
      networkProfile: 'none',
      onTimeout: 'kill',
    }
    const script = await writeScript(homeDir, [
      { type: 'tool_use', callId: 'c1', toolName: 'command.run', args },
      // 批准后恢复，模型重放同一条命令（这次已获会话放行）
      { type: 'tool_use', callId: 'c2', toolName: 'command.run', args },
      { type: 'final', summary: '批准后跑完了' },
    ])
    const result = await run(
      [
        '--print',
        '跑一条命令',
        '--script',
        script,
        '--mode',
        'edit',
        '--permission-mode',
        'default',
      ],
      { cwd, homeDir, isTty: true, answers: ['1'] },
    )
    expect(result.code).toBe(EXIT_OK)
    expect(result.stderr).toContain('需要批准')
    expect(result.stderr).toContain('允许一次')
  })

  it('有 TTY 但人选择拒绝：停在审批点，退出码 2', async () => {
    const { cwd, homeDir } = await setup()
    const script = await writeScript(homeDir, [
      {
        type: 'tool_use',
        callId: 'c1',
        toolName: 'command.run',
        args: {
          executable: process.execPath,
          args: ['--version'],
          cwd,
          reason: 'smoke',
          timeoutMs: 120_000,
          networkProfile: 'none',
          onTimeout: 'kill',
        },
      },
    ])
    const result = await run(
      [
        '--print',
        '跑一条命令',
        '--script',
        script,
        '--mode',
        'edit',
        '--permission-mode',
        'default',
      ],
      { cwd, homeDir, isTty: true, answers: ['3'] },
    )
    expect(result.code).toBe(EXIT_BLOCKED)
    expect(result.stdout).toContain('停在审批')
  })
})

/* ------------------------------------------------------------------ *
 * 渲染与审批求解（纯函数部分）
 * ------------------------------------------------------------------ */

describe('CLI · 渲染与审批求解', () => {
  it('parseOutputFormat：只认三种，其余抛错', () => {
    expect(parseOutputFormat('json')).toBe('json')
    expect(parseOutputFormat('stream-json')).toBe('stream-json')
    expect(parseOutputFormat('text')).toBe('text')
    expect(parseOutputFormat(undefined)).toBe('text')
    expect(() => parseOutputFormat('yaml')).toThrow(/Unsupported/)
  })

  it('renderEventText：task.completed 不占一行（结果由收尾摘要统一输出）', () => {
    expect(
      renderEventText({
        eventId: 'e1',
        taskId: 't1',
        seq: 1,
        type: 'task.completed',
        timestamp: '',
        payload: {},
        parentCallId: null,
      }),
    ).toBeUndefined()
  })

  it('renderEventText：常见事件都有人读文案', () => {
    const render = (type: string, payload: Record<string, unknown>): string | undefined =>
      renderEventText({
        eventId: 'e1',
        taskId: 't1',
        seq: 1,
        type: type,
        timestamp: '',
        payload,
        parentCallId: null,
      })
    expect(render('tool.started', { tool: 'repo.read_file' })).toContain('repo.read_file')
    expect(render('approval.required', { tool: 'command.run', reason: 'r' })).toContain('需要批准')
    expect(render('validation.completed', { status: 'passed' })).toContain('passed')
    expect(render('task.failed', { code: 'TEST_FAILED', message: 'm' })).toContain('TEST_FAILED')
  })

  it('buildJsonResult：没有 outcome 时不撒谎（is_error=true，subtype 明确）', () => {
    const payload = buildJsonResult({
      taskId: 't1',
      durationMs: 5,
      metrics: { counters: {}, timings: {} },
    })
    expect(payload.is_error).toBe(true)
    expect(payload.subtype).toBe('error_during_execution')
    expect(payload.result).toBe('')
  })

  it('非交互 prompter 一律拒绝', async () => {
    const io = createMemoryIo({ isTty: false })
    const resolver = createInteractivePrompter(io)
    const resolution = await resolver({
      approvalId: 'apr_1',
      tool: 'command.run',
      parameterHash: 'h',
      reason: 'r',
    })
    expect(resolution.decision).toBe('denied')
    expect(io.stderrText()).toContain('非交互环境')
  })

  it('交互 prompter：1 允许一次，2 本会话放行，回车/乱码按拒绝', async () => {
    const one = createInteractivePrompter(createMemoryIo({ isTty: true, answers: ['1'] }))
    expect(
      (await one({ approvalId: 'a', tool: 't', parameterHash: 'h', reason: 'r' })).decision,
    ).toBe('allowed')

    const two = createInteractivePrompter(createMemoryIo({ isTty: true, answers: ['2'] }))
    const twoResolution = await two({ approvalId: 'a', tool: 't', parameterHash: 'h', reason: 'r' })
    expect(twoResolution.decision).toBe('allowed')
    expect(twoResolution.sessionScope).toBe(true)

    const enter = createInteractivePrompter(createMemoryIo({ isTty: true, answers: [''] }))
    expect(
      (await enter({ approvalId: 'a', tool: 't', parameterHash: 'h', reason: 'r' })).decision,
    ).toBe('denied')

    const junk = createInteractivePrompter(createMemoryIo({ isTty: true, answers: ['maybe'] }))
    expect(
      (await junk({ approvalId: 'a', tool: 't', parameterHash: 'h', reason: 'r' })).decision,
    ).toBe('denied')
  })

  it('deny resolver 给出「改用配置放行」的可操作提示', async () => {
    const io = createMemoryIo({ isTty: false })
    const resolution = await createDenyResolver(io)({
      approvalId: 'apr_1',
      tool: 'command.run',
      parameterHash: 'h',
      reason: 'r',
    })
    expect(resolution.decision).toBe('denied')
    expect(io.stderrText()).toContain('permissions.allow')
  })
})
