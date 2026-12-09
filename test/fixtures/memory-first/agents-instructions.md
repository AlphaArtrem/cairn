# AGENTS.md

Batch importer for a fictional ledger service. TypeScript ES modules, compiled tests, and a
local dashboard. **This project writes to a shared database**: only the operator runs `--apply`,
and an import-graph test keeps the write path to one module.

## Start of session

Check the host clock, then read `docs/handoff.md`, then
`docs/traps.md`, then `docs/tracker.md` — current state, invariants and pipeline
knowledge. `docs/README.md` indexes everything else. Then:

```sh
git status --short
```

The working tree often holds uncommitted work. Check before editing.

**The importer runs as a service on the host.** Starting and stopping it is the operator's:
`docs/runbook.md` §2.

## Secrets

- Never print, log, or echo a connection string. Use `redactUrl` (`src/redact.ts`).
- The same applies to throwaway scripts.

## Before you change behaviour

- `docs/tracker.md` has an **Invariants to preserve** section. Read it. Each entry
  is there because breaking it silently corrupted a result.
- Schema changes must be **additive**. Back up `data/` first.
- Never point analysis scripts at a database being written. Copy it first.

## Validation

```sh
npm run build
npm test
git diff --check
```

## End of session

Update `docs/tracker.md` if state changed. Then put each kind of finding where it belongs:

- a mistake or lesson → `docs/traps.md`
- work agreed but not built → `docs/future.md`

**Never create a file with a date in its name.** Edit the state document instead.

## Library notes

The incidents behind these rules are in `docs/traps.md` §7. Its `API.md` is the reference.
