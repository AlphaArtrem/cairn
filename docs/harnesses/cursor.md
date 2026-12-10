---
title: Cursor
description: What mnema setup writes for Cursor, and how to remove it.
sidebar_position: 3
---

# Cursor

```bash
npx mnema setup --apps cursor
```

## What setup writes

| File | What |
| --- | --- |
| `.cursor/hooks.json` (project) or `~/.cursor/hooks.json` (`--scope user`) | Mnema's hooks. |
| `.cursor/mcp.json` or `~/.cursor/mcp.json` | The `mnema` MCP server, pointing at `--root <project>`. |
| `.cursor/rules/mnema.mdc` | An always-on rule that tells the agent to check Mnema before reading old docs, log experiments with `mnema attempt`, and keep `stage` and `handoff` current. |

The hooks:

- `sessionStart`: adds the boot card.
- `beforeShellExecution`: runs the guard and answers Cursor with `allow`, `ask` (needs a person) or `deny` (blocked command or retired script).
- `preCompact`: saves unrecorded outcomes before the chat is compacted.
- `stop`: captures repeated shell failures and new scripts.

Hooks fail open: if Mnema is not installed, Cursor is told to allow the action. On Windows, project hooks use cross-platform Node wrappers and user hooks use `cmd /c` checks under `%USERPROFILE%\.cursor\`.

## Remove it

Re-run `mnema setup`, deselect Cursor and confirm. Or run `mnema hooks uninstall --targets cursor`, which removes the hooks, the MCP entry and the rule. Your other Cursor settings stay.
