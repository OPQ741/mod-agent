/**
 * CLI 的 I/O 抽象。
 *
 * 两个目的：headless 的 stdout 必须是机器可读的干净输出（日志一律走 stderr），
 * 以及交互逻辑能在测试里换成假的输入流，便于自动化验证审批流程。
 */

import readline from 'node:readline'
import { Writable } from 'node:stream'
import type { TaskEvent } from '../shared/contracts'
import { isRecord } from '../shared/guards'

/** `isTTY` 不在 Node 的 stream 公开类型里，只能运行时探测。 */
function hasTty(stream: unknown): boolean {
  return isRecord(stream) && stream['isTTY'] === true
}

/** 一个可选项：`value` 是返回值，`label` 是展示文案。 */
export interface CliSelectOption {
  value: string
  label: string
}

/** 原始键盘事件里本层关心的字段。 */
export interface CapturedKey {
  sequence: string
  name?: string
  ctrl: boolean
  meta: boolean
  shift: boolean
}

export interface CliIo {
  readonly isTty: boolean
  /** stdout：headless 的机器可读输出专用。 */
  out(text: string): void
  /** stderr：人机提示、警告、日志。 */
  err(text: string): void
  /**
   * 可选背压写入：返回 false 表示底层流已饱和，调用方应等 `onOutputEvent` 的 `drain` 再继续。
   * 不提供时按“已接收”处理（内存 io 与测试替身），行式 writer 据此保持同步输出。
   */
  writeOut?(text: string): boolean
  writeErr?(text: string): boolean
  /**
   * 可选：订阅底层输出流的 `drain` / `error` / `close`；返回取消订阅函数。
   * 行式 writer 用它等待背压解除与 EPIPE 降级（规范 OUT-FLOW-3/4）。
   */
  onOutputEvent?(stream: CliOutputStream, event: CliOutputEvent, listener: () => void): () => void
  /** 可选结构化事件通道；全屏 TUI 用它维护消息 / 工具调用生命周期。 */
  event?(event: TaskEvent): void
  /**
   * 可选：写错误通道里由本层生成、已确认安全的彩色文本（TUI 用来保留 SGR）。
   * 不提供时调用方退回 `err`。
   */
  richErr?(text: string): void
  /**
   * 问一行。返回 null 表示输入已结束（Ctrl-D / 非交互 / 已关闭），
   * 与用户直接回车（空输入）要区分：前者退出循环。
   */
  ask(question: string): Promise<string | null>
  /**
   * 交互式单选菜单：上下键移动、Enter 确认；数字键按 value 直接确认。
   * 只有真实终端需要实现；返回 null 表示取消/输入结束（调用方按 fail-closed 处理）。
   */
  select?(
    question: string,
    options: readonly CliSelectOption[],
    defaultIndex?: number,
  ): Promise<string | null>
  /**
   * 临时接管原始键盘输入（运行中底部输入行用），返回释放函数。
   * 接管期间普通 `ask()` 应让出 readline，释放后由下一次 `ask()` 重建。
   */
  captureKeys?(onKey: (key: CapturedKey) => void): () => void
  /**
   * 问一行但不回显，用于粘贴 API Key 这类不能留在终端历史或截图里的输入。
   * 非 TTY 返回 null，调用方应给出非交互错误提示。
   */
  askSecret?(question: string): Promise<string | null>
  close(): void
}

export type CliOutputStream = 'stdout' | 'stderr'

export type CliOutputEvent = 'drain' | 'error' | 'close'

interface ProcessIoOptions {
  /** 返回值仅用于背压判定：严格等于 `false` 视为流已饱和；其余（void / 长度等）按已接收处理。 */
  stdout?: (text: string) => unknown
  stderr?: (text: string) => unknown
  input?: NodeJS.ReadableStream
  isTty?: boolean
  /** 是否让 readline 自己回显输入；默认跟随 stdout 是否真的终端。 */
  terminal?: boolean
}

