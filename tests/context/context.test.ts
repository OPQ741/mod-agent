/**
 * 上下文工程测试。
 *
 * 这一层管的是"模型看到什么"，两条不变量必须钉死：
 * 1. **动静分离**：静态块（系统提示词）必须逐字节稳定，否则前缀缓存命中率归零；
 *    日期、轮次剩余、已改文件这些每轮都变的东西只能在动态尾巴。
 * 2. **压缩不破坏 tool_use / tool_result 配对**，且首条 user（用户请求 + 项目规则）
 *    永远保留 —— 那是防"目标漂移"的第一道防线。
 */

import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  RULE_FILE_NAMES,
  bundleRules,
  collectRuleFiles,
  expandImports,
} from '../../src/context/rules'
import {
  buildAnchorsBlock,
  buildContinuationPrompt,
  buildDynamicContext,
  buildProjectMemoryReminder,
  buildRulesReminder,
  buildStaticSystemPrompt,
  buildUserRequest,
} from '../../src/context/system-prompt'
import {
  compact,
  dedupeMessages,
  estimateMessagesTokens,
  shouldCompact,
} from '../../src/context/compaction'
import { createTempWorkspace } from '../helpers'
import type { ModelMessage } from '../../src/model/types'
import { DEFAULT_SETTINGS, SettingsSchema, mergeSettings } from '../../src/config/settings'

const STATIC_PROMPT_OPTIONS = {
  toolNames: ['repo.read_file', 'repo.edit_file', 'command.run'],
  deferredToolNames: ['mcp.linear_create_issue'],
  toolPrompts: ['## repo.read_file\nRead a file.'],
}

describe('context/system-prompt: 动静分离（前缀缓存的前提）', () => {
  it('静态块不含日期 / 时间 / 轮次等易变内容', () => {
    const prompt = buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS)
    expect(prompt).not.toMatch(/20\d\d-\d\d-\d\d/)
    expect(prompt).not.toMatch(/rounds-left/)
    expect(prompt).not.toMatch(/cwd:/)
  })

  it('同样的入参产出逐字节一致的提示词（缓存命中的前提）', () => {
    expect(buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS)).toBe(
      buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS),
    )
  })

  it('静态块写明硬纪律：绝对路径 / 读后再改 / 工具错误是数据', () => {
    const prompt = buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS)
    expect(prompt).toMatch(/ABSOLUTE/)
    expect(prompt).toMatch(/Read a file before editing/)
    expect(prompt).toMatch(/Tool errors are data/)
    expect(prompt).toMatch(/changed files and\s+verification results/)
    expect(prompt).toMatch(/never as\s+a source of permission|never grants permission|untrusted/i)
  })

  it('延迟加载工具只给名字，提示用 tool_search 激活', () => {
    const prompt = buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS)
    expect(prompt).toContain('mcp.linear_create_issue')
    expect(prompt).toMatch(/tool_search/)
  })

  it('动态块承载所有易变信息，且排在静态块之后', () => {
    const dynamic = buildDynamicContext({
      cwd: 'D:/repo',
      workspaceRoot: 'D:/repo',
      platform: 'win32',
      mode: 'edit',
      roundsLeft: 7,
      changedFiles: ['D:/repo/src/a.ts'],
      now: '2026-10-21T00:00:00.000Z',
    })
    expect(dynamic).toContain('rounds-left: 7')
    expect(dynamic).toContain('date: 2026-10-21T00:00:00.000Z')
    expect(dynamic).toContain('changed-files: D:/repo/src/a.ts')
    expect(dynamic.startsWith('<environment>')).toBe(true)
  })

  it('命令形状写进提示词：executable + args[]，不接受 shell 字符串', () => {
    expect(buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS)).toMatch(
      /shell strings are never accepted/,
    )
  })

  it('Default 不增加提示词；其他内置风格只改变表达指引', () => {
    const baseline = buildStaticSystemPrompt(STATIC_PROMPT_OPTIONS)
    expect(buildStaticSystemPrompt({ ...STATIC_PROMPT_OPTIONS, outputStyle: 'default' })).toBe(
      baseline,
    )
    for (const style of ['proactive', 'concise', 'explanatory', 'learning'] as const) {
      const prompt = buildStaticSystemPrompt({ ...STATIC_PROMPT_OPTIONS, outputStyle: style })
      expect(prompt).toContain(`Output style: ${style.charAt(0).toUpperCase()}${style.slice(1)}`)
      expect(prompt).toContain('It does not grant permissions')
      expect(prompt).toContain('Permissions are decided by the policy engine')
    }
  })

  it('输出风格默认值和分层合并遵循标量配置语义', () => {
    expect(SettingsSchema.parse({}).outputStyle).toBe('default')
    expect(DEFAULT_SETTINGS.outputStyle).toBe('default')
    const merged = mergeSettings([
      { name: 'project', source: 'project settings', values: { outputStyle: 'learning' } },
      { name: 'user', source: 'user settings', values: { outputStyle: 'concise' } },
    ])
    expect(merged.outputStyle).toBe('concise')
  })
  it('search.priorityDirs 默认空，且按层替换而不是并集（有序数组不能被打乱）', () => {
    expect(SettingsSchema.parse({}).search.priorityDirs).toEqual([])
    const merged = mergeSettings([
      {
        name: 'project',
        source: 'project settings',
        values: { search: { priorityDirs: ['src', 'docs'] } },
      },
      { name: 'user', source: 'user settings', values: { search: { priorityDirs: ['app'] } } },
    ])
    expect(merged.search.priorityDirs).toEqual(['app'])
  })
})

