# Current Engineering Review — 2026-12-02

## Baseline

- Repository: `OPQ741/mod-agent`
- Target branch: `master`
- This review supersedes the 2026-12-01 inventory for the implementation work listed below.
- All implementation PRs listed in the open-PR inventory remain Draft unless GitHub reports otherwise. Draft work is not shipped functionality.

## Newly opened implementation work

The following PRs were found open during the 2026-12-02 repository review:

| PR  | Scope                                      | Review notes                                                                                                                                               |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #54 | Productization roadmap                     | Planning document; keep its acceptance criteria aligned with implementation status.                                                                        |
| #55 | Agent benchmark event-loop metrics         | Benchmark-only instrumentation; interpret results as runner-specific measurements, not an SLO.                                                             |
| #56 | Scrollback stream batching                 | Coalesces small assistant deltas while preserving event ordering and bounded buffering.                                                                    |
| #57 | Atomic and efficient event batches         | Validates complete batches before mutation and uses set-based duplicate detection.                                                                         |
| #58 | Store persistence benchmark                | Offline SQLite/MemoryStore throughput and latency measurements.                                                                                            |
| #59 | Terminal output backpressure               | Propagates Writable backpressure through task event consumption; now also tests stderr and broken pipes.                                                   |
| #60 | SQLite fault recovery and persistence soak | Covers rollback, lock contention, SQLITE_FULL, and reopen/sequence continuity.                                                                             |
| #61 | SQLite initialization cleanup              | Closes handles on constructor/migration failure and tests migration rollback.                                                                              |
| #62 | Real model inference probe                 | Separates model discovery from a small, billable, non-streaming inference check.                                                                           |
| #63 | Runtime recovery after process exit        | Tests lease takeover and prevents automatic replay of unfinished non-idempotent calls.                                                                     |
| #64 | HTTP-date Retry-After tests                | Deterministic coverage of future and past HTTP-date values.                                                                                                |
| #65 | Runtime soak and active cancellation       | 100-call/12-task stress, immediate local abort, and 1-second cross-Runtime cancellation polling.                                                           |
| #66 | Recent task REPL commands                  | Bounded recent-task queries and tail-event reads avoid materializing full task histories.                                                                  |
| #67 | Permissions inspector                      | Read-only effective-policy and sandbox diagnostics.                                                                                                        |
| #69 | Persisted approval queue                   | Read-only `/approvals` listing; it does not grant approvals or execute tools.                                                                              |
| #71 | Stream iterator cleanup                    | Verifies cancellation closes an uncooperative provider iterator.                                                                                           |
| #73 | Retry-backoff cancellation                 | Normalizes cancellation from injected waits and prevents a second provider attempt.                                                                        |
| #74 | Parallel tool-call conformance             | Tests interleaved tool argument streams and parity with non-stream responses for both adapters.                                                            |
| #75 | Runtime SQLite endurance harness           | Opt-in 30-minute offline soak with bounded duration/tasks, SQLite reopen checks, RSS/heap and event-loop metrics.                                          |
| #76 | Abortable approval prompts                 | Threads task cancellation into readline and the approval resolver; cancellation wins over a late allow decision.                                           |
| #77 | Subagent cancellation regression           | Verifies parent AbortSignal propagation cancels read-only and writable worktree children and persists their cancelled state.                               |
| #78 | Process spawn cancellation race            | Prevents child processes from launching when cancellation occurs before or during executable resolution; tests pre-abort and live termination.             |
| #79 | Parallel tool cancellation regression      | Makes PreToolUse waits abortable, removes per-tool AbortSignal listener accumulation, and tests parallel cancellation plus twelve-call listener stability. |
| #82 | TUI resize regression                      | Injects resize source and dynamic dimensions; verifies resize redraw and listener cleanup without a real TTY.                                              |

PR #68 is closed and unmerged; its diff deletes 66,997 lines and it must not be merged. PR #72 was closed after its backpressure edge-case tests were folded into #59. PR #80 was closed as a duplicate of #61 (migration failure cleanup); PR #81 was closed as a duplicate of #60 (SQLite write-lock recovery).

## Validation status and limits

