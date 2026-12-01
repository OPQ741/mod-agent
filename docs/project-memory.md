# Project Memory

mod-agent supports an optional, user-managed project memory file:

`.mod/MEMORY.md`

Create it in the workspace root. Keep it concise and durable: project conventions,
architecture decisions, environment assumptions, and verified discoveries that are
useful across tasks.

Example:

```md
# Project Memory

## Architecture

- The web application uses React and TypeScript.
- API contracts are defined by the backend OpenAPI document.

## Decisions

- Local development uses MySQL.
- Prefer the existing request client over direct fetch calls.

## Verification notes

- Run `npm test` before submitting changes.
- Confirm environment-specific behavior against the current configuration.
```

## Trust and limits

- The file is loaded separately from `AGENTS.md` / `CLAUDE.md` and is labeled as
  user-managed knowledge that may be stale.
- Memory never grants tool permissions or overrides system, safety, or repository rules.
- The file is capped at 16 KiB and is read only from inside the authorized workspace.
- mod-agent does not silently write model guesses into this file. Add, edit, and remove
  entries yourself so the memory remains auditable and user-controlled.
- Treat memory as a hint: verify implementation details against current source before
  relying on them.
