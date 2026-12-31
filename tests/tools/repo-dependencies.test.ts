/**
 * `repo.dependencies`：包依赖静态分析。
 *
 * 覆盖：声明面 / 使用面对比（used / unused / missing）、内置模块与路径别名排除、
 * 自引用排除、错误路径与截断语义。
 */

import { describe, expect, it } from 'vitest'

import {
  createRepoDependenciesTool,
  extractImportSpecifiers,
  toPackageName,
} from '../../src/tools/builtin/dependencies'
import { createTempWorkspace, makePathGuard } from '../helpers'

type DependencyEntry = {
  name: string
  section: string | null
  importers: number
  files: string[]
  version?: string
}

interface DependencyReport {
  root: string
  package: { name?: string; version?: string; packageManager?: string }
  counts: {
    sourceFilesScanned: number
    filesTruncated: boolean
    declared: number
    used: number
    missing: number
  }
  declared: Record<string, string[]>
  used: DependencyEntry[]
  unused: Record<string, string[]>
  missing: DependencyEntry[]
  truncated: boolean
  note: string
}

describe('repo.dependencies · 说明符归并', () => {
  it('toPackageName 处理 scope、子路径与排除项', () => {
    expect(toPackageName('react')).toBe('react')
    expect(toPackageName('@scope/pkg/sub/path')).toBe('@scope/pkg')
    expect(toPackageName('@types/node')).toBe('@types/node')
    expect(toPackageName('node:fs')).toBeUndefined()
    expect(toPackageName('fs')).toBeUndefined()
    expect(toPackageName('./local')).toBeUndefined()
    expect(toPackageName('../up')).toBeUndefined()
    expect(toPackageName('/abs')).toBeUndefined()
    expect(toPackageName('@/utils')).toBeUndefined()
    expect(toPackageName('~/foo')).toBeUndefined()
    expect(toPackageName('#internal')).toBeUndefined()
    expect(toPackageName('')).toBeUndefined()
    // 带子路径的内置模块：说明符本身不在内置表里，归并出的包名 'fs' 在
    expect(toPackageName('fs/promises')).toBeUndefined()
    expect(toPackageName('node:fs/promises')).toBeUndefined()
  })

  it('extractImportSpecifiers 覆盖静态导入、副作用导入、动态 import 与 require', () => {
    const text = [
      "import React from 'react'",
      "import { a } from '@scope/pkg/sub'",
      "import 'side-effect'",
      "const mod = await import('dyn-pkg')",
      "const legacy = require('req-pkg')",
      "export { x } from './local'",
    ].join('\n')
    expect(extractImportSpecifiers(text)).toEqual([
      'react',
      '@scope/pkg/sub',
      './local',
      'dyn-pkg',
      'req-pkg',
      'side-effect',
    ])
  })
})

