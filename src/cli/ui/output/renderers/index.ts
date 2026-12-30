/**
 * 按 `--output-format` 选择输出渲染器。
 *
 * `session.ts` 只调用这里的工厂，不再自己按格式写 if/else。
 */

import type { TaskMode } from '../../../../shared/contracts'
import type { CliIo } from '../../../io'
import { createJsonRenderer } from './json-renderer'
import { createStreamJsonRenderer } from './stream-json-renderer'
import { createTextRenderer } from './text-renderer'
import type { OutputFormat, OutputRenderer } from './types'

export type { OutputFormat, OutputRenderer } from './types'

export interface RendererOptions {
  /** 仅 text 行式投影使用；决定 plan 项通道与后续词表口径。 */
  mode?: TaskMode
  verbose?: boolean
}

export function createRenderer(
  format: OutputFormat,
  io: CliIo,
  options: RendererOptions = {},
): OutputRenderer {
  switch (format) {
    case 'text':
      return createTextRenderer(io, options)
    case 'json':
      return createJsonRenderer(io)
    case 'stream-json':
      return createStreamJsonRenderer(io)
  }
}
