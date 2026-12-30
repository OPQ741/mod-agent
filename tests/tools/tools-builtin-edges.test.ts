/**
 * 内置仓库 / 命令工具的边界分支。
 *
 * `tools.test.ts` 已经守住了主路径（ACI 纪律、绝对路径、空输出文案），
 * 这里只补三类"出错时才知道没写"的分支：
 * 1. 文件系统异常：目录当文件读、文件不存在、符号链接、二进制、超大文件；
 * 2. 预算与截断：limit 截断提示、token 二次裁剪、搜索 50 文件上限与总字节预算；
 * 3. 命令通道：git 非零退出、暂存区为空、commit 失败、filter 拼进真实 argv。
 *
 * 全部离线：真实临时目录 + 假命令运行器，不依赖网络与 rg 是否安装。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, beforeEach, afterEach } from 'vitest'

import { EMPTY_OUTPUT_NOTICE } from '../../src/tools/executor'
import {
  createGitCommitTool,
  createGitStageTool,
  createGitStatusTool,
  createListFilesTool,
  createReadDiffTool,
  createReadFileTool,
  createSearchTextTool,
} from '../../src/tools/builtin/repo'
import {
  createCommandRunTool,
  createTestRunTool,
  discoverChecks,
  extractFailureSummary,
  resolvedCommandTimeout,
} from '../../src/tools/builtin/command'
import {
  createTempWorkspace,
  fakeCommandRunner,
  makePathGuard,
  makeToolContext,
  type TempWorkspace,
} from '../helpers'

let ws: TempWorkspace

beforeEach(async () => {
  ws = await createTempWorkspace('mod-tools-edges-')
})

afterEach(async () => {
  await ws.cleanup()
  delete process.env['MOD_AGENT_DISABLE_RIPGREP']
})

const repoDeps = () => ({ pathGuard: makePathGuard(ws), excludeDirs: [] })

async function call<I>(
  tool: {
    inputSchema: { parse(input: unknown): I }
    execute(input: I, ctx: never): Promise<unknown>
  },
  input: unknown,
  ctx?: ReturnType<typeof makeToolContext>,
) {
  const parsed = tool.inputSchema.parse(input)
  return tool.execute(parsed, (ctx ?? makeToolContext({ workspace: ws })) as never)
}

/** 断言失败形态：同时看 code 与给用户的那句话，避免只测了一半。 */
async function expectFailure(
  promise: Promise<unknown>,
  code: string,
  message: RegExp,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err as Error & { code?: string },
  )
  expect(error).toBeDefined()
  expect(error?.code).toBe(code)
  expect(error?.message).toMatch(message)
}

describe('repo.list_files · 扫描边界', () => {
  it('extension 过滤不区分大小写，也不做子串匹配', async () => {
    await ws.write('a.TS', 'x')
    await ws.write('b.tsx', 'x')
    await ws.write('c.md', 'x')
    const result = (await call(createListFilesTool(repoDeps()), {
      path: ws.root,
      extension: '.ts',
      maxDepth: 1,
    })) as { files: { path: string }[] }
    // `.tsx` 的结尾不是 `.ts`，不能被当成命中
    expect(result.files.map((file) => file.path)).toEqual(['a.TS'])
  })

  it('excludeDirs 按目录名整段排除（node_modules 不进列表）', async () => {
    await ws.write('node_modules/pkg/index.js', 'x')
    await ws.write('src/index.ts', 'x')
    const result = (await call(
      createListFilesTool({ ...repoDeps(), excludeDirs: ['node_modules'] }),
      {
        path: ws.root,
        maxDepth: 3,
      },
    )) as { files: { path: string }[] }
    expect(result.files.map((file) => file.path)).toEqual(['src/index.ts'])
  })

  it('空目录给固定文案，而不是空数组了事', async () => {
    const result = (await call(createListFilesTool(repoDeps()), {
      path: ws.root,
      maxDepth: 2,
    })) as { files: unknown[]; note: string }
    expect(result.files).toEqual([])
    expect(result.note).toBe(EMPTY_OUTPUT_NOTICE)
  })

  it('maxDepth 只按目录深度算，不按文件路径长度', async () => {
    await ws.write('a/b/c/d.txt', 'x')
    const result = (await call(createListFilesTool(repoDeps()), {
      path: ws.root,
      maxDepth: 2,
    })) as { files: { path: string }[] }
    expect(result.files).toEqual([])
  })

  it('limit 截断时同时给 returned / totalFound / hint', async () => {
    await ws.write('a.ts', 'x')
    await ws.write('b.ts', 'x')
    await ws.write('c.ts', 'x')
    const result = (await call(createListFilesTool(repoDeps()), {
      path: ws.root,
      maxDepth: 1,
      limit: 2,
    })) as { returned: number; totalFound: number; truncated: boolean; hint?: string }
    expect(result.returned).toBe(2)
    expect(result.totalFound).toBe(3)
    expect(result.truncated).toBe(true)
    expect(result.hint).toContain('Showing 2 of 3')
  })

  it.skipIf(process.platform === 'win32')('符号链接既不算文件也不算目录，直接跳过', async () => {
    await ws.write('real.txt', 'x')
    await fs.symlink(ws.abs('real.txt'), ws.abs('link.txt'))
    const result = (await call(createListFilesTool(repoDeps()), {
      path: ws.root,
      maxDepth: 2,
    })) as { files: { path: string }[] }
    expect(result.files.map((file) => file.path)).toEqual(['real.txt'])
  })
})

