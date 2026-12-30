/**
 * 系统负载采样与 logo 字形的单元测试（纯函数 + 可注入数据源，不依赖宿主负载）。
 */

import type { CpuInfo } from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  computeCpuPercent,
  cpuTimesTotals,
  createSystemLoadSampler,
  memoryUsedPercent,
  type SystemLoadSource,
} from '../../src/cli/ui/tui/system-load'
import { ASCII_LOGO, UNICODE_LOGO, logoFor, logoHeight, logoWidth } from '../../src/cli/ui/tui/logo'

function cpuTimes(user: number, sys: number, idle: number): CpuInfo {
  return {
    model: 'test',
    speed: 0,
    times: { user, nice: 0, sys, idle, irq: 0 },
  }
}

describe('cli/ui/system-load', () => {
  it('cpuTimesTotals 累加所有核心的忙时与总时长', () => {
    const totals = cpuTimesTotals([cpuTimes(10, 5, 85), cpuTimes(20, 10, 70)])
    expect(totals).toEqual({ idle: 155, total: 200 })
  })

  it('computeCpuPercent 首次采样无差值返回 undefined，之后按忙时占比计算', () => {
    const first = cpuTimesTotals([cpuTimes(10, 0, 90)])
    const second = cpuTimesTotals([cpuTimes(60, 0, 140)])
    expect(computeCpuPercent(undefined, first)).toBeUndefined()
    expect(computeCpuPercent(first, second)).toBe(50)
    expect(computeCpuPercent(second, second)).toBeUndefined()
  })

  it('memoryUsedPercent 计算内存占用率并夹在 0-100', () => {
    expect(memoryUsedPercent(1000, 250)).toBe(75)
    expect(memoryUsedPercent(0, 100)).toBe(0)
    expect(memoryUsedPercent(1000, 2000)).toBe(0)
  })

  it('采样器首拍给出内存、CPU 从第二拍开始有值；stop 后不再回调', async () => {
    let tick = 0
    const frames: CpuInfo[][] = [
      [cpuTimes(10, 0, 90)],
      [cpuTimes(60, 0, 140)],
      [cpuTimes(60, 0, 140)],
    ]
    const source: SystemLoadSource = {
      cpus: () => frames[Math.min(tick, frames.length - 1)] ?? [],
      totalmem: () => 1000,
      freemem: () => 400,
    }
    const sampler = createSystemLoadSampler({ intervalMs: 100, source })
    const samples: Array<{ cpuPercent: number | undefined; memoryPercent: number }> = []
    sampler.start((load) => {
      tick += 1
      samples.push(load)
    })
    await new Promise((resolve) => setTimeout(resolve, 240))
    sampler.stop()
    const countAtStop = samples.length
    await new Promise((resolve) => setTimeout(resolve, 160))

    expect(samples[0]).toEqual({ cpuPercent: undefined, memoryPercent: 60 })
    expect(samples.some((sample) => sample.cpuPercent === 50)).toBe(true)
    expect(sampler.current().cpuPercent).toBeDefined()
    expect(samples.length).toBe(countAtStop)
  })

  it('logo 字形：Unicode 版为 6 行块字，ASCII 版每行都是 7-bit ASCII', () => {
    expect(logoHeight(UNICODE_LOGO)).toBe(6)
    expect(logoWidth(UNICODE_LOGO)).toBe(74)
    for (const line of UNICODE_LOGO) expect(line.length).toBe(74)
    expect(logoFor(true)).toBe(UNICODE_LOGO)
    expect(logoFor(false)).toBe(ASCII_LOGO)
    expect(logoHeight(ASCII_LOGO)).toBe(4)
    for (const line of ASCII_LOGO) {
      expect(/^[\x20-\x7e]*$/.test(line)).toBe(true)
      expect(line.length).toBe(logoWidth(ASCII_LOGO))
    }
  })
})
