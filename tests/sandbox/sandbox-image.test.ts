import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SANDBOX_IMAGE_DEFAULTS, selectSandboxImage } from '../../src/sandbox/image'
import { removeTempDir } from '../helpers'

let root: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'mod-agent-image-'))
})

afterEach(async () => {
  await removeTempDir(root)
})

const touch = async (rel: string): Promise<void> => {
  const target = path.join(root, rel)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, '', 'utf8')
}

describe('selectSandboxImage', () => {
  it('显式配置优先于任何探测', async () => {
    await touch('package.json')
    const choice = await selectSandboxImage({ workspaceRoot: root, configured: 'ubuntu:24.04' })
    expect(choice.image).toBe('ubuntu:24.04')
    expect(choice.reason).toMatch(/configured/)
  })

  it('只有 package.json 的项目用 alpine', async () => {
    await touch('package.json')
    const choice = await selectSandboxImage({ workspaceRoot: root })
    expect(choice.image).toBe(SANDBOX_IMAGE_DEFAULTS.nodeAlpine)
  })

  it('带 .node 原生扩展的 Node 项目换成 glibc 镜像', async () => {
    await touch('package.json')
    await touch('node_modules/better-sqlite3/build/Release/better_sqlite3.node')
    const choice = await selectSandboxImage({ workspaceRoot: root })
    expect(choice.image).toBe(SANDBOX_IMAGE_DEFAULTS.nodeGlibc)
    expect(choice.reason).toMatch(/native addon/)
  })

  it('Python / Go / Rust 项目分别换对应工具链镜像', async () => {
    await touch('pyproject.toml')
    expect((await selectSandboxImage({ workspaceRoot: root })).image).toBe('python:3.12-slim')

    await fs.rm(path.join(root, 'pyproject.toml'))
    await touch('go.mod')
    expect((await selectSandboxImage({ workspaceRoot: root })).image).toBe('golang:1.22-alpine')

    await fs.rm(path.join(root, 'go.mod'))
    await touch('Cargo.toml')
    expect((await selectSandboxImage({ workspaceRoot: root })).image).toBe('rust:1-alpine')
  })

  it('空仓库退回 Node 镜像并说明理由（而不是抛错）', async () => {
    const choice = await selectSandboxImage({ workspaceRoot: root })
    expect(choice.image).toBe(SANDBOX_IMAGE_DEFAULTS.nodeAlpine)
    expect(choice.reason).toMatch(/no project manifest/)
  })
})
