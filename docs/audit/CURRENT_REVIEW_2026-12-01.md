# Current Engineering Review — 2026-12-01

## Baseline and scope

- Repository: `OPQ741/mod-agent`
- Reviewed master commit: `04edb8b30264faaa6c912419458a1e6fa7869ea5`
- Scope: Agent runtime, model gateway, CLI/TUI responsiveness, event persistence, SQLite reliability, Subagents, Code Intelligence, project memory, and CI.
- The implementation PRs #45–#53 are **merged** and are part of the current master baseline. The earlier version of this review incorrectly described them as Draft; that status is corrected here.
- The latest master CI run inspected for this review was green. New PR validation is tracked independently below.

## Merged baseline: PRs #45–#53

These capabilities must be preserved and must not be re-implemented as new work:

- **#45 — Model gateway reliability:** bounded interactive timeout/retry defaults.
- **#46 — Runtime recovery:** lease-guarded recovery of interrupted tasks and conservative handling of unknown side effects.
- **#47 — End-to-end benchmark:** offline CLI-to-runtime benchmark with tool calls and resource metrics.
- **#48 — Streaming cancellation:** timeout and cancellation race handling for non-cooperative provider iterators.
- **#49 — Worktree review:** structured diff/hunks, stale-safe rejection, and interactive CLI review.
- **#50 — Project memory:** user-managed `.mod/MEMORY.md` context.
- **#51 — Writable Subagents:** opt-in isolated worktree execution with parent-controlled review.
- **#52 — Affected tests:** reverse-import-based likely test discovery.
- **#53 — TypeScript paths:** path-alias resolution in Repo Map.

The current architecture already includes a persistent task state machine, SQLite migrations and cross-process leases, provider adapters and streaming, policy-controlled tools, workspace trust and sandboxing, MCP, Skills, Hooks, worktrees, structured diff review, Repo Map, symbol indexing, import impact analysis, affected-test discovery, project memory, and offline evaluations. The priority is to make these capabilities responsive, predictable, observable, and safe as one coherent workflow.

## Current implementation PRs

| PR | Status | Scope | Latest validation snapshot |
| --- | --- | --- | --- |
| #54 | Draft | Productization roadmap and this review refresh | CI running after latest documentation update |
| #55 | Draft | Event-loop delay/utilization in Agent benchmark | All CI checks passed |
| #56 | Draft | 40ms scrollback assistant-delta batching with bounded buffer | All CI checks passed |
| #57 | Draft | Atomic MemoryStore event batches and reusable SQLite insert statement | Previous commit passed; latest sequence-index optimization is under CI |
| #58 | Draft | SQLite/MemoryStore event persistence benchmark and CI artifact | Benchmark and all reported CI checks passed |

All five PRs remain Draft. None has been merged or marked Ready by this review.

