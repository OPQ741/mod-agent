/**
 * 大结果的落盘与登记（从 `loop.ts` 搬出，纯搬移、行为不变）。
 *
 * 这是 `runtime/` 里**唯一**直接碰文件系统写的地方。之所以单独成模块而不是留在
 * `loop.ts`：等以后接上注入式 workspace I/O（`WorkspaceIo`），只需要替换这一个文件，
 * 主循环不必再改。边界规则的单列例外也只针对这个文件。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { sha256 } from '../../shared/hash.js'
import type { LoopDeps } from './index.js'

/**
 * 产物落盘并登记到 store。
 *
 * 用内容摘要做文件名，同一份内容重复落盘只会覆盖同一个文件，不会堆积副本。
 */
export async function persistArtifact(
  deps: LoopDeps,
  taskId: string,
  content: string,
  kind: string,
): Promise<{ uri: string; sha256: string }> {
  const digest = sha256(content)
  const dir = path.join(deps.pathGuard.root, '.mod', 'artifacts')
  await fs.mkdir(dir, { recursive: true })
  const uri = path.join(dir, `${kind}-${digest.slice(0, 12)}.txt`)
  await fs.writeFile(uri, content, 'utf8')
  await deps.store.createArtifact({
    id: `art_${digest.slice(0, 12)}`,
    taskId,
    kind,
    uri,
    sha256: digest,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    createdAt: new Date().toISOString(),
  })
  return { uri, sha256: digest }
}
