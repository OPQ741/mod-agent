import { AppError } from "../shared/errors.js"

/**
 * Fail-fast concurrency gate for child Agents. A queued child can otherwise
 * consume its parent task's wall-clock budget while waiting for a slot.
 */
export class SubagentConcurrencyGate {
  private active = 0

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("Subagent concurrency limit must be a positive safe integer")
    }
  }

  acquire(): () => void {
    if (this.active >= this.limit) {
      throw new AppError(
        "SUBAGENT_CONCURRENCY_LIMIT",
        `Subagent concurrency limit reached (${this.limit}); wait for a child to finish and retry.`,
      )
    }
    this.active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
    }
  }

  get activeCount(): number {
    return this.active
  }
}