describe('repo.read_file · 失败与二次裁剪', () => {
  const readTool = () => createReadFileTool(repoDeps(), { maxBytes: 1024, maxOutputTokens: 1_000 })

  it('文件不存在：TOOL_FAILED 且明确说读不到', async () => {
    await expectFailure(
      call(readTool(), { path: ws.abs('missing.ts') }),
      'TOOL_FAILED',
      /not found or not readable/u,
    )
  })

  it('目录当文件读：提示改用 list_files，而不是抛出 EISDIR', async () => {
    await fs.mkdir(ws.abs('folder'))
    await expectFailure(
      call(readTool(), { path: ws.abs('folder') }),
      'TOOL_FAILED',
      /Use repo.list_files instead/u,
    )
  })

  it('超过 maxBytes 且没给 allowLarge 时拒绝；给了就允许读到', async () => {
    await ws.write('big.txt', 'a'.repeat(2_000))
    await expect(call(readTool(), { path: ws.abs('big.txt') })).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
    })
    const result = (await call(readTool(), { path: ws.abs('big.txt'), allowLarge: true })) as {
      bytes: number
      content: string
    }
    expect(result.bytes).toBe(2_000)
    expect(result.content).toContain('a'.repeat(50))
  })

  it('二进制（含 NUL 字节）永不进模型上下文', async () => {
    await fs.writeFile(ws.abs('blob.bin'), Buffer.from([0x41, 0x00, 0x42]))
    await expectFailure(
      call(readTool(), { path: ws.abs('blob.bin') }),
      'TOOL_FAILED',
      /binary file/u,
    )
  })

  it('窗口本身超 token 预算时按 token 再裁一次，并标记 truncated', async () => {
    const lines = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`).join('\n')
    await ws.write('long.txt', lines)
    const result = (await call(
      createReadFileTool(repoDeps(), { maxBytes: 10_000, maxOutputTokens: 1 }),
      {
        path: ws.abs('long.txt'),
        limit: 200,
      },
    )) as { truncated: boolean; content: string }
    expect(result.truncated).toBe(true)
    expect(result.content).toMatch(/^ {5}1 \| line 1/u)
  })

  it('下方还有内容时给 offset 续读提示；读完则不给', async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `row ${index + 1}`).join('\n')
    await ws.write('page.txt', lines)

    const partial = (await call(readTool(), { path: ws.abs('page.txt'), limit: 50 })) as {
      hint?: string
    }
    expect(partial.hint).toContain('offset=50')

    const whole = (await call(readTool(), { path: ws.abs('page.txt'), limit: 200 })) as {
      hint?: string
    }
    expect(whole.hint).toBeUndefined()
  })
})

describe('repo.search_text · 预算与过滤', () => {
  const searchTool = () => createSearchTextTool(repoDeps())

  async function search(input: Record<string, unknown>, ctx = makeToolContext({ workspace: ws })) {
    return (await call(searchTool(), { path: ws.root, ...input }, ctx)) as Record<string, unknown>
  }

  beforeEach(() => {
    // 固定走内置扫描，避免用例结果取决于机器上有没有 rg
    process.env['MOD_AGENT_DISABLE_RIPGREP'] = '1'
  })

  it('非法正则直接 INVALID_INPUT，而不是让 Worker 里炸', async () => {
    await expectFailure(search({ pattern: '(' }), 'INVALID_INPUT', /Invalid search pattern/u)
  })

  it('绕过 schema 直接传超长 pattern 也会被工具二次拦住', async () => {
    const tool = searchTool()
    await expectFailure(
      tool.execute(
        {
          pattern: 'a'.repeat(300),
          path: ws.root,
          withLines: false,
          maxResults: 50,
          caseSensitive: true,
        },
        makeToolContext({ workspace: ws }),
      ),
      'INVALID_INPUT',
      /256/u,
    )
  })

  it('内置扫描也按命中数降序返回，与 rg 路径形状一致', async () => {
    await ws.write('a.ts', 'needle\n')
    await ws.write('z.ts', 'needle one\nneedle two\nneedle three\n')
    const result = await search({ pattern: 'needle' })
    expect((result['hits'] as { file: string }[]).map((hit) => hit.file)).toEqual(['z.ts', 'a.ts'])
  })

  it('extension 过滤在扫描阶段生效：只读 .ts，不读 .md', async () => {
    await ws.write('a.ts', 'needle here')
    await ws.write('b.md', 'needle here')
    const result = await search({ pattern: 'needle', extension: '.ts' })
    expect(result['matchedFiles']).toBe(1)
    expect((result['hits'] as { file: string }[])[0]?.file).toBe('a.ts')
  })

  it('没有命中时给 "No matches found."；预算耗尽时换一条更具体的文案', async () => {
    await ws.write('a.ts', 'nothing')
    const clean = await search({ pattern: 'needle' })
    expect(clean['note']).toBe('No matches found.')

    // 构造一个超过 2MB 的文件：它被跳过，scan.truncated 为 true
    await fs.writeFile(ws.abs('huge.txt'), 'x'.repeat(2 * 1024 * 1024 + 1))
    const truncated = await search({ pattern: 'needle' })
    expect(truncated['note']).toContain('within the search budget')
  })

  it('命中文件数达到 maxResults 时整体扣留结果，只要求收窄', async () => {
    for (let index = 0; index < 55; index += 1) {
      await ws.write(`f${index}.txt`, 'needle\n')
    }
    const result = await search({ pattern: 'needle', maxResults: 50 })
    expect(result['capped']).toBe(true)
    expect(result['hits']).toEqual([])
    expect(result['note']).toContain('Found at least 50 matching files')
  })

  it('withLines 返回命中行（含行号），并截断单行长度', async () => {
    await ws.write('a.ts', `first\nneedle ${'x'.repeat(300)}`)
    const result = await search({ pattern: 'needle', withLines: true })
    const hit = (result['hits'] as { lines: string[] }[])[0]
    expect(hit?.lines[0]).toMatch(/^2: needle/u)
    expect(hit?.lines[0]?.length).toBeLessThan(230)
  })

  it('上下文预算紧张时只给计数，并明确说明', async () => {
    await ws.write('a.ts', 'needle here')
    const result = await search(
      { pattern: 'needle' },
      { ...makeToolContext({ workspace: ws }), budgetTokens: 500 },
    )
    expect(result['note']).toBe('Context budget is tight; only counts returned.')
  })

  it('路径必须是绝对路径，工作区外一律拒绝', async () => {
    await expect(search({ pattern: 'needle', path: 'relative' })).rejects.toThrow()
    await expect(
      search({ pattern: 'needle', path: path.resolve(ws.root, '..') }),
    ).rejects.toMatchObject({
      code: 'PATH_POLICY_VIOLATION',
    })
  })
})

describe('repo.git_status / read_diff', () => {
  it('git status 非零退出转成 COMMAND_EXIT_NONZERO，并带上 stderr', async () => {
    const ctx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner({ exitCode: 128, stderr: 'fatal: not a git repository' }),
    })
    await expectFailure(
      call(createGitStatusTool(repoDeps()), { path: ws.root }, ctx),
      'COMMAND_EXIT_NONZERO',
      /fatal: not a git repository/u,
    )
  })

  it('干净工作区：dirty=false 且 note 说明；无 ## 行时 branch 为 unknown', async () => {
    const cleanCtx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner({ stdout: '## main...origin/main\n' }),
    })
    const clean = (await call(createGitStatusTool(repoDeps()), { path: ws.root }, cleanCtx)) as {
      branch: string
      dirty: boolean
      note?: string
    }
    expect(clean).toMatchObject({ branch: 'main...origin/main', dirty: false })
    expect(clean.note).toBe('Working tree clean.')

    const noBranchCtx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner({ stdout: ' M a.ts\n?? b.ts\n' }),
    })
    const dirty = (await call(createGitStatusTool(repoDeps()), { path: ws.root }, noBranchCtx)) as {
      branch: string
      dirty: boolean
      changeCount: number
    }
    expect(dirty.branch).toBe('unknown')
    expect(dirty.dirty).toBe(true)
    expect(dirty.changeCount).toBe(2)
  })

  it('改动超过 100 条时只给前 100 条，但 changeCount 保留真实总数', async () => {
    const stdout = `## main\n${Array.from({ length: 150 }, (_, i) => ` M f${i}.ts`).join('\n')}`
    const ctx = makeToolContext({ workspace: ws, runCommand: fakeCommandRunner({ stdout }) })
    const result = (await call(createGitStatusTool(repoDeps()), { path: ws.root }, ctx)) as {
      changeCount: number
      changes: string[]
    }
    expect(result.changeCount).toBe(150)
    expect(result.changes).toHaveLength(100)
  })

  it('git diff 失败时把 stderr 一起报出来（否则用户只看到 exit 1）', async () => {
    const ctx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner((req) =>
        (req.args ?? []).includes('--stat=200')
          ? { exitCode: 1, stderr: 'fatal: bad revision' }
          : { stdout: '' },
      ),
    })
    await expectFailure(
      call(createReadDiffTool(repoDeps()), { path: ws.root }, ctx),
      'COMMAND_EXIT_NONZERO',
      /fatal: bad revision/u,
    )
  })

  it('一条 git diff 同时给出 stat 与 patch，--staged 与 files 都进同一条命令', async () => {
    await ws.write('src/a.ts', 'x')
    const runner = fakeCommandRunner(() => ({
      stdout: [
        ' src/a.ts | 2 +',
        '',
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-x',
        '+y',
        '',
      ].join('\n'),
    }))
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    const result = (await call(
      createReadDiffTool(repoDeps()),
      { path: ws.root, staged: true, files: [ws.abs('src/a.ts')] },
      ctx,
    )) as { stat: string; diff: string; empty: boolean }

    expect(result.stat).toContain('src/a.ts | 2 +')
    expect(result.diff.startsWith('diff --git a/src/a.ts')).toBe(true)
    expect(result.empty).toBe(false)
    expect(runner.calls).toHaveLength(1)
    const args = runner.calls[0]?.args ?? []
    expect(args).toContain('--cached')
    expect(args).toContain('--stat=200')
    expect(args).toContain('--unified=3')
    expect(args).toContain('--')
    expect(args).toContain(path.join('src', 'a.ts'))
  })

  it('只有 stat 没有 patch 段时 diff 为空，empty=true', async () => {
    const runner = fakeCommandRunner(() => ({ stdout: ' src/a.ts | 0\n' }))
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    const result = (await call(createReadDiffTool(repoDeps()), { path: ws.root }, ctx)) as {
      stat: string
      diff: string
      empty: boolean
    }
    expect(result.stat).toContain('src/a.ts | 0')
    expect(result.diff).toBe('')
    expect(result.empty).toBe(true)
  })

  it('空 diff：empty=true，stat 仍给固定空文案', async () => {
    const ctx = makeToolContext({ workspace: ws, runCommand: fakeCommandRunner({ stdout: '' }) })
    const result = (await call(createReadDiffTool(repoDeps()), { path: ws.root }, ctx)) as {
      stat: string
      empty: boolean
    }
    expect(result.stat).toBe(EMPTY_OUTPUT_NOTICE)
    expect(result.empty).toBe(true)
  })
})

