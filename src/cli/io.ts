/**
 * CLI 的 I/O 抽象。
 *
 * 抽出来只有两个理由：headless 的输出必须是机器可读的干净 stdout（日志一律走 stderr），
 * 以及交互逻辑要能在测试里被替换成假的输入流 —— 否则"审批流程"这类关键路径
 * 根本没法自动化验证。
 */

import readline from "node:readline"
import { Writable } from "node:stream"
import type { TaskEvent } from "../shared/contracts.js"

export interface CliIo {
  readonly isTty: boolean
  /** stdout：headless 的机器可读输出专用。 */
  out(text: string): void
  /** stderr：人机提示、警告、日志。 */
  err(text: string): void
  /** 可选结构化事件通道；全屏 TUI 用它维护消息 / 工具调用生命周期。 */
  event?(event: TaskEvent): void
  /**
   * 问一行。**返回 null 表示输入已结束**（Ctrl-D / 非交互 / 已关闭），
   * 这与"用户直接回车"必须区分开：前者要退出循环，后者只是空输入。
   */
  ask(question: string, signal?: AbortSignal): Promise<string | null>
  /**
   * 问一行但不回显。只用于首次配置粘贴 API Key 这类**不能出现在终端历史 /
   * 截图里**的输入；非 TTY 返回 null，调用方应走非交互错误提示。
   */
  askSecret?(question: string): Promise<string | null>
  close(): void
}

export interface ProcessIoOptions {
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  input?: NodeJS.ReadableStream
  isTty?: boolean
  /** 是否让 readline 自己回显输入；默认跟随 stdout 是否真的终端。 */
  terminal?: boolean
}

export function createProcessIo(options: ProcessIoOptions = {}): CliIo {
  const writeOut = options.stdout ?? ((text: string) => process.stdout.write(text))
  const writeErr = options.stderr ?? ((text: string) => process.stderr.write(text))
  const input = options.input ?? process.stdin
  const isTty = options.isTty ?? Boolean((input as { isTTY?: boolean }).isTTY)
  const terminal = options.terminal ?? Boolean((process.stdout as { isTTY?: boolean }).isTTY)

  let rl: readline.Interface | undefined
  let secretRl: readline.Interface | undefined
  let closed = false
  /** 为 askSecret 临时关闭普通 readline 时，不要把整个 IO 标记成已关闭。 */
  const reopeningForSecret = new Set<readline.Interface>()

  const ensureRl = (): readline.Interface => {
    if (!rl) {
      // 提示语也走 io.out：这样测试里能一并收集到，不会出现"断言里少了提示符"。
      const output = new Writable({
        write(chunk, _encoding, callback) {
          writeOut(typeof chunk === "string" ? chunk : String(chunk))
          callback()
        },
      })
      const iface = readline.createInterface({ input, output, terminal })
      rl = iface
      iface.on("close", () => {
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
    async ask(question: string, signal?: AbortSignal): Promise<string | null> {
      // 非交互或 stdin 已关闭（Ctrl-D）：返回 null，由调用方据此退出
      if (!isTty || closed || signal?.aborted) return null
      const iface = ensureRl()
      return new Promise<string | null>((resolve) => {
        let settled = false
        const finish = (value: string | null): void => {
          if (settled) return
          settled = true
          iface.off("close", onClose)
          signal?.removeEventListener("abort", onAbort)
          resolve(value)
        }
        const onClose = (): void => finish(null)
        const onAbort = (): void => {
          // 取消当前问题，但允许 REPL 在任务取消后继续接收下一条命令。
          reopeningForSecret.add(iface)
          finish(null)
          iface.close()
        }
        iface.on("close", onClose)
        signal?.addEventListener("abort", onAbort, { once: true })
        if (signal?.aborted) {
          onAbort()
          return
        }
        iface.question(question, (answer) => finish(answer))
      })
    },
    async askSecret(question: string): Promise<string | null> {
      if (!isTty || closed) return null
      // 同一 stdin 上不能同时挂两个 readline：普通 readline 会抢走下一行。
      // 先把它关掉（但不标记整个 IO 关闭），secret 结束后下一次 ask 再重建。
      if (rl) {
        const current = rl
        reopeningForSecret.add(current)
        current.close()
        rl = undefined
      }
      // 不传 output：readline 不会把输入回显到任何流；terminal:true 会把
      // 终端切到 raw 模式，避免终端驱动自己把字符打出来。
      writeOut(question)
      const iface = readline.createInterface({ input, terminal: true })
      secretRl = iface
      return new Promise<string | null>((resolve) => {
        let settled = false
        const finish = (value: string | null): void => {
          if (settled) return
          settled = true
          iface.off("close", onClose)
          iface.close()
          if (secretRl === iface) secretRl = undefined
          resolve(value)
        }
        const onClose = (): void => finish(null)
        iface.on("close", onClose)
        iface.question("", (answer) => finish(answer))
      })
    },
    close(): void {
      // 一旦关闭就不再允许后续 `ask()` 重新打开 readline：
      // 否则 Ctrl-C / Ctrl-D 关掉的输入流会在下一轮循环里“复活”，
      // 用户看到的是进程卡住、再按一次才退。
      closed = true
      secretRl?.close()
      secretRl = undefined
      rl?.close()
      rl = undefined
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
      // 允许显式放入空串（模拟"直接回车"），只有答案耗尽才表示输入结束
      if (answers.length === 0) return null
      return answers.shift() ?? null
    },
    async askSecret(): Promise<string | null> {
      // 测试里没有真实终端回显，答案队列与 ask 共用即可
      if (answers.length === 0) return null
      return answers.shift() ?? null
    },
    close(): void {},
    stdoutText: () => outChunks.join(""),
    stderrText: () => errChunks.join(""),
  }
}
