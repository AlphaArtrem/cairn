---
title: Codex CLI
description: Configure Mnema hooks, PowerShell Windows support, compaction replay, and MCP for OpenAI Codex CLI.
sidebar_position: 2
---

# Using Mnema with Codex CLI

## Quick Setup

```bash
mnema init
mnema setup codex
```

To enable Mnema globally across all repositories in Codex CLI (`$CODEX_HOME/hooks.json`, default `~/.codex/hooks.json`):

```bash
mnema setup codex --user
```

:::info[Codex Hook Review]
When Codex hooks are added or changed, Codex asks you once in `/hooks` to review the hook entries. Once approved per definition, every repository using Mnema works without repeated prompts.
:::

## Full Parity Events & Windows Support

Mnema installs full lifecycle parity in `.codex/hooks.json` with **both** `command` (POSIX macOS/Linux) and `commandWindows` (PowerShell on Windows):

- `SessionStart` (`startup|resume|clear|compact|fork`): injects project memory on new sessions, subagent/thread forks, and immediately after compaction.
- `UserPromptSubmit`: flags unrequested doc reads and tracks prompt turn context.
- `PreToolUse` (`Bash|apply_patch|Edit|Write|Read|Grep|Glob|exec_command|shell|local_shell`): guards both shell execution (`exec_command` / `Bash`) and patch edits (`apply_patch`).
- `Stop`: Codex caps `SessionEnd`, so Mnema performs incremental capture cleanly in `Stop`.
- `PreCompact` (`manual|auto`): flushes uncaptured turn data and reminds the summarizer what still needs recording before context compaction.
- `SubagentStart`: injects a lean boot card for child agents.

## Adding `mnema-mcp` to Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.mnema]
command = "mnema-mcp"
```

Or with `npx` if `mnema` is not installed globally (add `--root` only if running from outside the repository):

```toml
[mcp_servers.mnema]
command = "npx"
args = ["-y", "--package=mnema", "mnema-mcp"]
```
