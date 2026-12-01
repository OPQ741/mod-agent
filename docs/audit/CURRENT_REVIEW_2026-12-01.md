# Current Engineering Review — 2026-12-01

## Baseline and scope

- Repository: `OPQ741/mod-agent`
- Reviewed master commit: `be8a2c66e2c50e3bfa44357a062c14c7dbe590f7`
- Scope: Runtime recovery, model gateway behavior, CLI/TUI performance, Code Intelligence, Diff Review, Subagents, and project memory.
- This review distinguishes code already merged to master from work still proposed in Draft PRs.
- Repository-wide CI is the validation source for the PRs below; no local checkout was used for this pass.

## Merged work now present on master

PRs **#36–#42 are merged** and their changes are part of the reviewed master baseline. They must not be described as open work:

- **#36 — CLI/TUI:** bounded tool progress, per-task progress buffers, structured plan display, and concurrent task lifecycle isolation.
- **#37 — Model Profiles:** profile-scoped credentials, hidden key input, provider/environment precedence, and in-session model switching.
- **#38 — Dependency governance:** production dependency audit gate, scheduled/manual full audit, and Dependabot security update grouping.
- **#39 — Toolchain security:** updated Vite/Vitest/VitePress/Mermaid toolchain, lockfile remediation, and the Mermaid rendering regression fix.
- **#40 — TUI performance:** repeatable 100k-event benchmark for the scrollback renderer with heap/RSS reporting.
- **#41 — Code Intelligence:** incremental TypeScript/JavaScript symbol indexing, cache invalidation, deterministic ordering, and safer file reads.
- **#42 — Repository impact:** reverse import-graph analysis through `repo.impact`.

The repository already has a substantial baseline: Agent Runtime and task state machine, SQLite persistence and task leases, model adapters and streaming, policy-controlled tools, MCP, Skills, Hooks, read-only Subagents, Git worktrees, Repo Map, AST symbol lookup, import graph impact analysis, and offline CLI evaluations. The next phase should improve correctness and interaction quality rather than add features indiscriminately.

## Current proposed PRs

| PR  | Status           | Scope                                                                                                   | Validation at this review                                                                                  |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| #43 | Draft            | This review refresh                                                                                     | Needs this baseline update                                                                                 |
| #44 | Open, Dependabot | Scorecard action 2.6.0                                                                                  | Review independently; not part of this implementation                                                      |
| #45 | Draft            | Interactive model timeout/retry defaults and Node.js docs correction                                    | Linux/Windows tests, build, lint/format, offline eval, docs, and security checks passed                    |
| #46 | Draft            | Recover crashed active tasks only after obtaining the task lease; preserve unknown side-effect outcomes | Linux/Windows tests, build, lint/format, offline eval, Docker, and docs passed; all security checks passed |
| #47 | Draft            | End-to-end offline Agent benchmark through CLI, Runtime, tools, and persistence                         | All CI checks passed; benchmark artifact inspected                                                         |
| #48 | Draft            | Stream timeout and cancellation races for non-cooperative providers                                     | All CI checks passed                                                                                       |
| #49 | Draft            | Structured worktree diff JSON and stale-safe per-hunk rejection API                                     | CLI reject-hunk CI pending; prior Linux/Windows and security checks passed                                 |
| #50 | Draft            | User-managed `.mod/MEMORY.md` project context                                                           | All CI checks passed                                                                                       |
| #51 | Draft            | Optional writable Subagents in isolated Git worktrees                                                   | All CI checks passed                                                                                       |
| #52 | Draft            | Reverse import impact now reports likely test files                                                     | All CI checks passed                                                                                       |
| #53 | Draft            | Resolve TypeScript path aliases in Repo Map                                                             | All CI checks passed                                                                                       |

All implementation PRs created in this iteration remain Draft and are not merged.

## Findings and roadmap

### P0 — reliability and responsiveness

1. **Model Gateway defaults:** master previously defaulted to a 10-minute per-attempt timeout and 10 retries. PR #45 changes the interactive defaults to 5 minutes and 2 retries while retaining explicit settings overrides. This bounds the default retry budget but is not a substitute for separate connect, first-token, stream-idle, and overall deadlines. Long-thinking models and slow gateways still need explicit timeout profiles and live-provider tests.
2. **Crash recovery:** the store already persists tool-call idempotency and can mark unfinished non-idempotent calls as `outcome_unknown`. However, a killed process can leave the task itself in an active state such as `executing`, which the previous `resume()` path rejected. PR #46 adds lease-guarded recovery for those states and refuses to steal a lease from a live Runtime.
3. **Streaming cancellation:** PR #48 makes the gateway race each provider iterator read against its own AbortSignal. A provider that ignores cancellation can no longer leave the caller waiting forever; the gateway still attempts best-effort iterator cleanup. Continue validating cancellation across retry backoff, child processes, parallel tool execution, and parent/child tasks. Cancellation must stop new side effects and must not turn unknown external outcomes into automatic retries.