- The PR descriptions report Linux and Windows test coverage and broad checks for #55–#67 and #69, with some PRs explicitly relying on GitHub Actions rather than local execution.
- Those descriptions are not a substitute for re-checking the current workflow runs and head SHAs. Before merging any PR, inspect its latest checks on the current head and confirm the branch is based on an appropriate master revision.
- Keep PRs Draft as requested. Do not merge, mark Ready, or force-update branches as part of this audit.
- #60's reported SQLITE_FULL test is particularly valuable because it verifies that the original database error is preserved when SQLite has already auto-rolled back.
- #65 aborts active work immediately in the owning Runtime and polls persisted cancellation state every second for cross-Runtime requests. This is bounded polling, not push notification; it still does not claim a 30-minute soak or production-scale concurrency.
- #65 now aborts active provider/tool work immediately within the owning Runtime and polls persisted cancellation every second for cross-Runtime requests; #66 does not expose pause/cancel REPL controls.
- #69 is a read-only queue. Approval remains governed by the existing fail-closed resume/approval flow.
- #76 makes an in-progress interactive approval prompt abortable and preserves REPL input after the prompt is cancelled. Its latest head passed Linux/Windows tests, typecheck, lint/format, build, offline eval, Docker sandbox, docs, CodeQL, Secret Scan, Dependency Review, Dependency Audit and the Agent/TUI benchmark.
- #77 adds integration regressions for cancellation of read-only and writable worktree Subagents, including child-task persistence and concurrency-slot release.
- #78 fixes a process-runner race where cancellation during executable resolution could be missed and a child process still launched; it adds pre-aborted and live-process termination tests. Its latest head passed Linux/Windows CI, typecheck, lint/format, build, offline eval, Docker sandbox, docs, CodeQL and security workflows.
- #79 makes PreToolUse hook waits abortable and removes a per-tool AbortSignal listener leak. It is stacked on #65 and its latest Linux/Windows CI, lint/format, typecheck, build, offline eval, Docker sandbox and docs checks passed. Security/CodeQL checks must be rerun after retargeting to master.

PR #71 adds iterator-cleanup coverage for cancellation of an uncooperative streaming provider. PR #73 adds gateway-level normalization for cancellation during retry backoff, covering both streaming and non-streaming paths. Their CI results are tracked on the exact PR heads.

## Merge sequencing hazards

The current Draft branches were compared by changed-file path. These groups must not be merged as independent, stale branches without checking the resulting diff and rebasing the later branch:

- **#57 / #60 / #61** overlap in `src/store/sqlite.ts` and `tests/sandbox-store.test.ts`. Prefer #57 (atomic event batches), then #60 (fault rollback/soak), then #61 (initialization cleanup), refreshing each subsequent branch against the updated base.
- **#66 / #69** overlap in `src/cli/repl.ts`, `src/store/{types,memory,sqlite}.ts`, `tests/cli.test.ts`, and `tests/sandbox-store.test.ts`. Merge one first (suggest #69), then rebase and validate the other (#66); preserve both bounded query APIs and their tests.
- **#59 / #76** overlap in `src/cli/io.ts` and `src/runtime/driver.ts`. Merge #59 first, then rebase #76 and verify both Writable backpressure and abortable approval behavior remain intact.
- **#58 / #75** both change `package.json`; merge one first, then rebase the other and retain both benchmark scripts.
- **#65 / #75** both change `.github/workflows/ci.yml`; merge #65 first, then rebase #75 and preserve both the unrestricted stacked-PR trigger and the opt-in Runtime soak workflow/job.
- **#78** is isolated to `src/sandbox/process-runner.ts` and `tests/process-runner.test.ts`; it has no changed-path overlap with the current cancellation, Store or REPL groups. Run it together with #65/#76/#77 after integration.
- **#79** changes `src/tools/executor.ts`, `src/runtime/loop.ts` and `tests/loop.test.ts`; run it with #65/#71/#73/#77/#78 to validate the integrated cancellation matrix.
- **#56 / #82** overlap in `src/cli/tui.ts` and `tests/tui.test.ts`. Merge #56 first, then rebase #82 and verify scrollback batching and resize redraw/listener cleanup together; #59 remains a separate output-stream backpressure change.
- #65 and #63 do not share changed paths in the current inventory; still re-run runtime recovery and cancellation tests together after integration.
- #54 and #70 are documentation-only on distinct paths; #70's inventory must be refreshed after any further PRs are opened.

This is a conflict-risk map, not authorization to merge. All PRs remain Draft until the user explicitly chooses otherwise.

## Remaining engineering roadmap

### P0 — correctness and operational reliability