describe('repo.git_stage · 审批绑定到具体文件', () => {
  it('policyCommand 只绑定显式文件列表：git add -- <a> <b>', async () => {
    await ws.write('src/a.ts', 'x')
    const tool = createGitStageTool(repoDeps())
    const command = tool.policyCommand?.({ path: ws.root, files: [ws.abs('src/a.ts')] })
    expect(command?.executable).toBe('git')
    expect(command?.args).toEqual(['add', '--', path.join('src', 'a.ts').split(path.sep).join('/')])
  })

  it('拒绝整仓暂存与通配表达式（`--` 之后依然按 pathspec 解释）', async () => {
    const tool = createGitStageTool(repoDeps())
    expect(() => tool.policyCommand?.({ path: ws.root, files: [ws.root] })).toThrow(
      /whole repository/u,
    )
    expect(() =>
      tool.policyCommand?.({ path: ws.root, files: [path.join(ws.root, 'src', '*.ts')] }),
    ).toThrow(/glob or pathspec/u)
    expect(() =>
      tool.policyCommand?.({ path: ws.root, files: [path.join(ws.root, ':(exclude)*')] }),
    ).toThrow(/glob or pathspec/u)
  })

  it('execute 只用一条 git add，且路径逐个过 PathGuard', async () => {
    await ws.write('src/a.ts', 'x')
    await ws.write('src/b.ts', 'y')
    const runner = fakeCommandRunner({ exitCode: 0, stdout: '' })
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    const result = (await call(
      createGitStageTool(repoDeps()),
      { path: ws.root, files: [ws.abs('src/a.ts'), ws.abs('src/b.ts')] },
      ctx,
    )) as { staged: string[] }

    expect(result.staged).toEqual(['src/a.ts', 'src/b.ts'])
    expect(runner.calls).toHaveLength(1)
    expect(runner.calls[0]?.args).toEqual(['add', '--', 'src/a.ts', 'src/b.ts'])
  })

  it('工作区外的文件在 PathGuard 处就被拒绝，不会进入 git add', async () => {
    const runner = fakeCommandRunner({ exitCode: 0 })
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    await expectFailure(
      call(
        createGitStageTool(repoDeps()),
        { path: ws.root, files: [path.resolve(ws.root, '..', 'outside.ts')] },
        ctx,
      ),
      'PATH_POLICY_VIOLATION',
      /outside the workspace/u,
    )
    expect(runner.calls).toHaveLength(0)
  })

  it('git add 非零退出把 stderr 带出来', async () => {
    await ws.write('src/a.ts', 'x')
    const ctx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner({ exitCode: 128, stderr: 'fatal: not a git repository' }),
    })
    await expectFailure(
      call(createGitStageTool(repoDeps()), { path: ws.root, files: [ws.abs('src/a.ts')] }, ctx),
      'COMMAND_EXIT_NONZERO',
      /fatal: not a git repository/u,
    )
  })
})

