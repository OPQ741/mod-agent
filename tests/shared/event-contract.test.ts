/**
 * 事件契约守卫。
 *
 * `TASK_EVENT_TYPES` 是类型定义，但契约有两个方向，任何一个方向松了都会骗人：
 *
 * - **定义了却没人发**：文档与 CLI 渲染都以为这个事件存在，实际事件表里永远看不到；
 * - **发了却没定义**：`approval.expired` 曾经就这样漏在类型定义之外，
 *   消费者按枚举写 switch 时永远走不到这条分支，而它确实会写进事件表。
 *
 * 这条测试扫描 `src/` 里的真实发事件调用点（`sink.emit` / `sink.reserve` / `reserveMany` 条目 /
 * `runtime.appendEvent`），两个方向都对一遍。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { TASK_EVENT_TYPES } from '../../src/shared/contracts'

const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

async function collectSources(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await collectSources(full)))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

/** 扫描源码里所有"真的发了"的事件类型。 */
async function collectEmittedTypes(): Promise<Set<string>> {
  const sources = await collectSources(SRC_DIR)
  const emitted = new Set<string>()
  // 单引号是 Prettier 的默认风格，但字符串里带单引号时仍会出现双引号，两种都要认
  const patterns = [
    /\.emit\(\s*["']([a-z][a-z0-9_]*\.[a-z0-9_]+)["']/g,
    // appendEvent(taskId, "task.cancelled", …)
    /appendEvent\(\s*[^,\n]+,\s*["']([a-z][a-z0-9_]*\.[a-z0-9_]+)["']/g,
    // sink.reserve("task.status_changed", …)
    /\.reserve\(\s*["']([a-z][a-z0-9_]*\.[a-z0-9_]+)["']/g,
    // reserveMany([{ type: "task.created", payload: … }]) —— 与状态迁移同事务的多事件
    /\{\s*type:\s*["']([a-z][a-z0-9_]*\.[a-z0-9_]+)["']/g,
  ]
  for (const file of sources) {
    const text = await fs.readFile(file, 'utf8')
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (match[1]) emitted.add(match[1])
      }
    }
  }
  return emitted
}

describe('事件契约', () => {
  it('TASK_EVENT_TYPES 里的每个类型都至少有一个真实发送点', async () => {
    const emitted = await collectEmittedTypes()
    const missing = TASK_EVENT_TYPES.filter((type) => !emitted.has(type))
    expect(missing, `这些事件类型只有定义，没有任何发送点：${missing.join(', ')}`).toEqual([])
  })

  it('源码里发出的事件类型都必须在 TASK_EVENT_TYPES 里声明', async () => {
    const emitted = await collectEmittedTypes()
    const declared = new Set<string>(TASK_EVENT_TYPES)
    const undeclared = [...emitted].filter((type) => !declared.has(type)).sort()
    expect(
      undeclared,
      `这些事件真的会写入事件表，却不在 TASK_EVENT_TYPES 里：${undeclared.join(', ')}`,
    ).toEqual([])
  })
})
