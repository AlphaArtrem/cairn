---
title: Codex CLI
description: What mnema setup writes for the Codex CLI, and how to remove it.
sidebar_position: 2
---

# Codex CLI

```bash
npx mnema setup --apps codex
```

The ChatGPT / Codex desktop app shares the Codex config file; see [Other apps](./other-apps.md#chatgpt--codex-desktop).

## What setup writes

| File | What |
| --- | --- |
| `.codex/hooks.json` (project) or `$CODEX_HOME/hooks.json`, default `~/.codex/hooks.json` (`--scope user`) | Mnema's hooks, with a POSIX command and a PowerShell command for Windows. |
| `.codex/config.toml` (project) or `$CODEX_HOME/config.toml`, default `~/.codex/config.toml` | One block between `# >>> mnema mcp (managed by mnema setup)` and `# <<< mnema mcp`, containing `[mcp_servers.mnema]`. |

If you already have your own `[mcp_servers.mnema]` table, setup leaves it alone and warns.

The hooks:

- `SessionStart` (startup, resume, clear, compact, fork): adds the boot card.
- `UserPromptSubmit`: notices reads of docs you did not ask for.
- `PreToolUse` (`Bash`, `apply_patch`, `Edit`, `Write`, `Read`, `Grep`, `Glob`, `exec_command`, `shell`, `local_shell`): runs the guard.
- `Stop`: captures session outcomes (Codex limits `SessionEnd`).
- `PreCompact`: saves unrecorded state before the chat is compacted.
- `SubagentStart`: gives child agents a small boot card.

:::info[Codex asks you to review hooks]
When hooks are added or changed, Codex asks you once in `/hooks` to approve them.
:::

## Remove it

Re-run `mnema setup`, deselect Codex and confirm. Or run `mnema hooks uninstall --targets codex` and delete the block between the `mnema mcp` marker lines in `config.toml`.
