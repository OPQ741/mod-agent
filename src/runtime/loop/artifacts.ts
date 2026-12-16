/**
 * 大结果的落盘与登记。
 *
 * 这是 `runtime/` 里唯一直接写文件系统的地方。以后接注入式 workspace I/O
 * （`WorkspaceIo`）时只需替换这个文件，边界规则的例外也只针对它。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { sha256 } from '../../shared/hash'
import type { LoopDeps } from './index'

/** 产物落盘并登记到 store。文件名取内容摘要，同一内容重复落盘只覆盖同一个文件。 */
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