### P1 — CLI performance and review workflow

1. **End-to-end performance:** the existing TUI benchmark measures the renderer/event layer only. PR #47 adds an offline full-CLI benchmark with real file-list/read tool calls, latency percentiles, and RSS. It does not measure live-provider first-token latency or 30–60 minute soak behavior. Add those only with repeatable fixtures and clear thresholds.
2. **Interactive Diff Review:** PR #49 adds `mod worktree diff <task> --json`, with file status, hunk line ranges, add/delete counts, and single-hunk patch payloads. It also adds a stale-snapshot-safe `rejectWorktreeHunk()` primitive that checks and reverses only the selected hunk without staging. PR #49 now also provides an interactive CLI review loop (`mod worktree review <task>`) with accept/reject/skip/quit decisions, linear-time terminal-output sanitization (fixing the CodeQL polynomial-regex finding), bounded hunk previews, and snapshot revalidation. Remaining gaps are a full-screen file/hunk navigator, undo history, persisted review decisions, and a clear mapping from changes to task steps.
3. **Task-oriented TUI:** the current scrollback-first UI is bounded and readable, but it is not yet a persistent dashboard for plan progress, approvals, changed files, background tasks, and recovery.

### P2 — deepen existing capabilities

1. **Code Intelligence:** current symbol indexing covers TS/JS declarations and import-graph dependency impact. PR #52 adds deterministic affected-test discovery from reverse imports. Existing Draft PR #53 now resolves the nearest `tsconfig` per file, including inherited `extends` and package-level configs, with regression tests for both. Its Linux/Windows tests, build, lint/format, offline eval, Docker, docs, CodeQL, dependency, and secret checks all pass. Neither PR claims semantic function references or call hierarchy. Reliable cross-file symbol references, semantic call hierarchy, automatic coverage mapping, and multi-language indexing remain open. Add these incrementally; do not introduce a vector database before AST/reference coverage and large-repository benchmarks justify it.
2. **Subagents:** PR #51 adds opt-in `mode: "worktree"` while keeping read-only as the default. Writable children receive a dedicated Git worktree and only repository read/write tools; they cannot run shell commands, tests, MCP, browser, git commit, or nested Subagents. The worktree is retained for parent review and never auto-merged. Remaining work is worktree overlap/conflict detection, aggregate parent-child token/cost budgets, configurable concurrency, and a safe parent-controlled merge/review workflow.
3. **Project memory:** PR #50 adds a user-managed `.mod/MEMORY.md` that is loaded separately from repository rules, labeled as potentially stale, bounded to 16 KiB, and read-only to the model. This provides durable project notes without silently persisting guesses. A later phase can add structured entries with provenance/confidence, expiry, and explicit user-approved memory suggestions.
4. **Provider compatibility:** keep a conformance matrix for streaming, tool calling, JSON schema, usage accounting, cancellation, Retry-After, and provider-specific errors. ScriptedProvider validates deterministic runtime behavior, not real vendor compatibility.

## Recommended acceptance criteria

- No task is resumed while another Runtime still owns its lease.
- Non-idempotent tool calls with unknown outcomes are never replayed automatically.
- User cancellation interrupts network requests, backoff, and child processes promptly.
- CI includes offline correctness tests plus repeatable CLI/TUI performance artifacts.
- Diff Review can apply or reject individual hunks without losing unrelated user changes.
- Code Intelligence reports when its index is truncated or stale and never presents heuristic matches as semantic certainty.
- Project memory is auditable, user-editable, and separates verified facts from suggestions.

## Verification notes

- PR #45 CI is green across Linux and Windows tests, TypeScript build, lint/format, offline eval, docs build, and security checks.
- PR #46's Linux/Windows tests, build, lint/format, offline eval, Docker, docs, CodeQL, dependency audit, and secret scan all passed.
- PR #47's Agent/TUI benchmark artifact was inspected. All CI checks passed.
- PR #48 and #49 passed all CI checks.
- PR #50 passed all CI checks.
- PR #51 passed all CI checks.
- PR #52 passed all CI checks.
- PR #53 passed all CI checks after applying the formatter output and removing the temporary diagnostic workflow step.
- No PR in this review has been merged by this audit pass.
