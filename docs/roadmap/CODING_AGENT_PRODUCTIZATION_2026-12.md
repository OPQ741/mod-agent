# Coding Agent Productization Roadmap

> Updated: 2026-12-01  
> Repository: `OPQ741/mod-agent`  
> Target: a dependable, responsive, extensible coding agent with a Claude Code-class workflow.  
> Status: living roadmap; completion is determined by merged code and reproducible CI, not by this document alone.

## 1. Working principles

1. Work from the latest `master`; re-check its SHA and open PRs before each implementation batch.
2. Keep every implementation PR in **Draft** until the user explicitly asks otherwise. Never merge PRs or change them to Ready.
3. Prefer small, independently reviewable PRs with focused regression tests.
4. Preserve fail-closed security behavior. Never trade isolation, approval, or data safety for convenience.
5. Separate deterministic offline tests from real-provider tests. Never claim live-provider compatibility based only on mocks.
6. Measure responsiveness and memory before optimizing. Avoid speculative rewrites and unbounded queues/buffers.
7. Verify Linux and Windows where applicable; report exactly which commands/checks ran and which remain pending.

## 2. Current baseline

The review snapshot previously recorded in `docs/audit/CURRENT_REVIEW_2026-12-01.md` is stale: it describes implementation PRs #45–#53 as Draft even though those PRs have since been merged. The current work must treat their functionality as baseline and must not re-implement it.

### Existing capabilities to preserve and build on

- Agent runtime, task lifecycle/state machine, persisted task state, SQLite migrations and cross-process task leases.
- Model gateway streaming, timeout/retry/cancellation behavior, provider adapters and user-defined model profiles/credentials.
- CLI/TUI scrollback experience, structured task events, bounded progress rendering, multiline prompt input and model switching.
- Policy-controlled tools, approval handling, workspace trust, Docker/OS sandbox modes and MCP outbound-request protections.
- Git worktrees, structured diff/hunk review, opt-in writable worktree Subagents and project-managed memory notes.
- TypeScript/JavaScript Repo Map, symbol indexing, import impact analysis, affected-test discovery and TypeScript path-alias resolution.
- Offline evaluations, CI build/test/lint/security checks and performance benchmark infrastructure.

### Baseline verification

- The repository's recent master CI run was reported green in the preceding audit. Re-check the latest master commit and CI run before using this as a release gate.
- PRs #45–#53 are merged; their changes are part of the baseline.
- PR #16 (Release 1.0.0) and dependency update PRs must be reviewed independently; do not merge them as part of this roadmap.
- The old audit document should be corrected in a separate documentation change once its complete current PR and CI metadata has been revalidated.

## 3. Prioritized implementation roadmap

### P0 — Responsiveness, bounded resource use and long-task reliability

**Goal:** no unexplained CLI freeze, runaway memory growth, or lost task state during long sessions.

- [ ] Add event-loop delay/lag instrumentation to opt-in diagnostics and benchmark output.
- [ ] Measure SQLite write latency (P50/P95), transaction duration, queue depth, and event persistence throughput.
- [ ] Audit every event, tool-output, model-stream, renderer and task queue for explicit capacity limits and backpressure.
- [ ] Batch high-frequency telemetry/progress persistence where safe; keep approval, task-state, tool-start/tool-finish and recovery-critical events durable.
- [ ] Ensure renderer work is incremental and bounded; avoid full-history re-render on every token/event.
- [ ] Add stress/soak scenarios: long-running task, high-volume tool events, multiple concurrent tasks, repeated resize, slow terminal output, cancellation, process termination and restart.
- [ ] Exercise SQLite busy/locked, disk-full/read-only, migration failure and abrupt shutdown paths. Fail visibly; never silently discard durable state.
- [ ] Publish benchmark artifacts with workload parameters, runtime/OS, median/P95 latency, peak RSS/heap and regression thresholds.
- [ ] Establish performance budgets only after collecting stable baselines on CI runners and at least one documented developer machine.

**Acceptance:** bounded memory/queues; no lost critical state; cancellation and shutdown complete within explicit budgets; performance regressions are visible in CI artifacts.

### P1 — Task-first CLI/TUI workflow

**Goal:** move from a readable scrollback UI to a workflow that makes complex coding tasks observable and controllable.