describe('repo.git_commit · 暂存区契约', () => {
  it('暂存区为空：直接 TOOL_FAILED，不制造空提交', async () => {
    const ctx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner((req) =>
        (req.args ?? []).includes('--quiet') ? { exitCode: 0 } : { exitCode: 0 },
      ),
    })
    await expectFailure(
      call(createGitCommitTool(repoDeps()), { path: ws.root, message: 'm' }, ctx),
      'TOOL_FAILED',
      /Nothing is staged/u,
    )
  })

  it('容器里缺 git 身份时给出可操作提示，而不是原样抛 Author identity unknown', async () => {
    await ws.write('src/a.ts', 'x')
    const ctx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner((req) => {
        const args = req.args ?? []
        if (args.includes('--quiet')) return { exitCode: 1 }
        if (args[0] === 'commit') {
          return {
            exitCode: 128,
            stderr: 'Author identity unknown\n\n*** Please tell me who you are.',
          }
        }
        return { exitCode: 0, stdout: 'abc123\n' }
      }),
    })
    await expectFailure(
      call(createGitCommitTool(repoDeps()), { path: ws.root, message: 'm' }, ctx),
      'COMMAND_EXIT_NONZERO',
      /settings\.envAllowlist/u,
    )
  })

  it('git diff --cached 自身失败（exit 2）不能被当成"有改动"', async () => {
    const ctx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner((req) =>
        (req.args ?? []).includes('--quiet')
          ? { exitCode: 2, stderr: 'index locked' }
          : { exitCode: 0 },
      ),
    })
    await expectFailure(
      call(createGitCommitTool(repoDeps()), { path: ws.root, message: 'm' }, ctx),
      'COMMAND_EXIT_NONZERO',
      /index locked/u,
    )
  })

  it('allowEmpty 跳过暂存检查，并在真实 argv 里带 --allow-empty', async () => {
    const runner = fakeCommandRunner((req) => {
      if ((req.args ?? [])[0] === 'rev-parse') return { stdout: 'abc123\n' }
      return { stdout: '[main abc123] m' }
    })
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    const result = (await call(
      createGitCommitTool(repoDeps()),
      { path: ws.root, message: 'm', allowEmpty: true },
      ctx,
    )) as { commit: string }

    expect(result.commit).toBe('abc123')
    expect(runner.calls.some((call) => call.args.includes('--quiet'))).toBe(false)
    expect(runner.calls.find((call) => call.args[0] === 'commit')?.args).toContain('--allow-empty')
  })

  it('commit 失败时带 exit code 与 stderr；policyCommand 与真实 argv 一致', async () => {
    const runner = fakeCommandRunner((req) => {
      if ((req.args ?? [])[0] === 'commit') return { exitCode: 128, stderr: 'user.email not set' }
      if ((req.args ?? []).includes('--quiet')) return { exitCode: 1 }
      return { stdout: '' }
    })
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    const tool = createGitCommitTool(repoDeps())
    await expectFailure(
      call(tool, { path: ws.root, message: 'fix' }, ctx),
      'COMMAND_EXIT_NONZERO',
      /user\.email not set/u,
    )

    const policy = tool.policyCommand?.({
      path: ws.root,
      message: 'fix\n\nbody',
      allowEmpty: false,
    })
    expect(policy).toMatchObject({
      executable: 'git',
      args: ['commit', '-m', 'fix\n\nbody'],
      networkProfile: 'none',
    })
    expect(policy?.reason).toContain('fix')
    expect(policy?.reason).not.toContain('body')
  })
})

