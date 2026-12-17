/**
 * PathGuard 的补强用例：覆盖「逃逸手段被挡住」里之前没有真实验证的分支。
 *
 * 已有的 policy.test.ts 里符号链接场景在无特权 Windows 上会直接 return（假绿跳过），
 * 这里改用跨平台的目录链接（Windows junction / POSIX dir symlink）与 fail-closed 错误注入：
 * - 目录链接指向区外：写路径解析到区外后按“越界”拒绝（不经独立 symlinkEscape 分支）
 * - 悬空链接指向区外：不能顺着链接在区外落地文件
 * - respectGitignore / bypass-immune：写入同样拦截
 * - realpath 的 EACCES、找不到存在的祖先、cwd 非 ENOENT 错误：一律 fail-closed
 */

import { promises as fsPromises } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { PathGuard, matchSimpleIgnore } from '../../src/policy/pathguard'
import { AppError } from '../../src/shared/errors'
import { createTempWorkspace } from '../helpers'

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

async function linkDir(target: string, linkPath: string): Promise<void> {
  await fsPromises.symlink(target, linkPath, LINK_TYPE)
}

function errno(code: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: injected for test`), { code })
}

describe('policy/pathguard 补强：逃逸与 fail-closed', () => {
  it('穿过指向工作区外的目录链接写文件：解析到区外被拒绝，且区外不落文件', async () => {
    const ws = await createTempWorkspace()
    const outside = await createTempWorkspace('mod-outside-')
    try {
      await outside.write('dir/.keep', '')
      await linkDir(outside.abs('dir'), ws.abs('escape'))

      const guard = new PathGuard({ workspaceRoot: ws.root })
      const resolved = await guard.resolve(ws.abs('escape/new.txt'))
      expect(resolved.insideWorkspace).toBe(false)
      // realpath 落到区外：判定依据是解析结果而不是字面路径
      expect(resolved.real).not.toContain(ws.root)

      await expect(guard.assertWritable(ws.abs('escape/new.txt'))).rejects.toThrow(
        /outside the workspace/,
      )
      await expect(guard.assertReadable(ws.abs('escape/new.txt'))).rejects.toThrow(
        /outside the workspace/,
      )
    } finally {
      await ws.cleanup()
      await outside.cleanup()
    }
  })

  it('悬空链接指向工作区外：写入不能沿链接在区外创建目标', async () => {
    const ws = await createTempWorkspace()
    const outside = await createTempWorkspace('mod-outside-')
    try {
      const target = outside.abs('not-yet-created')
      await linkDir(target, ws.abs('dangling'))

      const guard = new PathGuard({ workspaceRoot: ws.root })
      await expect(guard.assertWritable(ws.abs('dangling'))).rejects.toThrow(
        /outside the workspace/,
      )
      // 拦截必须发生在落盘之前：区外的目标仍然不存在
      expect(await outside.exists('not-yet-created')).toBe(false)
    } finally {
      await ws.cleanup()
      await outside.cleanup()
    }
  })

  it('respectGitignore 对写入同样生效', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({
        workspaceRoot: ws.root,
        respectGitignore: true,
        gitignorePatterns: ['dist/'],
      })
      await ws.write('dist/bundle.js', 'x')
      await expect(guard.assertWritable(ws.abs('dist/bundle.js'))).rejects.toThrow(
        /respectGitignore/,
      )
    } finally {
      await ws.cleanup()
    }
  })

  it('bypass-immune 凭据类路径：读和写都拒绝，哪怕就在工作区内', async () => {
    const ws = await createTempWorkspace()
    try {
      await ws.write('.env', 'SECRET=1')
      const guard = new PathGuard({ workspaceRoot: ws.root })
      await expect(guard.assertReadable(ws.abs('.env'))).rejects.toThrow(/credential-like path/)
      await expect(guard.assertWritable(ws.abs('.env'))).rejects.toThrow(/credential-like path/)
    } finally {
      await ws.cleanup()
    }
  })

  it('realpath 遇到 EACCES 等非 ENOENT 错误时 fail-closed，而不是当作"文件不存在"', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      const spy = vi.spyOn(fsPromises, 'realpath')
      const assertViolation = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
        const err: unknown = await promise.then(
          () => undefined,
          (e: unknown) => e,
        )
        expect(err).toBeInstanceOf(AppError)
        expect((err as AppError).code).toBe('PATH_POLICY_VIOLATION')
        expect((err as AppError).message).toMatch(pattern)
      }
      // 第一处：目标本身的 realpath 报 EACCES
      spy.mockRejectedValueOnce(errno('EACCES'))
      await assertViolation(guard.resolve(ws.abs('secret.txt')), /Cannot resolve path \(EACCES\)/)
      // 第二处：目标 ENOENT，但祖先目录的 realpath 报 EACCES
      spy.mockReset()
      spy.mockRejectedValueOnce(errno('ENOENT')).mockRejectedValueOnce(errno('EACCES'))
      await assertViolation(
        guard.resolve(ws.abs('missing/deep/file.txt')),
        /Cannot resolve ancestor directory \(EACCES\)/,
      )
    } finally {
      await ws.cleanup()
    }
  })

  it('一直找不到存在的祖先目录时拒绝，而不是回落成 lexical 路径', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      vi.spyOn(fsPromises, 'realpath').mockRejectedValue(errno('ENOENT'))
      await expect(guard.resolve(ws.abs('missing/deep/file.txt'))).rejects.toThrow(
        /No existing ancestor directory/,
      )
    } finally {
      await ws.cleanup()
    }
  })

  it('assertCwd：不存在的目录按 lexical 判定，非 ENOENT 解析错误 fail-closed', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      // 不存在但确实在工作区内的目录：命令自己会失败，这里不误伤
      expect(guard.assertCwd(ws.abs('not-created-yet'))).toBe(ws.abs('not-created-yet'))
      // NUL 字符让 realpathSync 抛非 ENOENT 错误（各平台一致）
      expect(() => guard.assertCwd(path.join(ws.root, 'bad\0cwd'))).toThrow(
        /Cannot resolve command cwd/,
      )
    } finally {
      await ws.cleanup()
    }
  })

  it('isInside 对工作区内外给出正确布尔值', async () => {
    const ws = await createTempWorkspace()
    try {
      const guard = new PathGuard({ workspaceRoot: ws.root })
      expect(guard.isInside(ws.abs('src/a.ts'))).toBe(true)
      expect(guard.isInside(path.resolve(ws.root, '..'))).toBe(false)
    } finally {
      await ws.cleanup()
    }
  })

  it('matchSimpleIgnore：含斜杠的路径模式按等值 / 前缀 / 中间段匹配', () => {
    expect(matchSimpleIgnore('build/out', 'build/out')).toBe(true)
    expect(matchSimpleIgnore('build/out/a.js', 'build/out')).toBe(true)
    expect(matchSimpleIgnore('src/build/out/a.js', '**/build/out')).toBe(true)
    expect(matchSimpleIgnore('src/build/outsider/a.js', 'build/out')).toBe(false)
    expect(matchSimpleIgnore('a.log', '')).toBe(false)
  })
})