- [ ] Design a task dashboard showing current task, plan step, tool activity, approvals, changed files, background tasks and recovery state.
- [ ] Add a keyboard-accessible approval queue with clear command/file/network scope and safe defaults.
- [ ] Integrate file/hunk Diff Review into the primary task workflow, including navigation, accept/reject/skip, stale-snapshot warnings and undo/review history.
- [ ] Add or standardize session commands where absent: `/status`, `/model`, `/cost`, `/context`, `/compact`, `/permissions`, `/tasks`, `/resume`, `/diff`, `/undo`.
- [ ] Improve multiline paste, terminal resize, non-TTY fallback, terminal capability detection, progress throttling and accessibility.
- [ ] Make background task lifecycle explicit: start, inspect, wait, cancel, resume and review.
- [ ] Ensure output remains useful over SSH, narrow terminals, Windows terminals and redirected output.

**Acceptance:** a user can understand what the agent is doing, why it needs approval, what it changed, and how to resume or undo without reading raw event logs.

### P1 — Model/provider compatibility and diagnostics

**Goal:** make custom API keys, endpoints and models predictable rather than merely configurable.

- [ ] Separate model discovery from inference testing. A missing/unsupported `/models` endpoint must not be reported as a failed inference test.
- [ ] Add explicit probe modes: connectivity/auth, non-streaming inference, streaming inference, tool calling and structured-output capability.
- [ ] Build a provider conformance suite for text, streaming, tool calls, parallel tool calls, JSON Schema, usage, cancellation, Retry-After, context overflow and error normalization.
- [ ] Cover OpenAI-compatible gateways, Anthropic-compatible gateways and provider-specific adapters with sanitized fixtures.
- [ ] Show actionable diagnostics for Base URL/path normalization, auth mode, environment precedence, timeout, unsupported capabilities and redacted request metadata.
- [ ] Add optional real-provider smoke tests that run only when explicitly configured secrets are present; never print secrets or send them to logs.
- [ ] Maintain an adapter capability registry and avoid claiming a capability unless verified for the selected adapter/model.

**Acceptance:** users can tell whether a profile is configured, reachable, authenticated and capable of the feature they are trying to use.

### P2 — Subagent orchestration

**Goal:** make multi-agent work safe, budgeted, observable and reviewable.

- [ ] Add a scheduler with configurable concurrency and global/per-task token, time and cost budgets.
- [ ] Propagate cancellation and deadlines from parent to children and child tools.
- [ ] Detect overlapping worktree paths/files and report conflicts before parent integration.
- [ ] Keep child work isolated; no implicit commit, merge or write into the parent working tree.
- [ ] Add parent-controlled review/merge with diff preview, conflict detection and explicit approval.
- [ ] Persist child status, worktree ownership and recovery metadata; clean up only after confirming ownership and safe state.
- [ ] Prevent recursive fan-out and resource exhaustion through depth, count and budget limits.

**Acceptance:** parallel work cannot silently overwrite sibling/parent changes, exceed configured budgets, or outlive parent cancellation.

### P2 — Code Intelligence

**Goal:** improve edit precision and test selection with explainable static analysis.

- [ ] Add definition and reference lookup using TypeScript compiler services for TS/JS projects.
- [ ] Add call hierarchy and symbol-level dependency queries where the language server/compiler can support them reliably.
- [ ] Improve test mapping from changed files/symbols to test files, including explicit coverage data when available.
- [ ] Add incremental index invalidation for rename/delete/config changes and report stale/truncated index state.
- [ ] Add monorepo package boundaries, workspace/project references and generated-file exclusions.
- [ ] Evaluate Tree-sitter/LSP for additional languages after TS/JS quality and large-repository performance are measured.
- [ ] Benchmark indexing time, memory, query latency and precision on representative repositories.
- [ ] Do not add vector search until deterministic symbol/reference retrieval has been evaluated and a concrete gap is demonstrated.

**Acceptance:** every result explains its source and confidence; heuristics are not presented as semantic certainty; stale indexes are surfaced.

### P2 — Project memory and context quality

**Goal:** persist useful project knowledge without turning guesses into facts.

- [ ] Evolve memory into typed entries (architecture, conventions, decisions, known issues, workflows).
- [ ] Record provenance/source, confidence, created/verified/expiry timestamps and scope for each entry.
- [ ] Distinguish user-authored facts from agent suggestions; require explicit approval before persisting suggestions.
- [ ] Add inspect/edit/delete/refresh commands and explain which memory entries were loaded for a task.
- [ ] Bound memory size and retrieval cost; prioritize relevance and recency without hiding conflicting entries.
- [ ] Test stale, contradictory, malicious and prompt-injection-like memory content.

