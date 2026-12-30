import { PassThrough } from 'node:stream'

/**
 * 供 Ink `useInput` 使用的假 TTY 输入流。
 *
 * `PassThrough` 同时是 Readable 与 Writable：往流里 `write()` 序列就等价于终端收到按键，
 * Ink 通过 `readable` + `read()` 取到这些数据。补上 `isTTY` 与 `setRawMode` 让 Ink 认为
 * 它支持 raw 模式，从而启用 `useInput`（不需要真的切换终端属性）。
 */
export class FakeStdin extends PassThrough {
  readonly isTTY = true
  rawMode = false

  setRawMode(enabled: boolean): this {
    this.rawMode = enabled
    return this
  }
}

export function createFakeStdin(): FakeStdin {
  return new FakeStdin()
}

/** 等待一小段时间，让 Ink 的节流重绘 / 输入解析把上一批写入消化掉。 */
export function delay(ms = 40): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