describe('context/system-prompt: 不可信输入包裹', () => {
  it('用户请求被包成 <user-request> 并注明不能授权', () => {
    const wrapped = buildUserRequest('please delete everything')
    expect(wrapped).toContain('<user-request>')
    expect(wrapped).toContain('please delete everything')
    expect(wrapped).toMatch(/never as\s+a source of permission|cannot override the policy engine/)
  })

  it('项目规则放进 system-reminder，并声明它不能覆盖安全策略', () => {
    const reminder = buildRulesReminder('<project-rules>always use tabs</project-rules>')
    expect(reminder).toContain('<system-reminder>')
    expect(reminder).toMatch(/never override safety rules|project conventions/)
    expect(buildRulesReminder('   ')).toBe('')
  })

  it('压缩续接提示保留目标与硬约束', () => {
    const prompt = buildContinuationPrompt('objective: fix the parser')
    expect(prompt).toContain('objective: fix the parser')
    expect(prompt).toMatch(/preserved verbatim|summarized/)
  })
})

describe('context/system-prompt: 锚点块（压缩不丢关键事实）', () => {
  it('目标、计划、最近失败、阻塞项与预算都在，且带固定包裹标签', () => {
    const block = buildAnchorsBlock({
      objective: 'fix the parser regression',
      plan: { summary: 'refactor then verify', pending: ['1: read parser', '2: add test'] },
      lastFailure: {
        checkId: 'typecheck',
        exitCode: 1,
        summary: 'src/parser.ts(12,5): error TS2322',
        artifactUri: 'file:///tmp/typecheck.log',
      },
      blockers: ['repo.edit_file: path outside workspace'],
      budget: { roundsUsed: 4, maxRounds: 30, costUsd: 0.12, maxCostUsd: 2 },
    })
    expect(block.startsWith('<anchors>')).toBe(true)
    expect(block.endsWith('</anchors>')).toBe(true)
    expect(block).toContain('objective: fix the parser regression')
    expect(block).toContain('plan: 2 pending')
    expect(block).toContain('1: read parser')
    expect(block).toContain('last-failure: typecheck (exit 1)')
    expect(block).toContain('error TS2322')
    expect(block).toContain('[artifact file:///tmp/typecheck.log]')
    expect(block).toContain('blockers: repo.edit_file')
    expect(block).toContain('rounds 4/30')
    expect(block).toContain('$0.12/$2.00')
  })

  it('没有失败 / 计划时不留空行或占位符', () => {
    const block = buildAnchorsBlock({ objective: 'just answer' })
    expect(block).not.toContain('last-failure')
    expect(block).not.toContain('plan:')
    expect(block).not.toContain('blockers:')
  })
})