**Acceptance:** memory is user-controlled, auditable, bounded and never overrides higher-priority system/security policy.

### P1/P2 — Security and supply-chain hardening (continuous)

- [ ] Re-audit sandbox fallback behavior, required isolation mode and platform-specific guarantees.
- [ ] Verify worktree path ownership and deletion protections under symlink/race conditions.
- [ ] Test MCP SSRF defenses against redirects, DNS rebinding, IPv4/IPv6 special ranges and proxy/environment interactions.
- [ ] Ensure secrets are redacted from TUI, logs, traces, errors, crash reports and benchmark artifacts.
- [ ] Audit tool idempotency and crash recovery; unknown external side effects must never be replayed automatically.
- [ ] Review dependency/action update PRs independently and retain lockfile, provenance and security gates.
- [ ] Add adversarial tests for prompt injection through repository files, tool output, MCP descriptions and memory.

## 4. Suggested delivery batches

| Batch | Focus                                                          | Output                                                   |
| ----- | -------------------------------------------------------------- | -------------------------------------------------------- |
| A     | P0 observability, queue/backpressure audit and stress fixtures | Baseline metrics, bounded queues, regression tests       |
| B     | SQLite durability and cancellation/recovery stress             | Failure-injection tests and recovery guarantees          |
| C     | Task dashboard and approval workflow                           | Task-first TUI with accessible controls                  |
| D     | Diff review integration and session commands                   | End-to-end inspect/accept/reject/undo workflow           |
| E     | Provider conformance and probe redesign                        | Reliable custom-provider diagnostics                     |
| F     | Subagent scheduler and safe integration                        | Budgets, cancellation, conflict detection, parent review |
| G     | Code Intelligence references and test mapping                  | Explainable symbol-level context                         |
| H     | Memory provenance and lifecycle                                | Typed, auditable project memory                          |
| I     | Security/productization pass                                   | Adversarial tests, docs, release readiness               |

Each batch may be split into multiple Draft PRs when the change is too large for safe review.

## 5. Required validation for every implementation PR

- Focused regression tests for changed behavior.
- Full unit/integration test suite, TypeScript build, lint and formatting checks.
- Offline evaluation suite where Agent behavior changes.
- Linux and Windows CI for platform-sensitive changes.
- Docker/Sandbox integration for isolation-sensitive changes.
- Security checks (CodeQL, dependency audit, secret scan) for relevant changes.
- Before/after benchmark evidence for performance claims.
- Documentation updates for user-visible commands, config and behavior.
- PR description must list scope, design trade-offs, tests run, known limitations and follow-up tasks.
- PR remains Draft; no merge and no Ready transition without explicit user instruction.

## 6. Product quality scorecard

Track these metrics over a stable benchmark set:

- Task Success Rate and Patch Acceptance Rate.
- Tool Call Success Rate and recovery success rate.
- First-token latency, time-to-first-action and total task completion time.
- Cancellation latency and time to resume after restart.
- Peak RSS/heap, event-loop lag, queue high-water marks and SQLite P95 write latency.
- Cost per successful task and human-intervention rate.
- False-positive/false-negative rates for affected-test discovery and code-intelligence queries.

Do not optimize a single metric at the expense of task correctness, user control or security.

## 7. Execution log

