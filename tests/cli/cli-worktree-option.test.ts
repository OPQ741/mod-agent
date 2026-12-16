/**
 * 根命令 `--worktree / --no-worktree` 的注册行为。
 *
 * 回归点：这两条曾经写成一条 `--worktree / --no-worktree`，commander 只注册了正形式，
 * `mod --no-worktree` 会以 "unknown option" 退出。这里只走 `parseOptions()`，不触发
 * action，因此不需要真实的 IO / 配置。
 */

import { Command } from 'commander'
import { describe, expect, it } from 'vitest'

import { registerMainCommand } from '../../src/cli/commands/main'

function programWith(argv: string[]): Command {
  const program = new Command()
  // 只声明参数；action 依赖的 deps 不会在这里被读到。
  registerMainCommand(program, {} as never, '0.0.0-test')
  program.parseOptions(argv)
  return program
}

describe('cli/commands/main · --worktree', () => {
  it('不传参时保持 undefined，来源也不是 cli（交给配置决定）', () => {
    const program = programWith([])
    expect(program.opts().worktree).toBeUndefined()
    expect(program.getOptionValueSource('worktree')).toBeUndefined()
  })

  it('--worktree 解析为 true，来源是 cli', () => {
    const program = programWith(['--worktree'])
    expect(program.opts().worktree).toBe(true)
    expect(program.getOptionValueSource('worktree')).toBe('cli')
  })

  it('--no-worktree 解析为 false，来源是 cli（不会报 unknown option）', () => {
    const program = programWith(['--no-worktree'])
    expect(program.opts().worktree).toBe(false)
    expect(program.getOptionValueSource('worktree')).toBe('cli')
  })
})
