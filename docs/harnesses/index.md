---
title: Supported Harnesses Overview
description: Compare Mnema hook, MCP, and rule integrations across Claude Code, Codex CLI, Cursor, Antigravity, and Git.
sidebar_position: 0
---

# Supported Harnesses

Mnema uses a single `.mnema/` JSONL ledger checked into your Git repository and adapts natively to the lifecycle events, config formats, and security boundaries of every major AI coding harness. You can switch between tools on the same branch—or mix tools across teammates—without losing context.

## Capability Matrix

| Harness | Setup Command | Lifecycle Hooks | MCP Server | Instruction Rules |
| :--- | :--- | :--- | :--- | :--- |
| **[Claude Code](./claude-code.md)** | `mnema setup claude` | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`, `SessionEnd`, `PreCompact`, `SubagentStart` | `mnema-mcp` | `CLAUDE.md` |
| **[Codex CLI](./codex.md)** | `mnema setup codex` | `SessionStart` (`fork`/`compact`), `UserPromptSubmit`, `PreToolUse` (`Bash`/`apply_patch`/`exec_command`), `Stop`, `PreCompact`, `SubagentStart` | `mnema-mcp` | `AGENTS.md` |
| **[Cursor](./cursor.md)** | `mnema setup cursor` | `sessionStart`, `beforeShellExecution` (`allow`/`ask`/`deny`), `preCompact`, `stop` | `.cursor/mcp.json` | `.cursor/rules/mnema.mdc` (`alwaysApply`) |
| **[Antigravity](./antigravity.md)** | `mnema setup antigravity` | `SessionStart`, `PreInvocation`, `PreToolUse`, `PostInvocation`, `Stop` | `mnema-mcp` | `GEMINI.md` / `.agents/rules` |
| **Git** | `mnema setup git` | `post-commit`, optional `pre-commit`, custom `mnema-ledger` merge driver | — | `.gitattributes`, `.mnema/.gitignore` |
| **[Any MCP Client](../mcp/index.md)** | `mnema-mcp --root <dir>` | Manual tool calls (`mnema_boot`, `mnema_guard`, `mnema_session_close`) | Standard stdio JSON-RPC | Snippet for system/workspace rules |

## Project-Level vs. User-Level (`--user`)

Every harness supports both modes cleanly and avoids double-firing:

- **Project-level (default: `mnema setup <tool>`):** Writes repo-relative hook configs (`.claude/settings.json`, `.codex/hooks.json`, `.cursor/hooks.json`, `.agents/hooks.json`) with **no machine-specific absolute paths**, so your whole team inherits Mnema on `git clone`.
- **User-level (`mnema setup <tool> --user`):** Installs gated hooks into your home directory (`~/.claude/`, `~/.codex/`, `~/.cursor/`, `~/.gemini/config/`). Every invocation gates immediately on `.mnema/` existing in the repo and refuses untrusted symlinks, hard links, pending recovery journals, and forged worktree pointers.

To configure all supported harnesses and Git hooks at once:

```bash
mnema setup all
```
