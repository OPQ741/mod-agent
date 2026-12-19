/**
 * `mod runs` / `mod trace <taskId>` / `mod trace diff <a> <b>` 的端到端测试。
 *
 * 用真实 CLI 跑离线脚本任务生成事件与状态库，再用新命令读回来：
 * 覆盖 --json 结构化输出、人类可读时间线、唯一前缀解析、工作区过滤与错误路径。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runCli } from '../../src/cli/index'
import { createMemoryIo } from '../../src/cli/io'
import { EXIT_ERROR, EXIT_OK } from '../../src/runtime/driver'
import { removeTempDir } from '../helpers'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) await removeTempDir(dir)
  }
})

async function tempDir(prefix: string): Promise<string> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const dir = await fs.realpath(raw)
  temps.push(dir)
  return dir
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

async function run(argv: string[], options: { cwd: string; homeDir: string }): Promise<CliResult> {
  const io = createMemoryIo({ isTty: false })
  const code = await runCli(argv, {
    io,
    cwd: options.cwd,
    homeDir: options.homeDir,
    env: {},
    isOutputTty: false,
  })
  return { code, stdout: io.stdoutText(), stderr: io.stderrText() }
}

async function setup(): Promise<{ cwd: string; homeDir: string }> {
  const cwd = await tempDir('mod-trace-ws-')
  const homeDir = await tempDir('mod-trace-home-')
  await fs.writeFile(path.join(cwd, 'a.txt'), 'alpha needle\n', 'utf8')
  return { cwd, homeDir }
}

async function writeScript(dir: string, name: string, steps: unknown[]): Promise<string> {
  const file = path.join(dir, name)
  await fs.writeFile(file, JSON.stringify(steps), 'utf8')
  return file
}

async function runTask(options: {
  cwd: string
  homeDir: string
  scriptPath: string
  prompt: string
  extraArgs?: string[]
}): Promise<string> {
  const result = await run(
    [
      '--trust-workspace',
      '-p',
      options.prompt,
      '--bare',
      '--script',
      options.scriptPath,
      '--output-format',
      'json',
      '--mode',
      'edit',
      '--permission-mode',
      'bypassPermissions',
      ...(options.extraArgs ?? []),
    ],
    { cwd: options.cwd, homeDir: options.homeDir },
  )
  expect(result.code, result.stderr).toBe(EXIT_OK)
  const parsed = JSON.parse(result.stdout) as { task_id?: string }
  expect(parsed.task_id).toBeTruthy()
  return parsed.task_id as string
}

function readScript(cwd: string): unknown[] {
  return [
    {
      type: 'tool_use',
      callId: 'read_1',
      toolName: 'repo.read_file',
      args: { path: path.join(cwd, 'a.txt') },
    },
    { type: 'final', summary: 'read done' },
  ]
}

function repeatSearchScript(cwd: string): unknown[] {
  const args = { pattern: 'needle', path: cwd }
  return [
    {
      type: 'tool_use',
      callId: 'read_1',
      toolName: 'repo.read_file',
      args: { path: path.join(cwd, 'a.txt') },
    },
    { type: 'tool_use', callId: 'search_1', toolName: 'repo.search_text', args },
    { type: 'tool_use', callId: 'search_2', toolName: 'repo.search_text', args },
    { type: 'tool_use', callId: 'search_3', toolName: 'repo.search_text', args },
    { type: 'final', summary: 'searched' },
  ]
}

describe('CLI · runs / trace', () => {
  it('trace <taskId> --json 返回 trace 与异常；人类可读输出包含时间线与配置指纹；支持唯一前缀', async () => {
    const { cwd, homeDir } = await setup()
    const scriptPath = await writeScript(cwd, 'script.json', readScript(cwd))
    const taskId = await runTask({
      cwd,
      homeDir,
      scriptPath,
      prompt: 'read the file',
    })

    const json = await run(['trace', taskId, '--json'], { cwd, homeDir })
    expect(json.code, json.stderr).toBe(EXIT_OK)
    const doc = JSON.parse(json.stdout) as {
      task: { id: string; status: string; mode: string }
      trace: {
        taskId: string
        configFingerprint?: string
        promptVersion?: string
        runs: Array<{
          status: string
          configFingerprint?: string
          promptVersion?: string
          steps: Array<{ type: string; tool?: string; argsHash?: string }>
        }>
      }
      anomalies: unknown[]
    }
    expect(doc.task).toMatchObject({ id: taskId, status: 'completed', mode: 'edit' })
    expect(doc.trace.taskId).toBe(taskId)
    expect(doc.trace.runs).toHaveLength(1)
    expect(doc.trace.runs[0]?.status).toBe('success')
    expect(doc.trace.runs[0]?.configFingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(doc.trace.runs[0]?.promptVersion).toMatch(/^[0-9a-f]{16}$/)
    const toolStep = doc.trace.runs[0]?.steps.find((step) => step.type === 'tool')
    expect(toolStep?.tool).toBe('repo.read_file')
    expect(toolStep?.argsHash).toMatch(/^[0-9a-f]{16}$/)
    expect(doc.anomalies).toEqual([])

    const human = await run(['trace', taskId.slice(0, 8)], { cwd, homeDir })
    expect(human.code, human.stderr).toBe(EXIT_OK)
    expect(human.stdout).toContain(taskId)
    expect(human.stdout).toContain('合计')
    expect(human.stdout).toContain('配置')
    expect(human.stdout).toContain('repo.read_file')
    expect(human.stdout).toContain('未发现异常')

    const missing = await run(['trace', 'no-such-task'], { cwd, homeDir })
    expect(missing.code).toBe(EXIT_ERROR)
    expect(missing.stderr).toContain('找不到任务')
  })

  it('runs 默认按当前工作区过滤并可按 --all 查看全部；--limit 校验正整数', async () => {
    const { cwd, homeDir } = await setup()
    const otherCwd = await tempDir('mod-trace-other-')
    const scriptPath = await writeScript(cwd, 'script.json', readScript(cwd))
    const taskId = await runTask({ cwd, homeDir, scriptPath, prompt: 'read the file' })

    const listed = await run(['runs', '--json'], { cwd, homeDir })
    expect(listed.code, listed.stderr).toBe(EXIT_OK)
    const rows = JSON.parse(listed.stdout) as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      taskId,
      status: 'completed',
      runs: 1,
      toolCalls: 1,
      anomalies: 0,
    })
    expect(rows[0]?.configFingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect(rows[0]?.steps).toBeGreaterThanOrEqual(1)

    const human = await run(['runs'], { cwd, homeDir })
    expect(human.code, human.stderr).toBe(EXIT_OK)
    expect(human.stdout).toContain(taskId)
    expect(human.stdout).toContain('步')

    // 另一工作区默认看不到；--all 能跨工作区列出来
    const otherListed = await run(['runs', '--json'], { cwd: otherCwd, homeDir })
    expect(otherListed.code).toBe(EXIT_OK)
    expect(JSON.parse(otherListed.stdout)).toEqual([])
    const allListed = await run(['runs', '--all', '--json'], { cwd: otherCwd, homeDir })
    expect(allListed.code).toBe(EXIT_OK)
    expect((JSON.parse(allListed.stdout) as Array<{ taskId: string }>)[0]?.taskId).toBe(taskId)

    const badLimit = await run(['runs', '--limit', '0'], { cwd, homeDir })
    expect(badLimit.code).toBe(EXIT_ERROR)
    expect(badLimit.stderr).toContain('--limit')
  })

  it('状态库不存在：runs 输出空列表退出 0，trace 报状态库不存在退出 1', async () => {
    const { cwd, homeDir } = await setup()
    const listed = await run(['runs', '--json'], { cwd, homeDir })
    expect(listed.code).toBe(EXIT_OK)
    expect(JSON.parse(listed.stdout)).toEqual([])
    const human = await run(['runs'], { cwd, homeDir })
    expect(human.code).toBe(EXIT_OK)
    expect(human.stdout).toContain('还没有任务记录')

    const traced = await run(['trace', 'anything'], { cwd, homeDir })
    expect(traced.code).toBe(EXIT_ERROR)
    expect(traced.stderr).toContain('状态库不存在')
  })

  it('trace diff 对比基线任务与当前任务：指纹变化、工具序列首个分歧与新增异常', async () => {
    const { cwd, homeDir } = await setup()
    const scriptA = await writeScript(cwd, 'script-a.json', readScript(cwd))
    const scriptB = await writeScript(cwd, 'script-b.json', repeatSearchScript(cwd))
    const taskA = await runTask({ cwd, homeDir, scriptPath: scriptA, prompt: 'read the file' })
    const taskB = await runTask({
      cwd,
      homeDir,
      scriptPath: scriptB,
      prompt: 'read and search',
      extraArgs: ['--output-style', 'concise'],
    })

    const json = await run(['trace', 'diff', taskA, taskB, '--json'], { cwd, homeDir })
    expect(json.code, json.stderr).toBe(EXIT_OK)
    const doc = JSON.parse(json.stdout) as {
      diff: {
        before: { taskId: string }
        after: { taskId: string }
        config: {
          configFingerprint: { before?: string; after?: string; changed: boolean }
          promptVersion: { before?: string; after?: string; changed: boolean }
        }
        metrics: { toolCalls: { before: number; after: number; delta: number } }
        tools: {
          same: boolean
          firstDivergence?: { index: number; before?: string; after?: string }
        }
        anomalies: { added: string[] }
      }
      anomalies: { before: unknown[]; after: Array<{ code: string }> }
    }
    expect(doc.diff.before.taskId).toBe(taskA)
    expect(doc.diff.after.taskId).toBe(taskB)
    expect(doc.diff.config.configFingerprint.changed).toBe(true)
    expect(doc.diff.config.promptVersion.changed).toBe(true)
    expect(doc.diff.metrics.toolCalls).toEqual({ before: 1, after: 4, delta: 3 })
    expect(doc.diff.tools.same).toBe(false)
    expect(doc.diff.tools.firstDivergence).toEqual({ index: 1, after: 'repo.search_text' })
    expect(doc.diff.anomalies.added).toContain('repeat_call')
    expect(doc.anomalies.before).toEqual([])
    expect(doc.anomalies.after.map((anomaly) => anomaly.code)).toContain('repeat_call')

    const human = await run(['trace', 'diff', taskA, taskB], { cwd, homeDir })
    expect(human.code, human.stderr).toBe(EXIT_OK)
    expect(human.stdout).toContain('对比')
    expect(human.stdout).toContain('配置指纹')
    expect(human.stdout).toContain('首个分歧')
    expect(human.stdout).toContain('repeat_call')

    const missing = await run(['trace', 'diff', taskA, 'no-such-task'], { cwd, homeDir })
    expect(missing.code).toBe(EXIT_ERROR)
    expect(missing.stderr).toContain('找不到任务')
  })
})
