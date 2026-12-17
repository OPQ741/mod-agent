/**
 * 覆盖率门槛表的守卫。
 *
 * Vitest 的 glob 阈值匹配不到任何文件时，空覆盖率汇总按 100% 计算，门槛会静默通过——
 * 文件名一改、目录一挪，这道门禁就悄悄失效。这里把"每条 glob 至少命中一个真实文件"
 * 和"门槛只卡 lines / branches 且取值合法"钉进测试，配置漂移直接变红。
 */

import { globSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import config from '../../vitest.config'

const ROOT = path.resolve(import.meta.dirname, '../..')

const GLOBAL_THRESHOLD_KEYS = new Set([
  'statements',
  'branches',
  'functions',
  'lines',
  'perFile',
  'autoUpdate',
  '100',
])

const rawThresholds: unknown = config.test?.coverage?.thresholds ?? {}
const thresholds = rawThresholds as Record<string, unknown>
const globEntries = Object.entries(thresholds).filter(([key]) => !GLOBAL_THRESHOLD_KEYS.has(key))

describe('vitest 覆盖率门槛表', () => {
  it('模块门槛与安全关键文件门槛都在', () => {
    expect(globEntries.some(([key]) => key === 'src/runtime/**/*.ts')).toBe(true)
    expect(globEntries.some(([key]) => key === 'src/policy/pathguard.ts')).toBe(true)
  })

  it('每条 glob 门槛至少匹配一个真实文件（空匹配会按 100% 通过而静默失效）', () => {
    for (const [pattern] of globEntries) {
      expect(
        globSync(pattern, { cwd: ROOT }).length,
        `${pattern} 没有匹配到任何文件`,
      ).toBeGreaterThan(0)
    }
  })

  it('每条 glob 门槛只卡 lines / branches，取值在 (0, 100) 内', () => {
    for (const [pattern, value] of globEntries) {
      const entry = value as Record<string, unknown>
      expect(Object.keys(entry).sort(), `${pattern} 只应卡 lines / branches`).toEqual([
        'branches',
        'lines',
      ])
      for (const metric of ['lines', 'branches']) {
        const floor = entry[metric]
        expect(typeof floor, `${pattern}.${metric} 应为数字`).toBe('number')
        expect(floor as number).toBeGreaterThan(0)
        expect(floor as number).toBeLessThan(100)
      }
    }
  })
})
