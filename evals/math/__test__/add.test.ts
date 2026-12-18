import { describe, expect, it } from 'vitest'
import { add } from '../index'

describe('add', () => {
  it('两数相加', () => {
    expect(add(1, 2)).toBe(3)
  })
  it('支持负数与零', () => {
    expect(add(-1, 1)).toBe(0)
  })
})
