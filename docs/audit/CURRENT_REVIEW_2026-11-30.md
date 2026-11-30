# Current Engineering Review — 2026-11-30

## Baseline and scope

- Repository: `OPQ741/mod-agent`
- Reviewed master commit: `852ee7011e2b83c7457a4d431bea9793a9cd9043`
- This review re-anchors the audit to the current master SHA rather than carrying forward the 2026-11-29 baseline.
- This review covers dependency security, model credential management, CLI/TUI behavior, Repo Map / symbol indexing, and CI governance.
- PR work listed below is not part of master until it is merged.

## Findings addressed in open PRs

- **PR #36 — CLI/TUI:** bounded tool progress, per-task progress buffers, structured plan display, and isolation of concurrent task lifecycle events. Linux/Windows tests, Build, docs, Offline Eval, Docker, lint, CodeQL, Dependency Review, and Secret Scan passed; ready for review.
- **PR #37 — Model Profiles:** Profile-scoped API keys, hidden `models set-key` input, v1 credential compatibility, provider/environment precedence, and `/models` in-session cross-provider switching. Latest Linux/Windows tests, Build, docs, Offline Eval, Docker, lint, CodeQL, dependency and secret checks passed after the REPL switching follow-up.
- **PR #38 — Dependency governance:** production `npm audit` gate, scheduled/manual full audit, and Dependabot security update grouping. The PR workflow records full dev-dependency findings for triage; blocking full audit is currently scheduled/manual only until the toolchain remediation lands.
- **PR #39 — Toolchain security:** Vite 8.4.0, Vitest 5.1.2, VitePress 2 alpha, Mermaid 12.4, patched KaTeX, and removal of the legacy Mermaid plugin. Regenerated lockfile reports zero vulnerabilities; full CI passed. Draft pending manual Mermaid visual review because VitePress 2 is alpha.
- **PR #40 — TUI performance:** repeatable 100k-event benchmark of the default scrollback renderer, with an artifact and heap/RSS measurements. Latest Ubuntu run: 100,000 events in 96.16 ms (~1.04M events/s), 2.44 MB captured output, +4.24 MB heap and +18.83 MB RSS. This is a single-run baseline, not an SLO.
- **PR #41 — Code Intelligence:** incremental TypeScript symbol cache, add/change/delete invalidation, deterministic file ordering, bounded cache, and stable-handle file reads. Full CI and CodeQL passed on the latest cache changes and the stable-handle security follow-up.
- **PR #42 — Code Intelligence:** `repo.impact` import-graph reverse dependency analysis. Linux/Windows tests, Build, docs, Offline Eval, Docker, lint, and security checks passed; ready for review.

## Security status

### Production dependencies

The production-only audit gate `npm audit --omit=dev --audit-level=high` passes on the current production dependency set.

### Development toolchain

The current master lockfile produced 12 npm audit findings during review, including critical Vitest/Tinypool advisories and vulnerable Vite/VitePress dependency paths. PR #39 regenerates the lockfile and its full `npm audit` report is:

- 0 low
- 0 moderate
- 0 high
- 0 critical

PR #39 uses VitePress 2.0.0-alpha.21 together with Vite 8.4.0, rather than remaining on the VitePress 1 / Vite 5 toolchain. This removes the known dependency findings but introduces a pre-release docs toolchain. Do not merge it without reviewing Mermaid diagrams in the generated docs. If pre-release tooling is not acceptable, keep PR #39 draft and document the residual local development-server exposure until a stable compatible VitePress release is available.

Dependabot security update grouping is configured in PR #38, but repository-level Dependabot security updates must also be enabled.

## Remaining roadmap

### P0 — merge and verify the security work

- Review and merge PR #38 before relying on the new audit gate.
- Review PR #39's VitePress alpha trade-off and manually inspect Mermaid rendering on representative docs pages.
- Confirm a fresh full `npm audit` after PR #39 is merged.

### P1 — finish the coding workflow

- Interactive Diff Review: file navigation, hunk navigation, per-file approval/rejection, and safe apply/revert.
- Task-oriented TUI: a compact live task panel, plan status transitions, tool approval state, and interruption/resume UX. PR #36 improves the transcript but is not a full dashboard.
- Runtime reliability: event ordering, message-ID isolation, cancellation cleanup, long-running memory/CPU tests, and real terminal resize/interrupt coverage. PR #40 establishes a benchmark baseline but does not yet define an SLO.
- Model capabilities: test actual inference, streaming, tool calling, JSON Schema, and provider-specific error handling after profile selection.

### P2 — deepen Code Intelligence

- Semantic cross-file references and call hierarchy. Current `repo.symbols` / `repo.definition` are declaration-oriented; `repo.impact` is import-graph analysis, not a function-level call graph.
- TypeScript path-alias resolution with explicit tsconfig parsing and deterministic fallback behavior.
- Connect changed-file impact results to relevant test discovery and validation suggestions.

### P2 — strengthen long-lived Agent workflows

- Project memory with source provenance, timestamps, confidence, and user-editable facts; never persist model guesses as project truth.
- Subagent result merging, cancellation, concurrency budgets, and traceable delegated work.
- User-level Skills installation, versioning, and sharing.
- MCP compatibility tests for remote servers, auth refresh, transport failures, and additional JSON Schema keywords.

### P3 — sandbox policy productization

- Make actual execution backend and isolation guarantees visible in CLI and doctor output.
- Keep strict mode fail-closed and require explicit opt-in for weaker modes.
- Evaluate rootless Docker defaults and untrusted-workspace policy without silently breaking existing local workflows.

## Legacy open PRs

The following older PRs were still open at review time and were not included in this implementation pass:

- **#1, #2, #3, #4, #6, #7, #8 — Dependabot toolchain / GitHub Actions majors:** their current heads fail the known-vulnerable-dependency gate and CodeQL; #7 also fails VitePress Build and lint. Rebase them after PR #39, then rerun all checks. Review Node 24 compatibility and major-version behavior rather than merging blindly.
- **#12 — Commander 15.1.0:** all current tests, build, lint, CodeQL, and security checks pass. It is behind master and changes the package lock; Commander 15 requires Node >=22.12.0, which PR #39 also sets. Rebase and regenerate the lockfile after PR #39.
- **#29 — grouped development dependency updates:** all current CI and security checks pass, but it also changes the lockfile. Rebase and regenerate the lockfile after PR #39 rather than merging the stale lock snapshot.
- **#16 — Release Please 1.0.0:** this release PR has no CI checks. Merge it last or regenerate it after the feature/security PRs so the release notes and version reflect the final master history.

Do not assume an old Dependabot update is still current or compatible.

## Verification caveats

- CI results cited above are GitHub Actions results; no local `npm ci`, test, build, or manual terminal run was performed in this environment.
- Draft PRs are not merged and must not be described as shipped functionality.
- The 100k-event benchmark is a first runner baseline, not a stable performance SLO.
