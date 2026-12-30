/**
 * 真实 PTY 验证用的 NODE_OPTIONS 预加载钩子：把 CLI 主进程写出的原始 stdout 落盘。
 *
 * PTY 外壳（winpty / script）会按自己的规则重排或转义输出，直接抓壳层输出无法精确
 * 审计应用帧；这里在 CLI 主进程的 stdout.write 上做旁路 tee，只记录不改写。
 * 只对 dist/cli/main.js 生效，避免 CLI 派生的其它 Node 子进程污染同一个文件。
 *
 * 以 ESM 形式通过 `--import` 预加载（Node 22+ 支持在 NODE_OPTIONS 中使用）。
 */
import fs from 'node:fs'

type WriteCallback = (error?: Error | null) => void

const target = process.env.MOD_AGENT_PTY_TEE
const entry = process.argv[1] || ''
if (target && /[\\/]dist[\\/]cli[\\/]main\.js$/.test(entry)) {
  const original = process.stdout.write.bind(process.stdout)
  const patchedWrite = function patchedWrite(
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean {
    try {
      if (typeof chunk === 'string') fs.appendFileSync(target, chunk, 'utf8')
      else fs.appendFileSync(target, Buffer.from(chunk))
    } catch {
      // tee 只服务验证报告，不能因为写盘失败打断被测 CLI。
    }
    if (typeof encodingOrCallback === 'function') return original(chunk, encodingOrCallback)
    return original(chunk, encodingOrCallback, callback)
  }
  process.stdout.write = patchedWrite
  const exitMarker = process.env.MOD_AGENT_PTY_EXIT_MARKER
  if (exitMarker) {
    process.on('exit', (code: number) => {
      try {
        fs.writeFileSync(exitMarker, `exit ${code}\n`, 'utf8')
      } catch {
        // 标记写失败只影响等待退出时的判据，不覆盖原始退出码。
      }
    })
  }
}
