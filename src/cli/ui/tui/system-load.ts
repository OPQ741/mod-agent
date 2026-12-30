/**
 * 系统负载采样（CPU 占用率 + 内存占用率）。
 *
 * 只用 Node 内置 `node:os`，不引第三方依赖：
 * - CPU：把 `os.cpus()` 各核的 user / nice / sys / idle / irq 累计值加总，
 *   取两次采样的忙时占比。Windows 上 `os.loadavg()` 恒为 0，所以不用 loadavg。
 * - 内存：`1 - freemem / totalmem`。
 *
 * 采样器只在视图层（全屏 TUI 底部状态栏）使用；定时器 `unref()`，`stop()` 清理。
 */

import os from 'node:os'

export interface SystemLoad {
  /** 两次采样之间的 CPU 忙时占比（0-100）；首次采样前为 undefined。 */
  cpuPercent: number | undefined
  /** 内存占用率（0-100）。 */
  memoryPercent: number
}

export interface CpuTimesTotals {
  idle: number
  total: number
}

export interface SystemLoadSource {
  cpus(): readonly os.CpuInfo[]
  totalmem(): number
  freemem(): number
}

export interface SystemLoadSampler {
  /** 当前缓存值；首次采样前 CPU 为 undefined。 */
  current(): SystemLoad
  /** 开始定时采样；每个采样周期回调一次。 */
  start(onSample: (load: SystemLoad) => void): void
  stop(): void
}

export function cpuTimesTotals(cpus: readonly os.CpuInfo[]): CpuTimesTotals {
  let idle = 0
  let total = 0
  for (const cpu of cpus) {
    const times = cpu.times
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

export function computeCpuPercent(
  previous: CpuTimesTotals | undefined,
  current: CpuTimesTotals,
): number | undefined {
  if (!previous) return undefined
  const totalDelta = current.total - previous.total
  const idleDelta = current.idle - previous.idle
  if (totalDelta <= 0) return undefined
  const busy = Math.max(0, Math.min(totalDelta, totalDelta - idleDelta))
  return Math.round((busy / totalDelta) * 100)
}

export function memoryUsedPercent(totalBytes: number, freeBytes: number): number {
  if (totalBytes <= 0) return 0
  const used = Math.max(0, Math.min(totalBytes, totalBytes - freeBytes))
  return Math.round((used / totalBytes) * 100)
}

const DEFAULT_INTERVAL_MS = 1_000

const PROCESS_SOURCE: SystemLoadSource = {
  cpus: () => os.cpus(),
  totalmem: () => os.totalmem(),
  freemem: () => os.freemem(),
}

export function createSystemLoadSampler(
  options: { intervalMs?: number; source?: SystemLoadSource } = {},
): SystemLoadSampler {
  const intervalMs = Math.max(100, options.intervalMs ?? DEFAULT_INTERVAL_MS)
  const source = options.source ?? PROCESS_SOURCE
  let previousTotals: CpuTimesTotals | undefined = cpuTimesTotals(source.cpus())
  let cachedCpu: number | undefined
  let timer: NodeJS.Timeout | undefined

  const sample = (): SystemLoad => {
    const totals = cpuTimesTotals(source.cpus())
    const cpu = computeCpuPercent(previousTotals, totals)
    if (cpu !== undefined) cachedCpu = cpu
    previousTotals = totals
    return {
      cpuPercent: cachedCpu,
      memoryPercent: memoryUsedPercent(source.totalmem(), source.freemem()),
    }
  }

  const current = (): SystemLoad => ({
    cpuPercent: cachedCpu,
    memoryPercent: memoryUsedPercent(source.totalmem(), source.freemem()),
  })

  return {
    current,
    start(onSample) {
      if (timer) return
      // 先同步采一次内存，CPU 从下一拍开始有差值。
      onSample(current())
      timer = setInterval(() => {
        onSample(sample())
      }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
