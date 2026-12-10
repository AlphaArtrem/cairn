---
title: Other apps and MCP clients
description: Connect Claude Desktop, ChatGPT/Codex desktop, Gemini CLI, VS Code with Copilot, or any stdio MCP client to Mnema.
sidebar_position: 5
---

# Other apps and MCP clients

These apps have no Mnema hooks. They connect through the MCP server `mnema-mcp`, which lets the agent call tools such as `mnema_boot`, `mnema_search`, `mnema_guard`, `mnema_record` and `mnema_review`. Run `npx mnema setup` and pick them, or `npx mnema setup --apps claude-desktop,codex,chatgpt-desktop,gemini-cli,vscode`.

Setup writes this server entry (`command` plus `args`):

- from an `npx` run: `npx -y --package=mnema mnema-mcp --root <project>`
- with a global install: `mnema-mcp --root <project>`
- on Windows, the entry runs `node.exe` (found on your PATH) with the script directly, and for an `npx` install runs npm's `npx-cli.js` with that node. No shell is involved, so project folders with spaces, `&` or `%` work.
- project files and desktop apps always carry `--root <project>`. User-level files for command-line tools (`~/.codex/config.toml`, `~/.gemini/settings.json`) leave `--root` out, because they serve every project and the server uses the folder the tool is started in.
- desktop apps (Claude Desktop, Antigravity) start servers with a minimal PATH, so their entry uses the full path to `node` (found on your PATH) and to the Mnema script. For an `npx` install it uses the full path to `npx` and sets a safe `PATH`.

Setup refuses a config file that is not valid JSON instead of overwriting it, and backs up each user-level file once as `<file>.mnema-backup`.

## Claude Desktop

Writes `mcpServers.mnema` in:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

There is one file for the whole app, so the entry points at one project with `--root`. If the entry already points at a different project, `mnema setup --yes` keeps it and says so; pick the app in the wizard (or run `mnema setup --apps claude-desktop`) to repoint it here. Restart Claude Desktop afterwards.

## ChatGPT / Codex desktop

The Codex desktop app (inside ChatGPT) reads `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), the same file as the Codex CLI. Setup writes one managed `[mcp_servers.mnema]` block between `# >>> mnema mcp (managed by mnema setup)` and `# <<< mnema mcp`. See [Codex CLI](./codex.md).

## Gemini CLI

Writes `mcpServers.mnema` in `.gemini/settings.json` (project) or `~/.gemini/settings.json` (`--scope user`).

## VS Code and GitHub Copilot

Writes `.vscode/mcp.json` (project only):

```json
{
  "servers": {
    "mnema": { "type": "stdio", "command": "npx", "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/project"] }
  }
}
```

It also adds a managed block to `.github/copilot-instructions.md` that points Copilot at `AGENTS.md` and the Mnema boot card. For user scope, VS Code keeps servers in its own profile: use the **MCP: Add Server** command.

## Any other MCP client

Any client that launches stdio MCP servers (Windsurf, Zed, Cline, Continue, Roo Code and others) can use the same entry. Add it to that client's MCP config, usually under `mcpServers`:

```json
{
  "mcpServers": {
    "mnema": {
      "command": "npx",
      "args": ["-y", "--package=mnema", "mnema-mcp", "--root", "/path/to/project"]
    }
  }
}
```

With a global install, use `"command": "mnema-mcp"` and `"args": ["--root", "/path/to/project"]`. More in [Connect Any App via MCP](../mcp/index.md).

## Remove it

Re-run `mnema setup`, deselect the app and confirm. Or delete the `mnema` entry (and the `.github/copilot-instructions.md` block, if you use Copilot) by hand. Only Mnema's entries are touched; other servers stay.
