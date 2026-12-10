---
title: Supported Apps
description: Which AI coding apps Mnema connects to, what each gets, and what setup writes.
sidebar_position: 0
---

# Supported apps

`mnema setup` detects the apps on your machine and connects them. All of them read the same `.mnema/` memory in your repository, so you can switch tools, or mix tools across a team, without losing context.

Three things can be connected, depending on the app:

- **Hooks** run automatically: they give the agent the boot card at session start, run the guard before commands and edits, and save outcomes when a session ends or the chat is compacted.
- **MCP** (the Model Context Protocol) is a standard way for an app to call tools. Mnema's MCP server, `mnema-mcp`, lets the agent search memory, run the guard, record facts and review notes on demand.
- **Instructions** are a short block in the app's instruction file that tells the agent to use Mnema.

| App | Hooks | MCP | Instructions | Page |
| :--- | :---: | :---: | :--- | :--- |
| Claude Code (CLI) | Yes | Yes | `CLAUDE.md` | [Claude Code](./claude-code.md) |
| Claude Desktop | - | Yes | - | [Other apps](./other-apps.md#claude-desktop) |
| Codex CLI | Yes | Yes | `AGENTS.md` | [Codex CLI](./codex.md) |
| ChatGPT / Codex desktop | - | Yes | - | [Other apps](./other-apps.md#chatgpt--codex-desktop) |
| Gemini CLI | - | Yes | - | [Other apps](./other-apps.md#gemini-cli) |
| Antigravity (CLI and desktop) | Yes | Yes | `.agents/rules` | [Antigravity](./antigravity.md) |
| Cursor | Yes | Yes | `.cursor/rules/mnema.mdc` | [Cursor](./cursor.md) |
| VS Code / GitHub Copilot | - | Yes | `.github/copilot-instructions.md` | [Other apps](./other-apps.md#vs-code-and-github-copilot) |
| Any stdio MCP client | - | Yes | - | [Other apps](./other-apps.md#any-other-mcp-client) |
| Git | `post-commit` hook, merge driver | - | - | below |

## Project or user scope

- **Project (default).** Config files go inside the repository, with no machine-specific paths in the hook files, so teammates get Mnema when they clone.
- **User (`--scope user`).** Config goes into your home directory and applies to every project. User hooks only act in repositories that have a `.mnema/` folder.

Desktop apps have a single config file, so they always use the user file and point at one project with `--root`. Setup never silently repoints an entry that names another project; see [Other apps](./other-apps.md#claude-desktop).

## Git hooks

`mnema setup` also installs a `post-commit` hook (imports each commit as a note and rechecks facts that cite changed files) and a merge driver named `mnema-ledger`, wired through `.gitattributes`, so concurrent branch edits to `.mnema/*.jsonl` merge by record ID. Remove the hook with `mnema hooks uninstall --targets git`.

## Removing an app

Re-run `mnema setup`, deselect the app and confirm: only Mnema's own entries are removed and your other settings stay. Each page lists the exact files. Every user-level file is backed up once as `<file>.mnema-backup` before the first change.
