---
title: Installation (macOS, Windows, Linux)
description: Install Mnema globally or per project on macOS, Windows, and Linux with zero runtime dependencies.
sidebar_position: 1
---

# Installing Mnema

Mnema has **zero third-party runtime dependencies** and runs anywhere Node.js `>=22.5.0` and Git are installed. It uses Node's built-in `node:sqlite`, `node:crypto`, and filesystem APIs directly.

## Prerequisites

| Requirement | Minimum Version | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>=22.5.0` | Required for built-in `node:sqlite` support (`node --version` to verify) |
| **Git** | Any modern Git (`>=2.25`) | Used for worktree resolution, `post-commit` freshness checks, and `mnema-ledger` merges |

---

## Option 1: Install Globally (Recommended)

Installing globally puts `mnema` and `mnema-mcp` on your `PATH`, which gives every repository fast local hooks and lets MCP clients launch `mnema-mcp` cleanly without temporary `npx` cache paths.

```bash
npm install -g mnema
```

Verify both binaries are available:

```bash
mnema --help
mnema-mcp --help
```

Initialize any Git repository and wire your coding tools:

```bash
cd path/to/your-repo
mnema init
mnema setup all
```

---

## Option 2: Zero-Install via `npx`

You can initialize and configure repositories without installing globally first:

```bash
cd path/to/your-repo
npx mnema init
npx mnema setup claude
```

:::tip[Tip on ephemeral `npx` paths]
When you run `mnema setup` from `npx`, Cursor MCP configs automatically write `{ "command": "npx", "args": ["-y", "--package=mnema", "mnema-mcp", ...] }` instead of baking a temporary `_npx` cache path. If you later run `npm install -g mnema` and want pinned native hooks, re-run `mnema setup <tool>`.
:::

---

## Option 3: Install From GitHub

```bash
# Run once directly from GitHub
npx github:AlphaArtrem/mnema init

# Or install globally from GitHub
npm install -g github:AlphaArtrem/mnema
```

---

## Platform-Specific Notes

### macOS

- **Shell:** Works out of the box in `zsh` / `bash`.
- **Node path for background schedulers:** Mnema automatically prefers stable Homebrew (`opt/homebrew/bin/node` / `usr/local/bin/node`) symlinks over versioned Cellar paths when registering `launchd` jobs.
- **Secrets:** Optional API keys can be stored in the macOS login Keychain via `mnema ai set-key <ENV_VAR>` instead of plaintext environment files.

### Linux

- **Shell & file watching:** Works natively across Ubuntu, Debian, Fedora, Arch, and containers with Node `>=22.5` and Git.
- **Scheduled upkeep:** `mnema schedule install` automatically configures a `systemd` user timer when available, or falls back cleanly to `crontab`.

### Windows (PowerShell, `cmd.exe`, Git Bash, and WSL)

Mnema supports Windows natively without requiring WSL for core workflows:

- **Home directory resolution:** User-level installers resolve `%USERPROFILE%` when `$HOME` is unset across `.claude\settings.json`, `.codex\hooks.json`, `.cursor\hooks.json`, `.cursor\mcp.json`, and `.gemini\config\hooks.json`.
- **Codex CLI hooks:** Project and user Codex configs include both `command` (POSIX) and `commandWindows` (PowerShell), automatically handling pinned `.git/mnema-bin` shims, `Get-Command mnema`, and `%USERPROFILE%\.agents\bin\mnema.cmd`.
- **Cursor & Antigravity hooks:** Windows user hooks emit fail-open `cmd /c` wrappers (`if exist ... else echo ...`), and project hooks run cross-platform `node -e` dispatchers that handle `.cmd` npm shims cleanly.
- **Claude Code on Windows:** Claude Code executes its command hooks through Git Bash. Ensure Git for Windows (`bash` + `git`) and Node `>=22.5` are on your `PATH`, or use WSL.

---

## Next Steps

- Choose your integration guide under **[Supported Harnesses](./harnesses/index.md)**.
- Connect editors without native hooks via **[Connect Any App via MCP](./mcp/index.md)**.
- Follow the hands-on **[Quickstart](./quickstart.mdx)** to record and review your first project memories.
