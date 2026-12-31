import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'

import {
  collect,
  createTempWorkspace,
  createTestRuntime,
  settingsWith,
  type TempWorkspace,
} from '../helpers'
import { final, toolUse } from '../../src/model/scripted'
import { createSymbolIndexService } from '../../src/tools/builtin/symbols'

const workspaces: TempWorkspace[] = []

afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.cleanup()
})

describe('repo.symbols / repo.definition', () => {
  it('缓存过期后增量识别新增、修改和删除的源文件', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('src/first.ts', 'export function firstVersion(): void {}')
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 1,
    })

    const initial = await service.symbols({ query: 'firstVersion', limit: 10 })
    expect(initial.symbols).toHaveLength(1)

    await ws.write('src/first.ts', 'export function updatedVersion(): void {}')
    await ws.write('src/second.ts', 'export function secondFile(): void {}')
    await new Promise((resolve) => setTimeout(resolve, 5))

    const refreshed = await service.symbols({ query: 'Version', limit: 10 })
    expect(refreshed.symbols.map((symbol) => symbol.name)).toContain('updatedVersion')
    expect(refreshed.symbols.map((symbol) => symbol.name)).not.toContain('firstVersion')
    expect((await service.symbols({ query: 'secondFile', limit: 10 })).symbols).toHaveLength(1)

    await fs.rm(ws.abs('src/second.ts'))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect((await service.symbols({ query: 'secondFile', limit: 10 })).symbols).toHaveLength(0)
  })

  it('较早文件释放全局符号预算后，会继续索引后续文件', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    const declarations = Array.from(
      { length: 2_000 },
      (_, index) => `export function symbol${index}(): void {}`,
    ).join('\n')
    await ws.write('src/large.ts', declarations)
    await ws.write('src/later.ts', 'export function laterFileSymbol(): void {}')
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 1,
    })

    expect((await service.symbols({ query: 'laterFileSymbol', limit: 10 })).symbols).toHaveLength(0)

    await ws.write('src/large.ts', 'export function oneSymbol(): void {}')
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect((await service.symbols({ query: 'laterFileSymbol', limit: 10 })).symbols).toHaveLength(1)
  })

  it('符号搜索按精确 > 前缀 > 包含排序', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write(
      'src/order.ts',
      [
        'export function myMatchHandler(): void {}',
        'export function matchAllNames(): void {}',
        'export function match(): void {}',
      ].join('\n'),
    )
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 1,
    })

    const result = await service.symbols({ query: 'match', limit: 10 })
    expect(result.symbols.map((symbol) => symbol.name)).toEqual([
      'match',
      'matchAllNames',
      'myMatchHandler',
    ])
  })

  it('缓存有效期内的重复查询直接复用缓存，不重新扫描目录', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('src/a.ts', 'export function alpha(): void {}')
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 60_000,
    })

    expect((await service.symbols({ query: 'alpha', limit: 10 })).symbols).toHaveLength(1)
    await ws.write('src/b.ts', 'export function beta(): void {}')
    expect((await service.symbols({ query: 'beta', limit: 10 })).symbols).toHaveLength(0)
  })

  it('同一排序档位按文件路径稳定排序', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write('src/z.ts', 'export function sharedHandler(): void {}')
    await ws.write('src/a.ts', 'export function sharedOther(): void {}')
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 1,
    })

    const result = await service.symbols({ query: 'shared', limit: 10 })
    expect(result.symbols.map((symbol) => symbol.name)).toEqual(['sharedOther', 'sharedHandler'])
  })

  it('索引 type / enum 声明，跳过非标识符成员名与排除目录', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write(
      'src/kinds.ts',
      [
        'export type Alias = string',
        'export enum Color { Red }',
        'export default function (): void {}',
        'export class Box {',
        "  'quoted-key'(): void {}",
        '  value = 1',
        '}',
      ].join('\n'),
    )
    await ws.write('src/readme.md', 'not a source file')
    await ws.write('.git/hooks/pre-commit.ts', 'export function gitHook(): void {}')
    await ws.write('node_modules/pkg/index.ts', 'export function fromNodeModules(): void {}')
    await ws.write('generated/out.ts', 'export function fromGenerated(): void {}')
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: ['generated'],
      cacheTtlMs: 1,
    })

    expect(
      (await service.symbols({ query: 'Alias', kind: 'type', limit: 10 })).symbols.map(
        (symbol) => symbol.name,
      ),
    ).toEqual(['Alias'])
    expect(
      (await service.symbols({ query: 'Color', kind: 'enum', limit: 10 })).symbols.map(
        (symbol) => symbol.name,
      ),
    ).toEqual(['Color'])
    for (const skipped of ['quoted-key', 'gitHook', 'fromNodeModules', 'fromGenerated']) {
      expect((await service.symbols({ query: skipped, limit: 10 })).symbols).toEqual([])
    }
  })

  it('前一个文件刚好用满全局符号预算后，后续文件不再索引', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    const declarations = (prefix: string) =>
      Array.from(
        { length: 1_000 },
        (_, index) => `export function ${prefix}${index}(): void {}`,
      ).join('\n')
    await ws.write('src/a.ts', declarations('a'))
    await ws.write('src/b.ts', declarations('b'))
    await ws.write('src/c.ts', 'export function laterSymbol(): void {}')
    const service = createSymbolIndexService({
      workspaceRoot: ws.root,
      pathGuard: {} as never,
      excludeDirs: [],
      cacheTtlMs: 1,
    })

    expect((await service.symbols({ query: 'laterSymbol', limit: 10 })).symbols).toEqual([])
  })

  it('索引导出声明、类成员与变量，definition 能按 Class.method 定位', async () => {
    const ws = await createTempWorkspace()
    workspaces.push(ws)
    await ws.write(
      'src/user.ts',
      [
        'export interface User { id: string }',
        'export class Repo {',
        '  findUser(id: string): string { return id }',
        '  private cache = new Map<string, User>()',
        '}',
        'export function loadUser(id: string): User | undefined { return undefined }',
        'const internal = 1',
      ].join('\n'),
    )
    const runtime = await createTestRuntime({
      workspace: ws,
      settings: settingsWith({ mode: 'plan', permissionMode: 'bypassPermissions' }),
      script: [
        toolUse('repo.symbols', { query: 'User', kind: 'interface' }),
        toolUse('repo.definition', { symbol: 'Repo.findUser' }),
        final('symbols indexed'),
      ],
    })
    const taskId = await runtime.createTask({
      title: 'symbols',
      userRequest: 'index',
      mode: 'plan',
    })
    const { outcome } = await collect(runtime.run(taskId))
    expect(outcome.status).toBe('completed')

    const messages = JSON.stringify(await runtime.store.getMessages(taskId))
    expect(messages).toContain('qualifiedName')
    expect(messages).toContain('interface')
    expect(messages).toContain('Repo.findUser')
    expect(messages).toContain('user.ts')
    await runtime.close()
  })
})