- **2026-12-01** — Consolidated roadmap and baseline correction: Draft PR #54; CI passed.
- **2026-12-01** — P0 event-loop delay/utilization benchmark instrumentation: Draft PR #55; CI passed.
- **2026-12-01** — P0 scrollback TUI streaming delta batching: Draft PR #56; CI passed.
- **2026-12-01** — P0 atomic/efficient event batch persistence in MemoryStore and SQLite: Draft PR #57; Linux, Windows, CodeQL and CI passed.
- **2026-12-01** — P0 SQLite/MemoryStore event persistence benchmark: Draft PR #58; benchmark run passed; remaining CI checks are in progress.
- **2026-12-01** — SQLite crash recovery: Draft PR #63 adds a child-process hard-kill/reopen regression test; Linux and Windows CI, build, lint, docs, sandbox and offline eval passed. This is a deterministic crash fixture, not a 30-minute endurance test.
- **2026-12-01** — Retry-After HTTP-date conformance: Draft PR #64 covers future and past HTTP-date values with a deterministic clock; CI and security checks passed.
- **2026-12-02** — High-volume Runtime soak and task concurrency: Draft PR #65 executes 100 distinct tool calls and verifies all starts/completions, durable event sequence integrity and zero open calls; it also runs 12 independent tasks concurrently and checks task/message/event isolation. Linux and Windows CI, lint, build, sandbox, docs, offline eval, CodeQL and security checks passed. This is not a 30-minute endurance test or production-scale concurrency benchmark.
- **2026-12-01** — Real non-streaming inference probe: Draft PR #62 distinguishes inference from model discovery and tests OpenAI-compatible/Anthropic request paths, credential handling and private-network opt-in. An additional Anthropic `/v1` Base URL normalization regression is included; Linux/Windows CI, CodeQL, dependency, secret and benchmark checks passed.
- **2026-12-02** — Remaining P0 work: 30-minute soak, production-scale concurrent-task stress, terminal resize and in-flight cancellation stress, read-only-filesystem fault injection, queue high-water telemetry and stable performance thresholds remain open. Draft PR #60 now adds a same-connection SQLite max-page-count fault injection to force SQLITE_FULL and verify a multi-event transaction rolls back atomically. The test exposed a production bug: SQLite may auto-rollback after SQLITE_FULL, and a second ROLLBACK previously masked the original error. PR #60 now preserves the original failure across appendEvents, transition and replaceMessages. Linux/Windows tests, lint, build, sandbox, docs, offline eval, dependency and secret checks passed; CodeQL is still running.
- **2026-12-02** — REPL task inventory/detail: Draft PR #66 adds `/tasks [limit]` and `/task <id>` with usage/budget/checkpoint summaries and a payload-free recent event timeline. It intentionally does not expose pause/cancel until cross-Runtime interruption semantics are safe. Linux/Windows CI, lint, typecheck, build, docs, sandbox, offline eval, benchmark, CodeQL and security checks passed.
- **2026-12-01** — Permission visibility: Draft PR #67 adds `/permissions` to inspect the effective permission mode, rule counts and sandbox isolation/fail-closed settings without exposing rule contents. Linux/Windows CI, lint, typecheck, build, docs, sandbox, offline eval, benchmark, dependency audit/review, secret scan and CodeQL passed.
- **2026-12-02** — Approval queue foundation: Draft PR #69 adds status-filtered approval listing to MemoryStore and SQLite plus `/approvals [limit]`. It is intentionally read-only; users still make decisions through the existing `/resume` approval prompt. Linux/Windows CI, lint, typecheck, build, offline eval, Docker sandbox, docs, CodeQL, dependency review/audit, secret scan and benchmark all passed.
- **2026-12-02** — Remaining P1/P2 work: full-screen task dashboard and interactive approval actions, integrated diff review/undo, context/compaction commands, background-task controls, streaming/tool-call/structured-output provider probes, Subagent budgets/conflict detection, semantic references/call hierarchy, and memory provenance/lifecycle remain open.

### Preliminary benchmark snapshot

The first GitHub Actions Linux benchmark run is a measurement snapshot, not a performance budget. Runner variance, warm-up, and workload shape must be considered before comparing future runs.

- TUI dispatch: 100,000 events in 219.71 ms (about 625,376 events/second); heap delta about 2.74 MB and RSS delta about 20.05 MB.
- SQLite event append: 5,000 events in 20 batches of 250; 60,377 events/second, batch P50 2.966 ms, P95 3.395 ms, max 20.799 ms.
- SQLite event-loop delay in that run: P95 30.851 ms. Investigate this separately; it is not yet a stable threshold.
- MemoryStore event append: 5,000 events in 5.755 ms (about 868,791 events/second); batch P50 0.043 ms and P95 0.058 ms.

Artifacts are retained by the [Agent and TUI Performance Benchmark workflow](https://github.com/OPQ741/mod-agent/actions/workflows/tui-benchmark.yml). Use repeated runs and comparable runners before claiming an improvement.

## 8. Definition of done

The project is not considered “Claude Code-class” merely because it has a long feature list. A workstream is complete only when its user workflow is documented, observable, safe by default, covered by regression tests, validated on supported platforms, and measured against a repeatable acceptance criterion. The roadmap remains open until the P0/P1 acceptance criteria are met and the P2 workstreams have explicit, tested user-facing workflows.