export function createProcessIo(options: ProcessIoOptions = {}): CliIo {
  const writeOut = options.stdout ?? ((text: string) => process.stdout.write(text))
  const writeErr = options.stderr ?? ((text: string) => process.stderr.write(text))
  const input = options.input ?? process.stdin
  const isTty = options.isTty ?? hasTty(input)
  const terminal = options.terminal ?? hasTty(process.stdout)

  let rl: readline.Interface | undefined
  let secretRl: readline.Interface | undefined
  let closed = false
  /** 为 askSecret / select / captureKeys 临时关闭普通 readline 时，不把整个 IO 标记成已关闭。 */
  const reopeningForSecret = new Set<readline.Interface>()
  /** 当前 raw 键盘监听的清理函数；close() 与下一次接管前都会调用。 */
  let rawCleanup: (() => void) | undefined
  /** close() 时用来结束正在等待的 select。 */
  let rawAbort: (() => void) | undefined

  const ensureRl = (): readline.Interface => {
    if (!rl) {
      // 提示语也走 io.out，测试里能一并收集到。
      const output = new Writable({
        write(chunk, _encoding, callback) {
          writeOut(typeof chunk === 'string' ? chunk : String(chunk))
          callback()
        },
      })
      const inputRef = input as { ref?: () => void }
      inputRef.ref?.()
      const iface = readline.createInterface({ input, output, terminal })
      rl = iface
      iface.on('close', () => {
        if (!reopeningForSecret.delete(iface)) closed = true
        if (rl === iface) rl = undefined
      })
    }
    return rl
  }

  const detachReadline = (): void => {
    if (!rl) return
    const current = rl
    reopeningForSecret.add(current)
    current.close()
    rl = undefined
  }

  type RawInput = NodeJS.ReadableStream & {
    isTTY?: boolean
    setRawMode?: (mode: boolean) => void
    resume?: () => void
    pause?: () => void
    ref?: () => void
    unref?: () => void
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown
    off?: (event: string, listener: (...args: unknown[]) => void) => unknown
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
  }

  const acquireKeys = (onKey: (key: CapturedKey) => void): (() => void) => {
    rawCleanup?.()
    detachReadline()
    const stream = input as RawInput
    const canRaw = stream.isTTY === true && typeof stream.setRawMode === 'function'
    if (canRaw) stream.setRawMode?.(true)
    stream.ref?.()
    stream.resume?.()
    readline.emitKeypressEvents(input)
    const listener = (...args: unknown[]): void => {
      const sequence = typeof args[0] === 'string' ? args[0] : ''
      const key = isRecord(args[1]) ? args[1] : undefined
      const name = key && typeof key['name'] === 'string' ? key['name'] : undefined
      onKey({
        sequence,
        ...(name !== undefined ? { name } : {}),
        ctrl: key?.['ctrl'] === true,
        meta: key?.['meta'] === true,
        shift: key?.['shift'] === true,
      })
    }
    if (typeof stream.on === 'function') stream.on('keypress', listener)
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      if (typeof stream.off === 'function') stream.off('keypress', listener)
      else stream.removeListener?.('keypress', listener)
      if (canRaw) stream.setRawMode?.(false)
      // 这里只释放按键监听与 raw 模式，不 pause / unref：提示输入、忙碌期输入、
      // 审批选择之间会反复释放再接管 stdin，若在释放时就 unref，Node 可能在
      // 下一轮 ask 接管前的空档丢失唯一活引用而提前退出。真正退出统一走 close()。
      if (rawCleanup === cleanup) rawCleanup = undefined
    }
    rawCleanup = cleanup
    return cleanup
  }

  return {
    isTty,
    out: (text) => {
      writeOut(text)
    },
    err: (text) => {
      writeErr(text)
    },
    writeOut: (text) => writeOut(text) !== false,
    writeErr: (text) => writeErr(text) !== false,
    onOutputEvent: (stream, event, listener) => {
      const target = stream === 'stdout' ? process.stdout : process.stderr
      target.on(event, listener)
      return () => {
        target.off(event, listener)
      }
    },
    async ask(question: string): Promise<string | null> {
      // 非交互或 stdin 已关闭（Ctrl-D）：返回 null，由调用方据此退出
      if (!isTty || closed) return null
      const iface = ensureRl()
      return new Promise<string | null>((resolve) => {
        let settled = false
        const finish = (value: string | null): void => {
          if (settled) return
          settled = true
          iface.off('close', onClose)
          resolve(value)
        }
        const onClose = (): void => finish(null)
        iface.on('close', onClose)
        iface.question(question, (answer) => finish(answer))
      })
    },
    async select(
      question: string,
      options: readonly CliSelectOption[],
      defaultIndex = options.length - 1,
    ): Promise<string | null> {
      if (!isTty || closed || options.length === 0) return null
      let selected = Math.min(Math.max(defaultIndex, 0), options.length - 1)
      const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ''
      const dim = (text: string): string => (noColor ? text : `\x1b[2m${text}\x1b[0m`)
      const optionLine = (index: number, label: string): string => {
        const text = `${index === selected ? '❯' : ' '} ${index + 1} ${label}`
        return index === selected && !noColor ? `\x1b[7m${text}\x1b[0m` : text
      }
      const writeOptions = (): void => {
        options.forEach((option, index) => {
          writeOut(`\r\x1b[2K${optionLine(index, option.label)}`)
          if (index < options.length - 1) writeOut('\n')
        })
      }
      const clearOptions = (): void => {
        const up = options.length > 1 ? `\x1b[${options.length - 1}A` : ''
        writeOut(`\r${up}\x1b[J`)
      }

      writeOut(`${question}\n`)
      writeOut(`${dim('↑/↓ 选择 · Enter 确认 · 1/2/3 直接确认 · Esc 取消')}\n`)
      writeOptions()

      const promise = new Promise<string | null>((resolve) => {
        let settled = false
        let cleanup: () => void = () => {}
        const finish = (value: string | null): void => {
          if (settled) return
          settled = true
          cleanup()
          if (rawAbort === abort) rawAbort = undefined
          clearOptions()
          if (value === null) {
            writeOut(`${dim('已取消')}\n`)
          } else {
            const index = options.findIndex((option) => option.value === value)
            const label = index >= 0 ? `${index + 1} ${options[index]?.label ?? value}` : value
            writeOut(`${dim('已选择')} ${label}\n`)
          }
          resolve(value)
        }
        const abort = (): void => finish(null)
        rawAbort = abort
        cleanup = acquireKeys((key) => {
          if (key.ctrl && key.name === 'c') {
            finish(null)
            return
          }
          if (key.name === 'up' || key.name === 'down') {
            const delta = key.name === 'up' ? -1 : 1
            selected = (selected + delta + options.length) % options.length
            clearOptions()
            writeOptions()
            return
          }
          if (key.name === 'return' || key.name === 'enter') {
            finish(options[selected]?.value ?? null)
            return
          }
          if (key.name === 'escape') {
            finish(null)
            return
          }
          const normalized = key.sequence.normalize('NFKC').trim()
          if (normalized.length === 0) return
          const index = options.findIndex((option) => option.value === normalized)
          if (index >= 0) {
            selected = index
            clearOptions()
            writeOptions()
            finish(options[index]?.value ?? null)
          }
        })
        if (closed) finish(null)
      })
      return await promise
    },
    captureKeys(onKey: (key: CapturedKey) => void): () => void {
      if (!isTty || closed) return () => {}
      return acquireKeys(onKey)
    },
    async askSecret(question: string): Promise<string | null> {
      if (!isTty || closed) return null
      // 同一 stdin 上不能同时挂两个 readline，普通 readline 会抢走下一行。
      // 先关掉它（不标记整个 IO 关闭），secret 结束后下一次 ask 再重建。
      detachReadline()
      // 不传 output，readline 不会回显输入；terminal:true 会把终端切到 raw 模式，
      // 避免终端驱动自己把字符打出来。
      writeOut(question)
      const inputRef = input as { ref?: () => void }
      inputRef.ref?.()
      const iface = readline.createInterface({ input, terminal: true })
      secretRl = iface
      return new Promise<string | null>((resolve) => {
        let settled = false
        const finish = (value: string | null): void => {
          if (settled) return
          settled = true
          iface.off('close', onClose)
          iface.close()
          if (secretRl === iface) secretRl = undefined
          resolve(value)
        }
        const onClose = (): void => finish(null)
        iface.on('close', onClose)
        iface.question('', (answer) => finish(answer))
      })
    },
    close(): void {
      // 关闭后 `ask()` 不再重开 readline，避免 Ctrl-C / Ctrl-D 关掉的输入流复活导致进程卡住。
      closed = true
      rawAbort?.()
      rawAbort = undefined
      rawCleanup?.()
      rawCleanup = undefined
      secretRl?.close()
      secretRl = undefined
      rl?.close()
      rl = undefined
      // captureKeys 期间 stdin 被 resume；释放后如果不暂停并 unref，input 句柄会拖住
      // Node 事件循环，导致全屏 TUI 收到 /exit 或 Ctrl-C 后进程不退出。
      const stream = input as {
        pause?: () => void
        unref?: () => void
      }
      stream.pause?.()
      stream.unref?.()
    },
  }
}

/** 测试与 `--print` 场景用的假 I/O：收集输出、不读输入。 */
export function createMemoryIo(options: { isTty?: boolean; answers?: string[] } = {}): CliIo & {
  stdoutText: () => string
  stderrText: () => string
} {
  const outChunks: string[] = []
  const errChunks: string[] = []
  const answers = [...(options.answers ?? [])]
  return {
    isTty: options.isTty ?? false,
    out: (text) => outChunks.push(text),
    err: (text) => errChunks.push(text),
    async ask(): Promise<string | null> {
      // 允许显式放入空串（模拟直接回车），答案耗尽才表示输入结束
      if (answers.length === 0) return null
      return answers.shift() ?? null
    },
    async askSecret(): Promise<string | null> {
      // 测试里没有真实终端回显，答案队列与 ask 共用即可
      if (answers.length === 0) return null
      return answers.shift() ?? null
    },
    close(): void {},
    stdoutText: () => outChunks.join(''),
    stderrText: () => errChunks.join(''),
  }
}
