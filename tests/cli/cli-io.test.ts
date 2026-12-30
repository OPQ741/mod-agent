import { describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'

import { createProcessIo } from '../../src/cli/io'
import { stripAnsi } from '../../src/cli/ui/shared/text'

describe('createProcessIo 的关闭语义', () => {
  it('close() 会让等待中的 ask 立即返回 null，且之后不再重新打开输入', async () => {
    const input = new PassThrough()
    const io = createProcessIo({ input, isTty: true })

    const pending = io.ask('> ')
    io.close()

    await expect(pending).resolves.toBeNull()
    await expect(io.ask('> ')).resolves.toBeNull()
  })

  it('askSecret() 能接在普通 ask() 后面读取，两个 readline 不抢同一行', async () => {
    const input = new PassThrough() as PassThrough & {
      isTTY: boolean
      setRawMode: (mode: boolean) => void
    }
    input.isTTY = true
    input.setRawMode = () => undefined
    const output: string[] = []
    const io = createProcessIo({
      input,
      isTty: true,
      stdout: (text) => output.push(text),
    })

    const provider = io.ask('? provider ')
    input.write('1\n')
    await expect(provider).resolves.toBe('1')

    const secret = io.askSecret?.('? API Key ')
    expect(secret).toBeDefined()
    input.write('sk-next-secret\n')
    await expect(secret).resolves.toBe('sk-next-secret')

    expect(output.join('')).not.toContain('sk-next-secret')
  })
})

describe('createProcessIo 的交互菜单与原始按键', () => {
  function fakeTtyInput() {
    const input = new PassThrough() as PassThrough & {
      isTTY: boolean
      setRawMode: (mode: boolean) => void
    }
    input.isTTY = true
    const rawModes: boolean[] = []
    input.setRawMode = (mode: boolean) => rawModes.push(mode)
    return { input, rawModes }
  }

  it('select 支持上下键移动 + Enter 确认，并在结束后恢复 raw 模式', async () => {
    const { input, rawModes } = fakeTtyInput()
    const output: string[] = []
    const io = createProcessIo({
      input,
      isTty: true,
      terminal: true,
      stdout: (text) => output.push(text),
    })
    const pending = io.select?.(
      '请选择处理方式',
      [
        { value: '1', label: '允许本次' },
        { value: '2', label: '本会话放行' },
        { value: '3', label: '拒绝' },
      ],
      2,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    input.emit('keypress', '\x1b[A', { name: 'up', ctrl: false, meta: false, shift: false })
    input.emit('keypress', '\r', { name: 'return', ctrl: false, meta: false, shift: false })
    await expect(pending).resolves.toBe('2')
    expect(rawModes).toEqual([true, false])
    expect(stripAnsi(output.join(''))).toContain('已选择 2 本会话放行')
  })

  it('select 数字键直接确认；Esc 取消返回 null（fail-closed）', async () => {
    const { input } = fakeTtyInput()
    const io = createProcessIo({ input, isTty: true, terminal: true, stdout: () => {} })
    const first = io.select?.(
      '请选择',
      [
        { value: '1', label: '允许本次' },
        { value: '2', label: '本会话放行' },
        { value: '3', label: '拒绝' },
      ],
      2,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    input.emit('keypress', '1', { ctrl: false, meta: false, shift: false })
    await expect(first).resolves.toBe('1')

    const second = io.select?.(
      '请选择',
      [
        { value: '1', label: '允许本次' },
        { value: '3', label: '拒绝' },
      ],
      1,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    input.emit('keypress', '\x1b', { name: 'escape', ctrl: false, meta: false, shift: false })
    await expect(second).resolves.toBeNull()
  })

  it('captureKeys 接管键盘并在释放后停止接收', () => {
    const { input, rawModes } = fakeTtyInput()
    const io = createProcessIo({ input, isTty: true, terminal: true, stdout: () => {} })
    const keys: string[] = []
    const release = io.captureKeys?.((key) => keys.push(key.sequence))
    expect(release).toBeDefined()
    input.emit('keypress', 'a', { name: 'a', ctrl: false, meta: false, shift: false })
    input.emit('keypress', '\r', { name: 'return', ctrl: false, meta: false, shift: false })
    expect(keys).toEqual(['a', '\r'])
    expect(rawModes).toEqual([true])
    release?.()
    expect(rawModes).toEqual([true, false])
    input.emit('keypress', 'b', { name: 'b', ctrl: false, meta: false, shift: false })
    expect(keys).toEqual(['a', '\r'])
  })
})