1. Revalidate current heads and checks for every implementation PR before merge.
2. Process-level crash/restart coverage is present in #63: it force-kills a child process after persisting an active lease and non-idempotent tool call, then verifies recovery marks the outcome unknown rather than replaying it. Keep this regression in the merge set and re-run it against the integrated master.
3. Use #75's opt-in 30-minute Runtime endurance harness to establish bounded memory, event-loop delay, SQLite reopen durability, cancellation, and task-isolation baselines; the 30-minute run itself remains to be executed.
4. Exercise SQLite read-only filesystem, I/O failure, disk-full, lock contention, and recovery paths without masking original errors. #60 covers read-only POSIX directories, rollback, cross-connection write-lock contention, SQLITE_FULL injection and reopen continuity; #61 covers migration rollback, failed-open handle cleanup and repaired retry. Real device-level I/O failure injection remains open.
5. Test terminal backpressure under slow stdout/stderr, resize, broken pipes, and Ctrl-C while tools are active. #59 covers backpressure, stderr and broken pipes; #76 covers aborting an interactive approval prompt. Slow-terminal/resize/Ctrl-C integration coverage remains incomplete.
6. Verify task cancellation across retry backoff, streaming iterators, child processes, parallel tools, and parent/child Subagents. #65 covers active Provider interruption and cross-Runtime cancellation polling; #71 covers stream iterator cleanup; #73 covers retry-backoff cancellation; #77 covers read-only/worktree Subagent cancellation and concurrency-slot release; #78 covers process spawn/termination; #79 covers cancellation of two concurrent read-only tool calls and removes a per-tool task-signal listener leak. The full 30-minute soak remains to be executed.

### P1 — task-first terminal experience

1. Evolve the current REPL commands into a coherent task dashboard: active/recent tasks, plan progress, tool activity, approval state, changed files, and recovery state.
2. Add explicit task interruption/resume only after cancellation semantics and lease ownership are proven end-to-end.
3. Complete interactive Diff Review with file/hunk navigation, undo history, persisted decisions, and task-step traceability.
4. Keep output bounded and responsive under high-volume deltas and slow terminals.

### P1 — model/provider conformance

Maintain an executable provider conformance matrix covering:

- Authentication and credential precedence without secret disclosure.
- Non-streaming and streaming response shape, usage accounting, and malformed/empty responses.
- Tool-call argument parsing, parallel tool calls, and tool result correlation.
- JSON Schema / structured output behavior and unsupported keyword handling.
- Retry-After seconds and HTTP-date forms, retry classification, and provider-specific errors.
- Connect, first-token, stream-idle, overall timeout, and cancellation behavior.
- Private-network opt-in and SSRF protections for custom base URLs.

The inference probe in #62 is a narrow smoke test; it must not be treated as proof of streaming, tool calling, or structured-output compatibility.

### P2 — Code Intelligence and Subagents

1. Add semantic cross-file references and call hierarchy only after defining deterministic index freshness and truncation behavior.
2. Connect affected-file/test impact to test discovery and validation suggestions, while labeling heuristic results accurately.
3. Add Subagent overlap/conflict detection, aggregate token/cost budgets, configurable concurrency, cancellation, and parent-controlled review/merge.
4. Keep project memory user-editable and auditable, with provenance and explicit distinction between verified facts and suggestions.
5. Expand MCP compatibility coverage for remote auth refresh, transport failures, and JSON Schema edge cases.

### P3 — sandbox and release governance

1. Surface the actual execution backend and isolation guarantees in CLI/doctor output.
2. Keep strict mode fail-closed and require explicit opt-in for weaker isolation.
3. Recheck Dependabot and security alerts after toolchain updates; do not merge stale dependency branches without regenerating the lockfile and rerunning security checks.
4. Keep release automation changes separate from feature work and generate release notes only after the intended feature set is settled.

## Acceptance gates

A feature is not complete merely because its happy-path test passes. Require:

- Deterministic regression coverage for failure, cancellation, restart, and concurrency paths.
- Linux and Windows CI on the exact PR head SHA.
- Typecheck, lint/format, build, offline eval, docs build, and relevant security workflows.
- No secrets or raw approval/tool payloads in diagnostic output.
- No automatic replay of non-idempotent calls with unknown outcomes.
- No silent weakening of sandbox or permission defaults.
- A clear statement of what a benchmark does not measure.