describe('command.run · 输出与超时', () => {
  it('非零退出时带 stderr 与可操作 hint；成功时不带 stderr', async () => {
    const failCtx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner({ exitCode: 2, stdout: 'out', stderr: 'err' }),
    })
    const failed = await call(
      createCommandRunTool(repoDeps()),
      { executable: process.execPath, args: ['-e', '1'], cwd: ws.root, reason: 'probe' },
      failCtx,
    )
    expect(failed).toMatchObject({ exitCode: 2, stderr: 'err' })
    expect((failed as { hint?: string }).hint).toContain('Exit code 2')

    const okCtx = makeToolContext({
      workspace: ws,
      runCommand: fakeCommandRunner({ exitCode: 0, stdout: 'out', stderr: 'warn' }),
    })
    const ok = await call(
      createCommandRunTool(repoDeps()),
      { executable: process.execPath, args: ['-e', '0'], cwd: ws.root, reason: 'probe' },
      okCtx,
    )
    expect(ok).not.toHaveProperty('stderr')
    expect(ok).not.toHaveProperty('hint')
  })

  it('请求超时永远不大于 ctx.timeoutMs（外层剩余时间才是真上限）', async () => {
    const seen: number[] = []
    const ctx = {
      ...makeToolContext({ workspace: ws }),
      timeoutMs: 500,
      runCommand: async (req: { timeoutMs?: number }) => {
        seen.push(req.timeoutMs ?? -1)
        return {
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 1,
          timedOut: false,
          truncated: false,
          cancelled: false,
          outputLimitExceeded: false,
        }
      },
    }
    await call(
      createCommandRunTool({
        ...repoDeps(),
        limits: { defaultTimeoutMs: 10_000, maxTimeoutMs: 60_000 },
      }),
      { executable: 'x', cwd: ws.root, reason: 'probe', timeoutMs: 30_000 },
      ctx as never,
    )
    expect(seen).toEqual([500])
  })

  it('策略层与执行层用同一个 clamp 值（封顶 600s、下限 1ms）', () => {
    expect(resolvedCommandTimeout(undefined)).toBe(120_000)
    expect(resolvedCommandTimeout(999_999)).toBe(600_000)
    expect(resolvedCommandTimeout(0)).toBe(1)
    expect(resolvedCommandTimeout(5, { defaultTimeoutMs: 1, maxTimeoutMs: 10 })).toBe(5)
  })
})