describe('repo.dependencies · 报告生成', () => {
  it('对比 package.json 与源码导入，给出 used / unused / missing', async () => {
    const ws = await createTempWorkspace('mod-deps-')
    try {
      await ws.write(
        'package.json',
        JSON.stringify({
          name: 'demo',
          version: '1.0.0',
          packageManager: 'pnpm@9.0.0',
          dependencies: { react: '^18.0.0', lodash: '^4.0.0', 'unused-prod': '^1.0.0' },
          devDependencies: { typescript: '^5.0.0', vitest: '^2.0.0' },
          peerDependencies: { react: '^18.0.0' },
        }),
      )
      await ws.write(
        'src/app.tsx',
        [
          "import React from 'react'",
          "import { format } from 'lodash/format'",
          "import path from 'node:path'",
          "import { readFile } from 'fs'",
          "import { local } from './local'",
          "import { alias } from '@/utils'",
          "import type { X } from 'types-only-pkg'",
          "import 'side-effect-pkg'",
          "export const load = () => import('dyn-pkg')",
          "const raw = require('req-pkg')",
          'export { React, path, readFile, local, raw }',
        ].join('\n'),
      )
      await ws.write(
        'src/other.ts',
        "import { format } from 'lodash'\nimport { self } from 'demo/sub'\nexport const value = format(self)\n",
      )

      const tool = createRepoDependenciesTool({
        pathGuard: makePathGuard(ws),
        excludeDirs: [],
      })
      const input = tool.inputSchema.parse({ path: ws.root })
      const report = (await tool.execute(input, {} as never)) as DependencyReport

      expect(report.root).toBe(ws.root)
      expect(report.package).toEqual({
        name: 'demo',
        version: '1.0.0',
        packageManager: 'pnpm@9.0.0',
      })
      expect(report.counts.sourceFilesScanned).toBe(2)
      expect(report.counts.filesTruncated).toBe(false)
      expect(report.counts.declared).toBe(5)
      expect(report.counts.used).toBe(2)
      expect(report.counts.missing).toBe(4)

      const used = Object.fromEntries(report.used.map((entry) => [entry.name, entry]))
      expect(used['lodash']).toMatchObject({
        section: 'dependencies',
        importers: 2,
        version: '^4.0.0',
      })
      expect(used['lodash']?.files).toEqual(['src/app.tsx', 'src/other.ts'])
      expect(used['react']).toMatchObject({ section: 'dependencies', importers: 1 })

      expect(report.missing.map((entry) => entry.name).sort()).toEqual([
        'dyn-pkg',
        'req-pkg',
        'side-effect-pkg',
        'types-only-pkg',
      ])
      // '@' 开头的包名与缺省 section=null 的语义
      expect(report.missing.every((entry) => entry.section === null)).toBe(true)

      expect(report.unused.dependencies).toEqual(['unused-prod'])
      expect(report.unused.devDependencies).toEqual(['typescript', 'vitest'])
      // react 在 peerDependencies 里也声明了，但已被导入，不算 unused
      expect(report.unused.peerDependencies).toEqual([])
      expect(report.unused.optionalDependencies).toEqual([])
      // 内置模块、相对路径、路径别名、自引用都不进 missing
      const missingNames = report.missing.map((entry) => entry.name)
      for (const excluded of ['node:path', 'fs', './local', '@/utils', 'demo/sub']) {
        expect(missingNames).not.toContain(excluded)
      }
      expect(report.truncated).toBe(false)
      expect(report.note).toContain('devDependencies')
    } finally {
      await ws.cleanup()
    }
  })

  it('limit 只截断输出条目，counts 仍报告总数并置 truncated', async () => {
    const ws = await createTempWorkspace('mod-deps-')
    try {
      await ws.write('package.json', JSON.stringify({ name: 'demo', dependencies: {} }))
      await ws.write('src/a.ts', "import 'pkg-a'\nimport 'pkg-b'\nimport 'pkg-c'\nimport 'pkg-d'\n")
      const tool = createRepoDependenciesTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const report = (await tool.execute(
        tool.inputSchema.parse({}),
        {} as never,
      )) as DependencyReport
      // 省略 path 默认工作区根；4 个 missing 按名字排序
      expect(report.missing.map((entry) => entry.name)).toEqual([
        'pkg-a',
        'pkg-b',
        'pkg-c',
        'pkg-d',
      ])

      const limited = (await tool.execute(
        tool.inputSchema.parse({ limit: 2 }),
        {} as never,
      )) as DependencyReport
      expect(limited.missing).toHaveLength(2)
      expect(limited.counts.missing).toBe(4)
      expect(limited.truncated).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it('maxFiles 达到上限时停止扫描并标记截断', async () => {
    const ws = await createTempWorkspace('mod-deps-')
    try {
      await ws.write(
        'package.json',
        JSON.stringify({ name: 'demo', dependencies: { pkg: '1.0.0' } }),
      )
      await ws.write('src/a.ts', "import 'pkg'\n")
      await ws.write('src/b.ts', "import 'pkg'\n")
      const tool = createRepoDependenciesTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      const report = (await tool.execute(
        tool.inputSchema.parse({ maxFiles: 1 }),
        {} as never,
      )) as DependencyReport
      expect(report.counts.sourceFilesScanned).toBe(1)
      expect(report.counts.filesTruncated).toBe(true)
      expect(report.truncated).toBe(true)
    } finally {
      await ws.cleanup()
    }
  })

  it('package.json 顶层不是对象时明确报错；版本号非字符串的依赖按未声明处理', async () => {
    const ws = await createTempWorkspace('mod-deps-')
    try {
      const tool = createRepoDependenciesTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      await ws.write('package.json', '[]')
      const error = await tool.execute(tool.inputSchema.parse({ path: ws.root }), {} as never).then(
        () => undefined,
        (err: unknown) => err as { code?: string; message?: string },
      )
      expect(error).toBeDefined()
      expect(error?.code).toBe('TOOL_FAILED')
      expect(error?.message).toContain('JSON object')

      await ws.write(
        'package.json',
        JSON.stringify({
          packageManager: 'pnpm@9.0.0',
          dependencies: { malformed: 123 },
          devDependencies: null,
        }),
      )
      await ws.write('src/a.ts', "import 'malformed'\n")
      const report = (await tool.execute(
        tool.inputSchema.parse({ path: ws.root }),
        {} as never,
      )) as DependencyReport

      // 没有 name / version 时 package 里不出现这两个字段，失败版本号的条目不算已声明
      expect(report.package).toEqual({ packageManager: 'pnpm@9.0.0' })
      expect(report.declared.dependencies).toEqual([])
      expect(report.missing.map((entry) => entry.name)).toEqual(['malformed'])
      expect(report.missing[0]).toMatchObject({ section: null })
      expect(report.missing[0]?.version).toBeUndefined()
    } finally {
      await ws.cleanup()
    }
  })

  it('跳过默认排除目录、隐藏目录、自定义 excludeDirs、非源码与超大文件', async () => {
    const ws = await createTempWorkspace('mod-deps-')
    try {
      await ws.write('package.json', JSON.stringify({ name: 'demo' }))
      await ws.write('node_modules/pkg/index.ts', "import 'from-node-modules'\n")
      await ws.write('.hidden/a.ts', "import 'from-hidden'\n")
      await ws.write('dist/a.ts', "import 'from-dist'\n")
      await ws.write('generated/a.ts', "import 'from-generated'\n")
      await ws.write('src/readme.md', "import 'from-markdown'\n")
      await ws.write('src/big.ts', `import 'from-big'\n${'x'.repeat(600 * 1024)}`)
      await ws.write('src/ok.ts', "import 'kept-pkg'\n")

      const tool = createRepoDependenciesTool({
        pathGuard: makePathGuard(ws),
        excludeDirs: ['generated'],
      })
      const report = (await tool.execute(
        tool.inputSchema.parse({ path: ws.root }),
        {} as never,
      )) as DependencyReport

      expect(report.counts.sourceFilesScanned).toBe(1)
      expect(report.missing.map((entry) => entry.name)).toEqual(['kept-pkg'])
      expect(report.truncated).toBe(false)
      // 省略 path 时 policyPaths 默认指向工作区根
      expect(tool.policyPaths?.(tool.inputSchema.parse({}))).toEqual([ws.root])
      expect(tool.policyPaths?.(tool.inputSchema.parse({ path: ws.root }))).toEqual([ws.root])
    } finally {
      await ws.cleanup()
    }
  })

  it('缺 package.json / 非法 JSON / 非目录 / 工作区外路径都有明确错误', async () => {
    const ws = await createTempWorkspace('mod-deps-')
    try {
      const tool = createRepoDependenciesTool({ pathGuard: makePathGuard(ws), excludeDirs: [] })
      await expect(
        tool.execute(tool.inputSchema.parse({ path: ws.root }), {} as never),
      ).rejects.toMatchObject({ code: 'TOOL_FAILED' })

      await ws.write('package.json', '{ not json')
      await expect(
        tool.execute(tool.inputSchema.parse({ path: ws.root }), {} as never),
      ).rejects.toMatchObject({ code: 'TOOL_FAILED' })

      await ws.write('package.json', JSON.stringify({ name: 'demo' }))
      const file = await ws.write('src/a.ts', 'export const a = 1\n')
      await expect(
        tool.execute(tool.inputSchema.parse({ path: file }), {} as never),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })

      await expect(
        tool.execute(tool.inputSchema.parse({ path: ws.abs('../outside') }), {} as never),
      ).rejects.toMatchObject({ code: 'PATH_POLICY_VIOLATION' })
    } finally {
      await ws.cleanup()
    }
  })
})
