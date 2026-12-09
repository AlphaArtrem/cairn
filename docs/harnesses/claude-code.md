---
title: Claude Code
description: Set up Mnema hooks, MCP server, and compaction replay for Claude Code.
sidebar_position: 1
---

# Using Mnema with Claude Code

## Quick Setup

From the root of an initialized Git repository:

```bash
mnema init
mnema setup claude
```

To enable Mnema globally across all repositories you open in Claude Code:

```bash
mnema setup claude --user
```

## What `setup claude` Installs

- **Config file:** `.claude/settings.json` (project) or `~/.claude/settings.json` (user, with automatic timestamped backup before editing).
- **Hooks wired:**
  - `SessionStart` (`startup|resume|clear|compact`): repairs team files if missing and injects the ~20-line memory card + live stage/handoff.
  - `UserPromptSubmit`: detects direct reads of unrequested human docs and enforces memory-first context rules.
  - `PreToolUse` (`Bash|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob`): runs the active guard (~115 ms p50) before execution and blocks/warns on retired scripts or protected commands/paths.
  - `Stop` & `SessionEnd`: incrementally captures newly run scripts and recurring shell failures.
  - `PreCompact` (`manual|auto`): flushes uncaptured session state and outputs a structured "Not yet in memory" reminder so exact metrics survive summarization.
  - `SubagentStart`: injects a compact project card into subagent sessions.

Existing hooks, plugins, and settings in `settings.json` are always preserved. Running `mnema setup claude --remove` removes only Mnema's entries.

## Adding MCP Tools (Optional)

Hooks run automatically without MCP. If you also want Claude to search memory, inspect records, or submit/review candidates on demand:

```bash
claude mcp add --scope project mnema -- mnema-mcp
```

Or if using a local checkout without global install:

```bash
claude mcp add --scope project mnema -- npx -y --package=mnema mnema-mcp
```

## Windows Notes

Claude Code executes command hooks inside Git Bash on Windows. Make sure Git for Windows and Node.js `>=22.5` are on your `PATH`. Project hook commands use POSIX checks and automatically resolve `MNEMA_BIN`, `.git/mnema-bin`, `mnema` on `PATH`, or `~/.agents/bin/mnema`.