describe('test.run · 自动发现与失败摘要', () => {
  const tool = (
    packageJson: unknown,
    limits?: { defaultTimeoutMs?: number; maxTimeoutMs?: number },
  ) =>
    createTestRunTool({
      pathGuard: makePathGuard(ws),
      readPackageJson: async () => packageJson,
      ...(limits ? { limits } : {}),
    })

  it('validate：显式 command 不读 package.json；缺省时才自动发现', async () => {
    let reads = 0
    const explicit = createTestRunTool({
      pathGuard: makePathGuard(ws),
      readPackageJson: async () => {
        reads += 1
        return { scripts: { test: 'vitest run' } }
      },
    })
    const input = { cwd: ws.root, command: ['node', '-e', '0'] }
    await explicit.validate?.(input, makeToolContext({ workspace: ws }))
    expect(reads).toBe(0)

    const discovered = { cwd: ws.root }
    await tool({ scripts: { test: 'vitest run' } }).validate?.(
      discovered,
      makeToolContext({ workspace: ws }),
    )
    expect(discovered).toMatchObject({ command: ['npm', 'run', 'test'] })
  })

  it('validate：package.json 里没有任何可用检查时，明确要求显式 command', async () => {
    await expectFailure(
      Promise.resolve(
        tool({ scripts: { start: 'node app.js' } }).validate?.(
          { cwd: ws.root },
          makeToolContext({ workspace: ws }),
        ),
      ),
      'INVALID_INPUT',
      /Pass `command` explicitly/u,
    )
  })

  it('execute：绕过 validate 直接执行时也会自己发现；source 指向 scripts.test', async () => {
    const ctx = makeToolContext({ workspace: ws })
    const result = (await call(
      tool({ scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } }),
      { cwd: ws.root },
      ctx,
    )) as { command: string[]; source: string; passed: boolean }
    // test 的 confidence 0.95 与 typecheck 并列，按出现顺序先取 test
    expect(result.command).toEqual(['npm', 'run', 'test'])
    expect(result.source).toBe('package.json scripts.test')
    expect(result.passed).toBe(true)
  })

  it('execute：无可用脚本时 COMMAND_EXIT_NONZERO（留给上层按失败收场）', async () => {
    const ctx = makeToolContext({ workspace: ws })
    await expect(call(tool({ scripts: {} }), { cwd: ws.root }, ctx)).rejects.toMatchObject({
      code: 'COMMAND_EXIT_NONZERO',
    })
  })

  it('filter 追加到真实 argv 末尾，并与 policyCommand 保持同一串', async () => {
    const runner = fakeCommandRunner({ exitCode: 1, stdout: 'FAIL a.test.ts' })
    const ctx = makeToolContext({ workspace: ws, runCommand: runner })
    const result = (await call(
      tool({}),
      { cwd: ws.root, command: ['npm', 'run', 'test', '--'], filter: 'a.test.ts' },
      ctx,
    )) as { command: string[]; exitCode: number; failureSummary: string; hint: string }

    expect(result.command.at(-1)).toBe('a.test.ts')
    expect(result.exitCode).toBe(1)
    expect(result.failureSummary).toContain('FAIL a.test.ts')
    expect(result.hint).toContain('Do not edit tests to make them pass')
  })

  it('execute：ctx.timeoutMs 与 onOutput 透传给 test.run，超时不超过外层剩余时间', async () => {
    const seen: number[] = []
    const chunks: string[] = []
    const ctx = {
      ...makeToolContext({ workspace: ws }),
      timeoutMs: 250,
      onOutput: (chunk: { text: string }) => chunks.push(chunk.text),
      runCommand: async (
        request: { timeoutMs?: number },
        options?: { onOutput?: (c: { text: string }) => void },
      ) => {
        seen.push(request.timeoutMs ?? -1)
        options?.onOutput?.({ text: 'chunk' })
        return {
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 1,
          timedOut: false,
          truncated: false,
          cancelled: false,
          outputLimitExceeded: false,
        }
      },
    }
    await call(
      tool({ scripts: { test: 'vitest run' } }),
      { cwd: ws.root, command: ['npm', 'run', 'test'] },
      ctx as never,
    )
    expect(seen).toEqual([250])
  })

  it('policyCommand 缺省为 npm test，filter 也参与判定', () => {
    const built = tool({}).policyCommand?.({ cwd: ws.root })
    expect(built).toMatchObject({ executable: 'npm', args: ['test'], networkProfile: 'none' })
  })
})

