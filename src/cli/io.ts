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

export interface CliIo {
  readonly isTty: boolean
  /** stdout：headless 的机器可读输出专用。 */
  out(text: string): void
  /** stderr：人机提示、警告、日志。 */
  err(text: string): void
  /** 可选结构化事件通道；全屏 TUI 用它维护消息 / 工具调用生命周期。 */
  event?(event: TaskEvent): void
  /** Wait for stdout/stderr backpressure to clear; absent on memory/test IO. */
  /** The driver awaits this before requesting the next runtime event. */
  drain?(): Promise<void>
  /**
   * 问一行。返回 null 表示输入已结束（Ctrl-D / 非交互 / 已关闭），
   * 与用户直接回车（空输入）要区分：前者退出循环。
   */
  ask(question: string, signal?: AbortSignal): Promise<string | null>
  /**
   * 问一行但不回显，用于粘贴 API Key 这类不能留在终端历史或截图里的输入。
   * 非 TTY 返回 null，调用方应给出非交互错误提示。
   */
  askSecret?(question: string): Promise<string | null>
  close(): void
}

interface ProcessIoOptions {
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  /** 可注入真实 Writable 以显式等待 drain；默认使用 process.stdout/stderr。 */
  stdoutStream?: Writable
  stderrStream?: Writable
  input?: NodeJS.ReadableStream
  isTty?: boolean
  /** 是否让 readline 自己回显输入；默认跟随 stdout 是否真的终端。 */
  terminal?: boolean
}

export function createProcessIo(options: ProcessIoOptions = {}): CliIo {
  const stdoutStream = options.stdoutStream ?? (!options.stdout ? process.stdout : undefined)
  const stderrStream = options.stderrStream ?? (!options.stderr ? process.stderr : undefined)
  let stdoutBlocked = false
  let stderrBlocked = false
  const writeOut =
    options.stdout ??
    ((text: string) => {
      if (stdoutStream && !stdoutStream.write(text)) stdoutBlocked = true
    })
  const writeErr =
    options.stderr ??
    ((text: string) => {
      if (stderrStream && !stderrStream.write(text)) stderrBlocked = true
    })
  const input = options.input ?? process.stdin
  const isTty = options.isTty ?? hasTty(input)
  const terminal = options.terminal ?? hasTty(process.stdout)

  let rl: readline.Interface | undefined
  let secretRl: readline.Interface | undefined
  let closed = false
  /** 为 askSecret 临时关闭普通 readline 时，不把整个 IO 标记成已关闭。 */
  const reopeningForSecret = new Set<readline.Interface>()

  const ensureRl = (): readline.Interface => {
    if (!rl) {
      // 提示语也走 io.out，测试里能一并收集到。
      const output = new Writable({
        write(chunk, _encoding, callback) {
          writeOut(typeof chunk === 'string' ? chunk : String(chunk))
          callback()
        },
      })
      const iface = readline.createInterface({ input, output, terminal })
      rl = iface
      iface.on('close', () => {
        if (!reopeningForSecret.delete(iface)) closed = true
        if (rl === iface) rl = undefined
      })
    }
    return rl
  }

  return {
    isTty,
    out: (text) => writeOut(text),
    err: (text) => writeErr(text),
    async drain(): Promise<void> {
      const pending: Promise<void>[] = []
      if (stdoutBlocked && stdoutStream) {
        stdoutBlocked = false
        pending.push(waitForDrain(stdoutStream))
      }
      if (stderrBlocked && stderrStream) {
        stderrBlocked = false
        pending.push(waitForDrain(stderrStream))
      }
      await Promise.all(pending)
    },
    async ask(question: string, signal?: AbortSignal): Promise<string | null> {
      // 非交互或 stdin 已关闭（Ctrl-D）：返回 null，由调用方据此退出
      if (!isTty || closed || signal?.aborted) return null
      const iface = ensureRl()
      return new Promise<string | null>((resolve) => {
        let settled = false
        const finish = (value: string | null): void => {
          if (settled) return
          settled = true
          iface.off('close', onClose)
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        }
        const onClose = (): void => finish(null)
        const onAbort = (): void => {
          // 取消当前问题，但允许 REPL 在任务取消后继续接收下一条命令。
          reopeningForSecret.add(iface)
          finish(null)
          iface.close()
        }
        iface.on('close', onClose)
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) {
          onAbort()
          return
        }
        iface.question(question, (answer) => finish(answer))
      })
    },
    async askSecret(question: string): Promise<string | null> {
      if (!isTty || closed) return null
      // 同一 stdin 上不能同时挂两个 readline，普通 readline 会抢走下一行。
      // 先关掉它（不标记整个 IO 关闭），secret 结束后下一次 ask 再重建。
      if (rl) {
        const current = rl
        reopeningForSecret.add(current)
        current.close()
        rl = undefined
      }
      // 不传 output，readline 不会回显输入；terminal:true 会把终端切到 raw 模式，
      // 避免终端驱动自己把字符打出来。
      writeOut(question)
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
      secretRl?.close()
      secretRl = undefined
      rl?.close()
      rl = undefined
    },
  }
}

/** Wait for a Writable's backpressure to clear without leaking listeners. */
function waitForDrain(stream: Writable): Promise<void> {
  if (stream.destroyed || stream.writableEnded) {
    return Promise.reject(new Error('Output stream closed while waiting for drain'))
  }
  // drain may have fired between write(false) and the later drain() call.
  if (!stream.writableNeedDrain) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error('Output stream closed before drain'))
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
  })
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
