---
title: Antigravity
description: Configure Antigravity hooks (.agents/hooks.json and ~/.gemini/config/hooks.json) and MCP with Mnema.
sidebar_position: 4
---

# Using Mnema with Antigravity

## Quick Setup

```bash
mnema init
mnema setup antigravity
```

To install globally for all repositories in `~/.gemini/config/hooks.json` (respects `GEMINI_CONFIG_DIR`):

```bash
mnema setup antigravity --user
```

## Hooks Wired

Mnema installs under the `"mnema"` bundle key (preserving all sibling hook bundles and settings):

- `SessionStart`: returns `injectSteps` containing the compact boot card (`MEMORY_DATA_NOTICE` prepended for user hooks).
- `PreInvocation`: unwraps `<USER_REQUEST>` and monitors doc-read intent while skipping system wrappers.
- `PreToolUse` (`run_command|edit_file|write_file|read_file`): enforces the active guard and `docs_access` policy across shell commands and file edits/reads, queuing advisory notes for `PostInvocation`.
- `PostInvocation`: delivers non-blocking advisory guard notes cleanly into the turn.
- `Stop`: incrementally captures Antigravity session outcomes, scripts, and recurring failures.

## Cross-Platform & Untrusted-Repo Security

- **Project hooks (`.agents/hooks.json`):** Use a pure Node.js inline dispatcher safe under both Unix `sh -c` and Windows `cmd /c`, handling `.cmd` shims and oversized payloads (`>1 MiB` / `>64 MiB`) cleanly.
- **User hooks (`~/.gemini/config/hooks.json`):** Ignore untrusted `cwd`/env overrides, refuse symlinks, hard-linked writable files, pending recovery journals, and forged worktree pointers, and emit valid fail-open JSON even when `MNEMA_HOOKS_DISABLED=1`.
- **MCP:** Register `mnema-mcp` in your Antigravity MCP config (`"command": "mnema-mcp"` or `npx -y --package=mnema mnema-mcp`) to call `mnema_search`, `mnema_guard`, `mnema_record`, and `mnema_review` directly.