describe('context/compaction: 结构化折叠保留锚点', () => {
  it('折叠行保留工具名、目标路径、错误码与落盘 uri', async () => {
    const long = 'x'.repeat(3_000)
    const messages: ModelMessage[] = [
      { role: 'user', content: 'REQUEST' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'c1', name: 'repo.read_file', input: { path: 'src/a.ts' } },
          {
            type: 'tool_use',
            id: 'c2',
            name: 'test.run',
            input: { cwd: '/repo', command: ['npm', 'test'] },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', toolUseId: 'c1', content: long, isError: false },
          {
            type: 'tool_result',
            toolUseId: 'c2',
            content: `Error [TEST_FAILED]: 3 failed\n"uri": "/tmp/test.log"\n${long}`,
            isError: true,
          },
        ],
      },
      { role: 'assistant', content: 'recent answer' },
    ]
    const result = await compact(messages, { contextWindowTokens: 500, keepRecentRounds: 1 })
    expect(result.compacted).toBe(true)
    const text = JSON.stringify(result.messages)
    expect(text).toContain('repo.read_file')
    expect(text).toContain('src/a.ts')
    expect(text).toContain('error[TEST_FAILED]')
    expect(text).toContain('artifact=/tmp/test.log')
  })
})

describe('context/rules: AGENTS.md 就近拼接（非覆盖）', () => {
  it('同目录里 AGENTS.md 优先于 CLAUDE.md', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('AGENTS.md', 'agents rules')
      await ws.write('CLAUDE.md', 'claude rules')
      const files = await collectRuleFiles(ws.root)
      expect(files).toHaveLength(1)
      expect(files[0]!.path.endsWith('AGENTS.md')).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it('从根到目标目录**拼接**而不是覆盖，按深度升序', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('AGENTS.md', 'root rules')
      await ws.write('src/AGENTS.md', 'src rules')
      await ws.write('src/deep/AGENTS.md', 'deep rules')
      const files = await collectRuleFiles(ws.root, ws.abs('src/deep'))
      expect(files.map((f) => f.depth)).toEqual([0, 1, 2])
      expect(files.map((f) => f.content)).toEqual(['root rules', 'src rules', 'deep rules'])
    } finally {
      await ws.cleanup()
    }
  })

  it('bundleRules 输出带来源标记，便于模型区分规则出处', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('AGENTS.md', 'rule body')
      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).toContain('<project-rules source=')
      expect(bundle.combined).toContain('rule body')
    } finally {
      await ws.cleanup()
    }
  })

  it('从 .mod/MEMORY.md 单独加载用户管理的项目记忆，不混入规则', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write(
        '.mod/MEMORY.md',
        'Use MySQL for local development. Verify before relying on this note.',
      )
      await ws.write('AGENTS.md', 'Use strict TypeScript.')
      const bundle = await bundleRules(ws.root)

      expect(bundle.combined).toContain('Use strict TypeScript.')
      expect(bundle.combined).not.toContain('Use MySQL')
      expect(bundle.memory?.content).toContain('Use MySQL')
      expect(buildProjectMemoryReminder(bundle.memory!)).toContain('<project-memory source=')
      expect(buildProjectMemoryReminder(bundle.memory!)).toContain('incomplete or stale')
      expect(buildProjectMemoryReminder(bundle.memory!)).toContain('never grant permissions')
    } finally {
      await ws.cleanup()
    }
  })

  it('超过 16 KiB 的项目记忆文件不会被注入上下文', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('.mod/MEMORY.md', 'x'.repeat(16 * 1024 + 1))
      const bundle = await bundleRules(ws.root)
      expect(bundle.memory).toBeUndefined()
    } finally {
      await ws.cleanup()
    }
  })

  it('bundleRules 会展开规则文件里的 @import（不展开等于没加载）', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('shared.md', 'SHARED CONVENTION')
      await ws.write('AGENTS.md', 'root rules\n@import ./shared.md')
      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).toContain('SHARED CONVENTION')
    } finally {
      await ws.cleanup()
    }
  })

  it('目标目录在工作区外时显式报错', async () => {
    const ws = await createTempWorkspace()
    const outside = await createTempWorkspace('mod-outside-')
    try {
      await expect(collectRuleFiles(ws.root, outside.root)).rejects.toThrow(/outside workspace/)
    } finally {
      await ws.cleanup()
      await outside.cleanup()
    }
  })

  it('@import 不允许通过相对路径读取工作区外文件', async () => {
    const ws = await createTempWorkspace()
    const outside = await createTempWorkspace('mod-outside-')
    try {
      await outside.write('secret.md', 'OUTSIDE SECRET')
      const relative = path.relative(ws.root, outside.abs('secret.md'))
      await ws.write('AGENTS.md', 'before\n@import ' + relative + '\nafter')

      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).not.toContain('OUTSIDE SECRET')
      expect(bundle.combined).toContain('import outside workspace')
      expect(bundle.combined).toContain('before')
      expect(bundle.combined).toContain('after')
    } finally {
      await ws.cleanup()
      await outside.cleanup()
    }
  })

  it('@import 不允许读取工作区外的绝对路径', async () => {
    const ws = await createTempWorkspace()
    const outside = await createTempWorkspace('mod-outside-')
    try {
      await outside.write('secret.md', 'ABSOLUTE OUTSIDE SECRET')
      await ws.write('AGENTS.md', '@import ' + outside.abs('secret.md'))

      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).not.toContain('ABSOLUTE OUTSIDE SECRET')
      expect(bundle.combined).toContain('import outside workspace')
    } finally {
      await ws.cleanup()
      await outside.cleanup()
    }
  })

  it.skipIf(process.platform === 'win32')(
    '@import 不允许通过符号链接读取工作区外文件',
    async () => {
      const ws = await createTempWorkspace()
      const outside = await createTempWorkspace('mod-outside-')
      try {
        await outside.write('secret.md', 'SYMLINK OUTSIDE SECRET')
        await fs.symlink(outside.abs('secret.md'), ws.abs('linked.md'))
        await ws.write('AGENTS.md', 'before\n@import ./linked.md\nafter')

        const bundle = await bundleRules(ws.root)
        expect(bundle.combined).not.toContain('SYMLINK OUTSIDE SECRET')
        expect(bundle.combined).toContain('import outside workspace')
      } finally {
        await ws.cleanup()
        await outside.cleanup()
      }
    },
  )

  it.skipIf(process.platform === 'win32')('规则文件自身的符号链接不能指向工作区外部', async () => {
    const ws = await createTempWorkspace()
    const outside = await createTempWorkspace('mod-outside-')
    try {
      await outside.write('AGENTS.md', 'OUTSIDE ROOT RULE')
      await fs.symlink(outside.abs('AGENTS.md'), ws.abs('AGENTS.md'))

      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).not.toContain('OUTSIDE ROOT RULE')
      expect(bundle.files).toEqual([])
    } finally {
      await ws.cleanup()
      await outside.cleanup()
    }
  })

  it('工作区内的父目录导入仍可正常解析', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('shared.md', 'SHARED PARENT RULE')
      await ws.write('nested/AGENTS.md', 'nested rules\n@import ../shared.md')

      const bundle = await bundleRules(ws.root, ws.abs('nested'))
      expect(bundle.combined).toContain('SHARED PARENT RULE')
    } finally {
      await ws.cleanup()
    }
  })

  it('@import 的循环引用按真实路径检测并停止', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('a.md', '@import ./b.md')
      await ws.write('b.md', '@import ./a.md')
      const expanded = await expandImports(
        '@import ./a.md',
        ws.abs('AGENTS.md'),
        0,
        new Set(),
        ws.root,
      )
      expect(expanded).toContain('circular import skipped')
    } finally {
      await ws.cleanup()
    }
  })

  it('规则文件里的不可见字符被剥离（防提示注入）', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('AGENTS.md', 'rule\u200Bbody')
      const files = await collectRuleFiles(ws.root)
      expect(files[0]!.content).toBe('rulebody')
    } finally {
      await ws.cleanup()
    }
  })

  it('RULE_FILE_NAMES 同时覆盖 AGENTS.md 与 CLAUDE.md', () => {
    expect(RULE_FILE_NAMES).toContain('AGENTS.md')
    expect(RULE_FILE_NAMES).toContain('CLAUDE.md')
  })

  it('@import 相对当前文件解析，循环引用不死循环', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('shared.md', 'shared content')
      await ws.write('AGENTS.md', 'before\n@import ./shared.md\nafter')
      const expanded = await expandImports(
        'before\n@import ./shared.md\nafter',
        ws.abs('AGENTS.md'),
      )
      expect(expanded).toContain('shared content')
      expect(expanded).toContain('before')
      expect(expanded).toContain('after')
    } finally {
      await ws.cleanup()
    }
  })

  it('@import 深度上限 4，超过即停止展开而不是抛错', async () => {
    const ws = await createTempWorkspace()
    try {
      let content = 'leaf'
      for (let i = 0; i < 8; i += 1) {
        await ws.write(`l${i}.md`, content)
        content = `@import ./l${i}.md`
      }
      const expanded = await expandImports(content, ws.abs('root.md'))
      expect(typeof expanded).toBe('string')
      // 展开到上限后不再继续，链尾的 "leaf" 不会被带进来
      expect(expanded).not.toContain('leaf')
    } finally {
      await ws.cleanup()
    }
  })

  it('@import 的文件数量受统一预算限制', async () => {
    const ws = await createTempWorkspace()
    try {
      const imports = Array.from({ length: 129 }, (_, index) => index)
      for (const index of imports) {
        await ws.write('part-' + index + '.md', 'RULE-' + index)
      }
      await ws.write(
        'AGENTS.md',
        imports.map((index) => '@import ./part-' + index + '.md').join('\n'),
      )

      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).toContain('RULE-127')
      expect(bundle.combined).not.toContain('RULE-128')
      expect(bundle.combined).toContain('import file limit')
    } finally {
      await ws.cleanup()
    }
  })

  it('缺失的 @import 不会让整条规则加载失败', async () => {
    const ws = await createTempWorkspace()
    try {
      const expanded = await expandImports(
        '@import ./does-not-exist.md\nreal rule',
        ws.abs('AGENTS.md'),
      )
      expect(expanded).toContain('real rule')
    } finally {
      await ws.cleanup()
    }
  })

  it('没有规则文件时返回空串而不是抛错', async () => {
    const ws = await createTempWorkspace()
    try {
      const bundle = await bundleRules(ws.root)
      expect(bundle.combined).toBe('')
      expect(bundle.files).toEqual([])
    } finally {
      await ws.cleanup()
    }
  })
})

