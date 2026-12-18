/**
 * Repo Map 测试。
 *
 * 要钉死的不变量：
 * 1. **排序来自引用关系**——被 import 最多的文件排第一（这是"召回"的来源，不是装饰）；
 * 2. **别名按 tsconfig 解析**——包名 / `node:` 前缀不猜，避免错误依赖边；
 * 3. **增量**——第二次 refresh 不重读未变文件，改过的文件单独重读；
 * 4. **预算与确定性**——超出 token 预算就截断并明说，同样文件树产出逐字节一致的地图。
 */

import { describe, expect, it } from 'vitest'

import { RepoMapIndex } from '../../src/context/repo-map'
import { final } from '../../src/model/scripted'
import { collect, createTempWorkspace, createTestRuntime, type TempWorkspace } from '../helpers'
import type { ModelRequest } from '../../src/model/types'

async function seed(ws: TempWorkspace): Promise<void> {
  await ws.write(
    'src/core.ts',
    `export function coreFn() { return 1 }\nexport interface CoreOptions { a: string }\n`,
  )
  for (const name of ['a', 'b', 'c', 'd']) {
    await ws.write(
      `src/${name}.ts`,
      `import { coreFn } from "./core"\nimport fs from "node:fs"\nexport const ${name}Value = coreFn()\n`,
    )
  }
  await ws.write('src/entry.ts', `import { aValue } from "./a"\nimport { bValue } from "./b"\n`)
}

describe('context/repo-map: 引用图排序', () => {
  it('被 import 最多的文件排第一，且只输出导出签名', async () => {
    const ws = await createTempWorkspace('mod-repomap-')
    try {
      await seed(ws)
      const result = await new RepoMapIndex(ws.root).refresh({ minFiles: 1 })
      expect(result.text).toContain('<repo-map>')
      expect(result.text).toContain('</repo-map>')
      expect(result.ranked[0]?.path).toBe('src/core.ts')
      expect(result.text).toContain('src/core.ts: coreFn, CoreOptions')
      expect(result.text).not.toContain('return 1')
    } finally {
      await ws.cleanup()
    }
  })

  it('last 初始为 undefined，refresh 后指向最近一次结果', async () => {
    const ws = await createTempWorkspace('mod-repomap-')
    try {
      await seed(ws)
      const index = new RepoMapIndex(ws.root)
      expect(index.last).toBeUndefined()
      const result = await index.refresh({ minFiles: 1 })
      expect(index.last).toBe(result)
    } finally {
      await ws.cleanup()
    }
  })

  it('解析 tsconfig paths 别名，同时忽略包名与 node: 前缀', async () => {
    const ws = await createTempWorkspace('mod-repomap-')
    try {
      await ws.write('src/core.ts', `export const x = 1\n`)
      await ws.write('src/y.ts', `export const y = 1\n`)
      await ws.write(
        'tsconfig.base.json',
        JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
        }),
      )
      await ws.write('tsconfig.json', JSON.stringify({ extends: './tsconfig.base.json' }))
      await ws.write(
        'src/consumer.ts',
        `import { x } from "./core"\nimport fs from "node:fs"\nimport z from "zod"\nimport { y } from "@/y"\n`,
      )

      await ws.write('packages/app/src/util.ts', `export const util = 1\n`)
      await ws.write(
        'packages/app/tsconfig.json',
        JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
        }),
      )
      await ws.write(
        'packages/app/consumer.ts',
        `import { util } from "@app/util"\nexport const value = util\n`,
      )
      const index = new RepoMapIndex(ws.root)
      const result = await index.refresh({ minFiles: 1 })
      const consumer = result.files.find((file) => file.path === 'src/consumer.ts')
      const packageConsumer = result.files.find((file) => file.path === 'packages/app/consumer.ts')
      expect(consumer?.imports).toEqual(['src/core.ts', 'src/y.ts'])
      expect(packageConsumer?.imports).toEqual(['packages/app/src/util.ts'])
    } finally {
      await ws.cleanup()
    }
  })

  it('增量：未变文件复用缓存，改过的文件重读并更新符号', async () => {
    const ws = await createTempWorkspace('mod-repomap-')
    try {
      await seed(ws)
      const index = new RepoMapIndex(ws.root)
      const first = await index.refresh({ minFiles: 1 })
      expect(first.stats.reused).toBe(0)

      const second = await index.refresh({ minFiles: 1 })
      expect(second.stats.reused).toBe(first.stats.parsed)
      expect(second.stats.parsed).toBe(0)
      expect(second.text).toBe(first.text)

      await ws.write('src/core.ts', `export function renamedFn() { return 2 }\n`)
      const third = await index.refresh({ minFiles: 1 })
      expect(third.stats.parsed).toBe(1)
      expect(third.text).toContain('renamedFn')
      expect(third.text).not.toContain('coreFn')
    } finally {
      await ws.cleanup()
    }
  })

  it('token 预算：超出就截断并说明还有多少文件没展示', async () => {
    const ws = await createTempWorkspace('mod-repomap-')
    try {
      await seed(ws)
      const result = await new RepoMapIndex(ws.root).refresh({ minFiles: 1, maxTokens: 60 })
      expect(result.truncated).toBe(true)
      expect(result.text).toMatch(/\(\+\d+ more files not shown\)/u)
      expect(result.tokenEstimate).toBeLessThanOrEqual(80)
    } finally {
      await ws.cleanup()
    }
  })

  it('仓库太小不塞地图（默认阈值下返回空串）', async () => {
    const ws = await createTempWorkspace('mod-repomap-')
    try {
      await ws.write('a.ts', `export const a = 1\n`)
      const result = await new RepoMapIndex(ws.root).refresh()
      expect(result.text).toBe('')
      expect(result.ranked).toEqual([])
    } finally {
      await ws.cleanup()
    }
  })

  it('runtime 在任务启动时把地图放进上下文（模型真的看得到）', async () => {
    const ws = await createTempWorkspace('mod-repomap-runtime-')
    try {
      await ws.write('src/core.ts', `export function coreFn() { return 1 }\n`)
      for (let i = 0; i < 23; i += 1) {
        await ws.write(
          `src/m${i}.ts`,
          `import { coreFn } from "./core"\nexport const m${i} = coreFn()\n`,
        )
      }

      const requests: ModelRequest[] = []
      const runtime = await createTestRuntime({
        workspace: ws,
        script: [final('done')],
        onRequest: (request) => requests.push(request),
      })
      const taskId = await runtime.createTask({
        title: 'repo map',
        userRequest: '看看仓库里有哪些入口',
        mode: 'edit',
      })
      await collect(runtime.run(taskId))

      const contextBlocks = requests[0]?.messages.map((message) => message.content) ?? []
      const withMap = contextBlocks.find(
        (content): content is string =>
          typeof content === 'string' && content.includes('<repo-map>'),
      )
      expect(withMap).toBeDefined()
      expect(withMap).toContain('src/core.ts: coreFn')
    } finally {
      await ws.cleanup()
    }
  })
})
