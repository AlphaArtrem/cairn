---
title: Cursor
description: Native Cursor hooks, MCP registration, and alwaysApply rules for Mnema.
sidebar_position: 3
---

# Using Mnema with Cursor

## Quick Setup

```bash
mnema init
mnema setup cursor
```

For user-wide Cursor hooks and MCP registration (`~/.cursor/hooks.json` and `~/.cursor/mcp.json`):

```bash
mnema setup cursor --user
```

## What `setup cursor` Configures

Running `mnema setup cursor` wires all three native Cursor surfaces in one idempotent command:

1. **Hooks (`.cursor/hooks.json` or `~/.cursor/hooks.json`):**
   - `sessionStart`: injects the compact project memory card (`additional_context`).
   - `beforeShellExecution`: runs Mnema's active guard and maps outcomes cleanly to Cursor's native `{ "permission": "allow" }`, `"ask"` (human-only / needs review), and `"deny"` (blocked commands & retired scripts).
   - `preCompact`: captures unrecorded outcomes before Cursor compacts the chat and supplies compaction instructions.
   - `stop`: incrementally captures recurring shell failures and newly discovered scripts.
2. **MCP Server (`.cursor/mcp.json` or `~/.cursor/mcp.json`):**
   - Registers `mnema` pointing at `mnema-mcp --root <project>` (or automatically uses `npx -y --package=mnema mnema-mcp` if run from an ephemeral `npx` cache).
3. **`alwaysApply` Rule (`.cursor/rules/mnema.mdc`):**
   - Instructs Cursor Agent to consult Mnema before reading stale docs, log experiments with `mnema attempt`, and update `stage`/`handoff` cleanly.

## Cross-Platform Behavior (macOS, Linux, Windows)

- **macOS & Linux:** Project hooks resolve `MNEMA_BIN`, `.git/mnema-bin`, `mnema`, or `~/.agents/bin/mnema` via POSIX shell and fail open (`{"permission":"allow"}` / `{}`) if uninstalled.
- **Windows:** Cursor project hooks use cross-platform Node dispatchers and user hooks emit `cmd /c` fail-open checks resolving `%USERPROFILE%\.cursor\`.
