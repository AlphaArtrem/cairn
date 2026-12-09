# Working agreements for this repo

A mirror of the standing rules in `docs/traps.md`; where they differ, traps wins.

1. **Backfills read from the archive replica.** Never point one at the primary.
   → `docs/traps.md` §1

2. **The operator presses apply.** Every `--apply` and every service start is the operator's.
   Prepare the command; do not run it. → `docs/traps.md` §3

3. **Start of session:** check the host clock, then read `docs/handoff.md`, then
   `docs/traps.md`.
