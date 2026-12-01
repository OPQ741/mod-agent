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

- **#54 — Draft:** productization roadmap and this review refresh; documentation CI passed before this execution-log refresh.
- **#55 — Draft:** event-loop delay/utilization in the Agent benchmark; all CI checks passed.
- **#56 — Draft:** 40ms scrollback assistant-delta batching with a bounded buffer; all CI checks passed.
- **#57 — Draft:** atomic MemoryStore event batches and reusable SQLite insert statement; the latest sequence-index optimization also passed all CI checks.
- **#58 — Draft:** SQLite/MemoryStore event persistence benchmark and CI artifact; benchmark and all CI checks passed.
- **#59 — Draft:** Writable stdout/stderr backpressure is now propagated through the runtime event consumer; Linux/Windows tests, build, lint, sandbox, CodeQL, and all security checks passed.
- **#60 — Draft:** SQLite mid-batch trigger failure, competing writer lock, and 1,000-event reopen soak tests; all CI checks passed.
- **#61 — Draft:** close SQLite handles when initialization/migration fails and verify migration rollback/retry; all CI checks passed.
- **#62 — Draft:** add a real, non-streaming inference probe distinct from free `/models` discovery, using the DNS-pinned SSRF-protected HTTP client; CI is running for the latest commit.

All nine PRs remain Draft. None has been merged or marked Ready by this review.

Other open PRs (including #16 Release 1.0.0 and dependency/action updates such as #29 and #44) are independent maintenance/release decisions. Review their compatibility and changelogs separately; do not merge them as part of this productization work.

## Findings and implementation details

### P0 — Responsiveness and persistence

1. **Scrollback stream writes:** the scrollback TUI documentation described a 40ms merge interval, but the implementation wrote every assistant delta directly to the base I/O. PR #56 adds an actual 40ms coalescing timer, an 8 KiB pending-buffer threshold, and flushes on non-delta events, explicit output, and close. The regression test checks both write reduction and ordering.
2. **Event batch consistency:** MemoryStore previously appended events as it validated them. A duplicate sequence late in a batch could leave earlier events partially appended, unlike SQLite's transaction. PR #57 validates the entire batch before mutation and maintains a per-task sequence Set for O(1) duplicate lookup. SQLite now prepares its INSERT statement once per transaction rather than once per event. The shared regression test runs against both implementations. The latest Set-index commit passed Linux/Windows tests, build, lint/format, offline eval, sandbox, CodeQL, dependency, and secret checks.
3. **Event-loop observability:** PR #55 extends the end-to-end offline benchmark with event-loop delay P50/P95/max and utilization. This is benchmark-only instrumentation and does not add production runtime overhead.
4. **Store performance evidence:** PR #58 adds an offline SQLite/MemoryStore append benchmark and preserves JSON output as a CI artifact. A first Linux runner snapshot measured 5,000 events per store in 20 batches of 250:
   - SQLite: about 60,377 events/second; batch P50 2.966 ms, P95 3.395 ms, max 20.799 ms.
   - MemoryStore: about 868,791 events/second; batch P50 0.043 ms, P95 0.058 ms.
   - The SQLite event-loop delay P95 in that run was 30.851 ms. Treat this as an initial signal, not a stable performance budget; repeat runs on comparable runners before drawing conclusions.
5. **Terminal backpressure:** PR #59 adds an optional Writable drain contract and makes the runtime await asynchronous event consumers. The existing synchronous CliIo output API remains compatible; the CLI event pipeline now pauses when stdout/stderr report backpressure. Linux/Windows and all reported CI checks passed. The next validation should include a real spawned slow-pipe integration test and cancellation while waiting for drain.
6. **SQLite fault recovery:** PR #60 injects a trigger failure during a multi-event transaction and verifies no partial events survive; it also tests SQLITE_BUSY behavior under a competing writer and a 1,000-event persistence/reopen soak. PR #61 fixes a resource leak when database initialization fails and tests transactional migration rollback/retry. Remaining P0 gaps are filesystem-level disk-full/read-only behavior where reliably injectable, process termination at commit boundaries, repeated task resume/cancellation under load, and benchmark regression thresholds.

### P1 — Task-first CLI/TUI workflow

The current scrollback-first TUI is readable and has bounded history/progress, but it is not yet a complete task dashboard. Remaining work:

- A task view showing plan progress, tool activity, approvals, changed files, background tasks, and recovery state.
- A keyboard-accessible approval queue with explicit scope and safe defaults.
- File/hunk review integrated into the primary task flow, including stale-snapshot warnings and review/undo history.
- Consistent session commands such as `/status`, `/model`, `/cost`, `/context`, `/compact`, `/permissions`, `/tasks`, `/resume`, `/diff`, and `/undo`, where absent.
- Better multiline paste, terminal resize, non-TTY fallback, SSH/narrow-terminal behavior, and accessibility.

### P1 — Provider compatibility

The current `models test` command is explicitly a standard `/models` discovery check (also aliased as `discover`); PR #62 adds `models probe` for a real, billable non-streaming inference check on both OpenAI-compatible and Anthropic endpoints. It uses the DNS-pinned SSRF-protected HTTP client and does not expose credentials or response text. Remaining provider conformance work is streaming, tool calling, structured output, usage, cancellation, Retry-After, context overflow, and normalized errors. Real-provider smoke tests must be opt-in and must never expose credentials.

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
- PR #57: the initial implementation passed CI; the per-task sequence-index optimization passed all CI checks.
- PR #58: benchmark execution, Linux/Windows tests, build, lint/format, offline eval, sandbox, CodeQL, dependency audit, and secret checks passed for the current benchmark implementation.
- PR #54: prior documentation checks passed; this execution-log refresh triggers a new CI run.
- PR #59: all checks passed, including Windows/Linux tests and CodeQL.
- PR #60: all checks passed, including Windows/Linux tests, migration/storage tests, and CodeQL.
- PR #61: SQLite initialization cleanup and migration fault-injection test passed Linux/Windows, build, lint, sandbox, benchmark, CodeQL and security checks.
- PR #62: actual inference probe and offline protocol/auth/security tests added; latest CI is running.
- This review pass does not merge PRs or change their Draft state.
