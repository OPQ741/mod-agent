import { describe, expect, it } from "vitest"

import { SubagentConcurrencyGate } from "../src/runtime/subagent-concurrency.js"

describe("SubagentConcurrencyGate", () => {
  it("fails fast at the configured limit and admits work after release", () => {
    const gate = new SubagentConcurrencyGate(2)
    const releaseFirst = gate.acquire()
    const releaseSecond = gate.acquire()

    expect(gate.activeCount).toBe(2)
    expect(() => gate.acquire()).toThrow(/concurrency limit reached/u)

    releaseFirst()
    expect(gate.activeCount).toBe(1)
    const releaseThird = gate.acquire()
    expect(gate.activeCount).toBe(2)

    releaseSecond()
    releaseThird()
    expect(gate.activeCount).toBe(0)
  })

  it("makes release idempotent and validates the configured limit", () => {
    expect(() => new SubagentConcurrencyGate(0)).toThrow(RangeError)
    expect(() => new SubagentConcurrencyGate(1.5)).toThrow(RangeError)

    const gate = new SubagentConcurrencyGate(1)
    const release = gate.acquire()
    release()
    release()
    expect(gate.activeCount).toBe(0)
  })
})