Other open PRs (including #16 Release 1.0.0 and dependency/action updates such as #29 and #44) are independent maintenance/release decisions. Review their compatibility and changelogs separately; do not merge them as part of this productization work.

## Findings and implementation details

### P0 — Responsiveness and persistence

1. **Scrollback stream writes:** the scrollback TUI documentation described a 40ms merge interval, but the implementation wrote every assistant delta directly to the base I/O. PR #56 adds an actual 40ms coalescing timer, an 8 KiB pending-buffer threshold, and flushes on non-delta events, explicit output, and close. The regression test checks both write reduction and ordering.
2. **Event batch consistency:** MemoryStore previously appended events as it validated them. A duplicate sequence late in a batch could leave earlier events partially appended, unlike SQLite's transaction. PR #57 validates the entire batch before mutation and maintains a per-task sequence Set for O(1) duplicate lookup. SQLite now prepares its INSERT statement once per transaction rather than once per event. The shared regression test runs against both implementations. The latest Set-index commit is still awaiting its full CI result.
3. **Event-loop observability:** PR #55 extends the end-to-end offline benchmark with event-loop delay P50/P95/max and utilization. This is benchmark-only instrumentation and does not add production runtime overhead.
4. **Store performance evidence:** PR #58 adds an offline SQLite/MemoryStore append benchmark and preserves JSON output as a CI artifact. A first Linux runner snapshot measured 5,000 events per store in 20 batches of 250:
   - SQLite: about 60,377 events/second; batch P50 2.966 ms, P95 3.395 ms, max 20.799 ms.
   - MemoryStore: about 868,791 events/second; batch P50 0.043 ms, P95 0.058 ms.
   - The SQLite event-loop delay P95 in that run was 30.851 ms. Treat this as an initial signal, not a stable performance budget; repeat runs on comparable runners before drawing conclusions.
5. **Remaining P0 work:** slow-terminal/backpressure behavior, SQLite busy/locked and disk-full/read-only failure injection, long-running task soak tests, repeated resize/cancellation/restart scenarios, durable critical-event guarantees, and benchmark regression thresholds still need implementation.

### P1 — Task-first CLI/TUI workflow

The current scrollback-first TUI is readable and has bounded history/progress, but it is not yet a complete task dashboard. Remaining work:

- A task view showing plan progress, tool activity, approvals, changed files, background tasks, and recovery state.
- A keyboard-accessible approval queue with explicit scope and safe defaults.
- File/hunk review integrated into the primary task flow, including stale-snapshot warnings and review/undo history.
- Consistent session commands such as `/status`, `/model`, `/cost`, `/context`, `/compact`, `/permissions`, `/tasks`, `/resume`, `/diff`, and `/undo`, where absent.
- Better multiline paste, terminal resize, non-TTY fallback, SSH/narrow-terminal behavior, and accessibility.

### P1 — Provider compatibility

The current `models test` command is explicitly a standard `/models` discovery check (also aliased as `discover`); it does not claim to prove inference compatibility. Add separate probes for connectivity/auth, non-streaming inference, streaming, tool calling, and structured output. Build a conformance suite for OpenAI-compatible and Anthropic-compatible endpoints, including usage, cancellation, Retry-After, context overflow, and normalized errors. Real-provider smoke tests must be opt-in and must never expose credentials.

### P2 — Subagents, Code Intelligence, and memory

- **Subagents:** add concurrency and token/time/cost budgets, cancellation propagation, worktree overlap detection, conflict reporting, recovery metadata, and parent-controlled review/merge. Keep child work isolated and never auto-merge.
- **Code Intelligence:** add explainable definition/reference queries and improve semantic test mapping. Benchmark incremental indexing, memory, query latency, and precision before expanding to more languages. Do not add vector search without a demonstrated retrieval gap.
- **Project memory:** evolve notes into typed entries with source, confidence, scope, creation/verification/expiry timestamps, and explicit user approval for agent-suggested facts. Add inspect/edit/delete/refresh workflows and adversarial tests.

### Continuous security

Retain fail-closed sandbox behavior, workspace trust, MCP SSRF protections, worktree ownership checks, secret redaction, conservative tool replay, and prompt-injection defenses. Add adversarial tests for redirects/DNS rebinding, symlink races, untrusted repository files, tool output, MCP descriptions, and memory. Security gates must not be weakened to make a PR green.

## Acceptance criteria

- No task resumes while another Runtime owns its lease.
- Non-idempotent tools with unknown external outcomes are never replayed automatically.
- User cancellation stops model requests, backoff, child processes, and child tasks within explicit budgets.
- Output queues and retained TUI history are bounded; slow output cannot cause unbounded memory growth.
- Critical task/approval/tool lifecycle events remain durable, and storage failures are visible rather than silently downgraded.
- Linux and Windows tests, build, lint/format, offline eval, sandbox integration, and relevant security checks pass.
- Performance claims include repeatable before/after artifacts and workload parameters.
- Diff review preserves unrelated user changes; code-intelligence results identify confidence and stale/truncated state; memory remains user-controlled and auditable.

## Verification notes

- PR #55: CI passed, including the Agent/TUI benchmark.
- PR #56: CI passed on Linux and Windows, including the new TUI regression test.
- PR #57: the initial implementation passed CI; the latest change replaces repeated history scans with a per-task sequence index and is being revalidated.
- PR #58: benchmark execution, Linux/Windows tests, build, lint/format, offline eval, sandbox, CodeQL, dependency audit, and secret checks passed for the current benchmark implementation.
- PR #54: documentation CI is being rerun after the execution log was changed to a Markdown list to satisfy table-style linting.
- This review pass does not merge PRs or change their Draft state.
