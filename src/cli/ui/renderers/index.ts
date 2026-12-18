/**
 * 按 `--output-format` 选择输出渲染器。
 *
 * `session.ts` 只调用这里的工厂，不再自己按格式写 if/else。
 */

import type { CliIo } from '../../io'
import { createJsonRenderer } from './json-renderer'
import { createStreamJsonRenderer } from './stream-json-renderer'
import { createTextRenderer } from './text-renderer'
import type { OutputFormat, OutputRenderer } from './types'

export type { OutputFormat, OutputRenderer } from './types'

export function createRenderer(format: OutputFormat, io: CliIo): OutputRenderer {
  switch (format) {
    case 'text':
      return createTextRenderer(io)
    case 'json':
      return createJsonRenderer(io)
    case 'stream-json':
      return createStreamJsonRenderer(io)
  }
}