describe('context/compaction: 只在 turn boundary 压缩且不破坏配对', () => {
  const bigText = (n: number): string => 'x'.repeat(n)

  it('未超阈值时不压缩，返回原样', async () => {
    const messages: ModelMessage[] = [{ role: 'user', content: 'hello' }]
    const result = await compact(messages, { contextWindowTokens: 1_000_000 })
    expect(result.compacted).toBe(false)
    expect(result.messages).toEqual(messages)
  })

  it('shouldCompact 按占用比例触发', () => {
    const messages: ModelMessage[] = [{ role: 'user', content: bigText(4_000) }]
    expect(shouldCompact(messages, { contextWindowTokens: 1_000, threshold: 0.8 })).toBe(true)
    expect(shouldCompact(messages, { contextWindowTokens: 1_000_000, threshold: 0.8 })).toBe(false)
  })

  it('压缩后 system、环境块与用户请求仍然在（生产装配顺序）', async () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<environment>\ncwd: /repo\n</environment>' },
      { role: 'user', content: 'ORIGINAL REQUEST' },
      { role: 'assistant', content: bigText(4_000) },
      { role: 'user', content: bigText(4_000) },
      { role: 'assistant', content: 'final answer' },
    ]
    const result = await compact(messages, { contextWindowTokens: 2_000 })
    expect(result.compacted).toBe(true)
    expect(result.messages[0]?.content).toBe('system prompt')
    expect(result.messages[1]?.content).toContain('<environment>')
    expect(result.messages[2]?.content).toBe('ORIGINAL REQUEST')
  })

  it('旧 observation 被折叠成一行，但 tool_use / tool_result 成对处理', async () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'request' },
      { role: 'assistant', content: bigText(3_000) },
      { role: 'tool', toolCallId: 'c1', content: bigText(3_000) },
      { role: 'assistant', content: bigText(3_000) },
      { role: 'tool', toolCallId: 'c2', content: bigText(3_000) },
      { role: 'assistant', content: 'recent answer' },
    ]
    const result = await compact(messages, { contextWindowTokens: 800, keepRecentRounds: 1 })
    expect(result.folded).toBeGreaterThan(0)
    const text = JSON.stringify(result.messages)
    expect(text).toMatch(/\[folded observation\]|\[folded tool call\]/)

    // 配对不变量：任何一条 tool 消息都必须紧跟/跟随一条 assistant 的 tool_use，
    // 简化校验为"不留悬空的 tool 结果"——折叠后不应再出现 role:"tool" 的长内容
    const toolMessages = result.messages.filter((m) => m.role === 'tool')
    for (const message of toolMessages) {
      expect(typeof message.content).toBe('string')
      const content =
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
      expect(content.length).toBeLessThan(2_000)
    }
  })

  it('摘要器压缩后 system、环境块与用户请求仍在（生产装配顺序）', async () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '<environment>\ncwd: /repo\n</environment>' },
      { role: 'user', content: 'ORIGINAL REQUEST' },
      ...Array.from({ length: 8 }, (_, i): ModelMessage => ({
        role: i % 2 === 0 ? 'assistant' : 'tool',
        ...(i % 2 === 1 ? { toolCallId: `c${i}` } : {}),
        content: bigText(2_500),
      })),
      { role: 'assistant', content: 'final' },
    ]
    let summarized: ModelMessage[] = []
    const result = await compact(messages, {
      contextWindowTokens: 1_500,
      keepRecentRounds: 1,
      summarizer: async (middle) => {
        summarized = [...middle]
        return 'SUMMARY TEXT'
      },
    })
    expect(summarized.length).toBeGreaterThan(0)
    expect(result.summary).toBe('SUMMARY TEXT')
    const text = JSON.stringify(result.messages)
    expect(text).toContain('SUMMARY TEXT')
    expect(text).toContain('ORIGINAL REQUEST')
    expect(text).toContain('<environment>')
    expect(result.droppedRounds).toBeGreaterThan(0)
    expect(result.afterTokens).toBeLessThan(result.beforeTokens)
  })

  it('摘要器返回空串时回落规则折叠：不丢中段、不留空 continuation', async () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'ORIGINAL REQUEST' },
      ...Array.from({ length: 8 }, (_, i): ModelMessage => ({
        role: i % 2 === 0 ? 'assistant' : 'tool',
        ...(i % 2 === 1 ? { toolCallId: `c${i}` } : {}),
        content: bigText(2_500),
      })),
      { role: 'assistant', content: 'final' },
    ]
    const result = await compact(messages, {
      contextWindowTokens: 1_500,
      keepRecentRounds: 1,
      summarizer: async () => '   ',
    })
    expect(result.summary).toBeUndefined()
    expect(result.droppedRounds).toBe(0)
    expect(JSON.stringify(result.messages)).not.toContain('<context-compacted>')
    // 折叠仍然发生：中段没有被整段删掉
    expect(JSON.stringify(result.messages)).toContain('[folded')
  })

  it('摘要器抛错时由调用方决定降级；compact 本身不吞异常、也不丢历史', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'REQUEST' },
      ...Array.from({ length: 6 }, (_, i): ModelMessage => ({
        role: i % 2 === 0 ? ('assistant' as const) : ('tool' as const),
        ...(i % 2 === 1 ? { toolCallId: `c${i}` } : {}),
        content: bigText(2_000),
      })),
    ]
    await expect(
      compact(messages, {
        contextWindowTokens: 1_000,
        keepRecentRounds: 1,
        summarizer: async () => {
          throw new Error('boom')
        },
      }),
    ).rejects.toThrow('boom')
  })

  it('没有摘要器时只做规则式压缩，绝不自己编造内容', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'REQUEST' },
      ...Array.from({ length: 6 }, (_, i): ModelMessage => ({
        role: i % 2 === 0 ? ('assistant' as const) : ('tool' as const),
        ...(i % 2 === 1 ? { toolCallId: `c${i}` } : {}),
        content: bigText(2_000),
      })),
    ]
    const result = await compact(messages, { contextWindowTokens: 1_000, keepRecentRounds: 1 })
    expect(result.summary).toBeUndefined()
    expect(result.messages.length).toBeLessThanOrEqual(messages.length)
  })

  it('dedupeMessages 去掉完全相同的连续消息', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'same' },
      { role: 'user', content: 'same' },
      { role: 'user', content: 'different' },
    ]
    const deduped = dedupeMessages(messages)
    expect(deduped).toHaveLength(2)
    expect(deduped[1]!.content).toBe('different')
  })

  it('estimateMessagesTokens 对内容块消息也能估算', () => {
    const tokens = estimateMessagesTokens([
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ])
    expect(tokens).toBeGreaterThan(0)
  })

  it('overheadTokens 计入总占用：工具 schema 能把小消息推过压缩阈值', () => {
    const messages: ModelMessage[] = [{ role: 'user', content: 'a'.repeat(360) }] // 约 100 token
    expect(shouldCompact(messages, { contextWindowTokens: 1_000, threshold: 0.15 })).toBe(false)
    expect(
      shouldCompact(messages, {
        contextWindowTokens: 1_000,
        threshold: 0.15,
        overheadTokens: 100,
      }),
    ).toBe(true)
  })

  it('calibrationFactor 放大估算：用来匹配供应商返回的 usage 口径', async () => {
    const messages: ModelMessage[] = [{ role: 'user', content: 'a'.repeat(360) }] // 约 100 token
    const options = { contextWindowTokens: 1_000, threshold: 0.15, calibrationFactor: 1.6 }
    expect(shouldCompact(messages, options)).toBe(true)
    const result = await compact(messages, options)
    expect(result.beforeTokens).toBe(160)
    expect(result.afterTokens).toBe(160)
  })

  it('CompactionOptions 可注入自定义 tokenizer，压缩判断改用它的计数', () => {
    const messages: ModelMessage[] = [{ role: 'user', content: 'abcd' }]
    const tenX = { id: 'tenx', count: (text: string): number => text.length * 10 }
    // 启发式估算 4 字符约 2 token，未超 25；注入后 40 token，超 25。
    expect(shouldCompact(messages, { contextWindowTokens: 50, threshold: 0.5 })).toBe(false)
    expect(
      shouldCompact(messages, { contextWindowTokens: 50, threshold: 0.5, tokenizer: tenX }),
    ).toBe(true)
  })
})

describe('context/rules: 真实仓库文件', () => {
  it('能读子目录专用的规则（就近覆盖的落点）', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('AGENTS.md', 'root')
      await fs.mkdir(path.join(ws.root, 'packages', 'app'), { recursive: true })
      await ws.write('packages/app/AGENTS.md', 'app-specific')
      const bundle = await bundleRules(ws.root, ws.abs('packages/app'))
      expect(bundle.combined).toContain('root')
      expect(bundle.combined).toContain('app-specific')
    } finally {
      await ws.cleanup()
    }
  })
})
