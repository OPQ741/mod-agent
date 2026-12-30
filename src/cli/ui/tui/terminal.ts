/**
 * Ink 两种 TUI 模式（全屏 / 滚动历史）共用的终端适配。
 */

import { Writable } from 'node:stream'
import type { CliIo } from '../../io'
import { isRecord } from '../../../shared/guards'

/** 把 Ink 的输出重定向到 `CliIo.out`，并让 Ink 读取实时终端尺寸。 */
export class TerminalOutput extends Writable {
  readonly isTTY = true

  constructor(
    private readonly base: CliIo,
    private readonly size: () => { columns: number; rows: number },
  ) {
    super()
  }

  get columns(): number {
    return this.size().columns
  }

  get rows(): number {
    return this.size().rows
  }

  override _write(
    chunk: string | Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.base.out(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    callback()
  }
}

/** 支持 raw 模式的输入流（真实 TTY 或测试注入的假流）。 */
export function supportsRawMode(stream: unknown): boolean {
  return isRecord(stream) && stream['isTTY'] === true && typeof stream['setRawMode'] === 'function'
}