describe('discoverChecks · 包管理器与容错', () => {
  it('packageManager 声明优先于脚本文案（pnpm / yarn / bun）', () => {
    const scripts = { test: 'node test.js' }
    expect(discoverChecks({ scripts, packageManager: 'pnpm@9.0.0' })[0]?.command).toEqual([
      'pnpm',
      'run',
      'test',
    ])
    expect(discoverChecks({ scripts, packageManager: 'yarn@4' })[0]?.command).toEqual([
      'yarn',
      'test',
    ])
    expect(discoverChecks({ scripts, packageManager: 'bun@1' })[0]?.command).toEqual([
      'bun',
      'run',
      'test',
    ])
    // 声明 npm 时也走声明分支，不能误选成其他 runner
    expect(discoverChecks({ scripts, packageManager: 'npm@10.0.0' })[0]?.command).toEqual([
      'npm',
      'run',
      'test',
    ])
  })

  it('没有 packageManager 时退回脚本文案的探测', () => {
    expect(discoverChecks({ scripts: { test: 'pnpm test' } })[0]?.command[0]).toBe('pnpm')
    expect(discoverChecks({ scripts: { test: 'yarn test' } })[0]?.command[0]).toBe('yarn')
    expect(discoverChecks({ scripts: { test: 'bun test' } })[0]?.command[0]).toBe('bun')
  })

  it('非字符串脚本值被跳过；非对象输入返回空列表', () => {
    expect(discoverChecks({ scripts: { test: { nested: true }, lint: 42 } })).toEqual([])
    expect(discoverChecks(null)).toEqual([])
    expect(discoverChecks([])).toEqual([])
    expect(discoverChecks({ scripts: null })).toEqual([])
  })

  it('只发现存在的脚本，不凭空生成命令', () => {
    expect(discoverChecks({ scripts: { test: 'vitest run' } }).map((c) => c.id)).toEqual(['test'])
    expect(discoverChecks({ scripts: { build: 'tsc' } })[0]).toMatchObject({
      id: 'build',
      confidence: 0.8,
      source: 'package.json scripts.build',
    })
  })
})

describe('extractFailureSummary · 空与超长', () => {
  it('两条流都为空时给统一空文案', () => {
    expect(extractFailureSummary('', '')).toBe(EMPTY_OUTPUT_NOTICE)
  })

  it('有输出但没有可识别失败行时回退到前 2000 字符', () => {
    // 实现把 stdout/stderr 拼成 `stdout\nstderr`，所以结尾会多一个换行
    expect(extractFailureSummary('all good', '').trim()).toBe('all good')
  })

  it('失败行过长时保留头尾、中间省略，而不是一路截断丢掉根因', () => {
    const lines = Array.from({ length: 30 }, (_, index) => `FAIL test ${index} ${'x'.repeat(400)}`)
    const summary = extractFailureSummary(lines.join('\n'), '')
    expect(summary).toContain('…')
    expect(summary.length).toBeLessThanOrEqual(8_003)
    expect(summary).toContain('FAIL test 0')
    expect(summary).toContain('FAIL test 29')
  })
})
