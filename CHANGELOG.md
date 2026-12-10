# Changelog

All notable changes to Mnema are listed here. Dates use YYYY-MM-DD.

## 0.1.0 — unreleased

First public release.

### Added

- Antigravity CLI (`agy`) as an AI reviewer, next to Claude Code and Codex. It runs headless (`agy -p --output-format json --mode plan`) in a throwaway folder. It is used only when picked (`--ai agy-cli`), because its tools cannot be switched off.
- LM Studio and Ollama as AI reviewers through their OpenAI-compatible endpoints, picked after the coding-agent CLIs.
- Detection of installed agent CLIs, desktop apps, local model servers and API key names (`lib/memory/setup-detect.mjs`).
- MCP server setup for Claude Code (`.mcp.json`), Claude Desktop, Codex CLI and the Codex/ChatGPT desktop app (`config.toml`), Gemini CLI, Antigravity, VS Code (`.vscode/mcp.json`) and Copilot instructions (`lib/memory/mcp-install.mjs`).
- One interactive walkthrough (`docs/public/walkthrough.html`), served by the docs site, with the Mnema logo and links to GitHub and the live docs.

### Changed

- AI review and semantic search are on by default, even when `policy.yaml` has no section for them. Offline, logged out or out of quota, Mnema falls back to its built-in offline methods without errors. Set `auto_review.ai.provider: none` or `retrieval.adapters.embeddings.enabled: false` to turn them off.
- AI provider order in `auto` mode: configured endpoint, Claude Code CLI, Codex CLI, LM Studio, Ollama, then no AI.
- Embeddings in `auto` mode: configured endpoint, LM Studio, Ollama, then the built-in offline method. Voyage is used only when picked.
- `mnema setup` is an interactive installer: it detects your apps, CLIs, local model servers and current settings, asks a few questions, and can be re-run to change or remove anything. `--yes`, `--apps`, `--status`, `--dry-run` and `--json` cover scripted use. `mnema init` continues into it on a terminal.
- `mnema hooks uninstall --targets cursor` also removes the Cursor MCP entry and rule, and uninstalling one app no longer removes the command shim that other apps still use.
- `mnema init` only continues into setup on an interactive terminal; in scripts it prints a hint (use `mnema init --yes` to apply setup defaults). `init --json` output stays pure JSON.
- On Windows, MCP entries launch `node.exe` with an absolute script path instead of `cmd /c`, so folders with spaces, `&` or `%` work.
- `mnema setup` exits 1 when a step is skipped because of a problem (for example an invalid config file).
- Docs use plain language; internal phase numbers and codenames are gone.
- Session capture understands Codex's code mode (Codex 0.173+), where tools run from one script call: commands, failures and edited files are read from Codex's completed-item events, so the Stop hook records new scripts and lasting failures again.
- Session capture reads Cursor agent transcripts, so Cursor's `stop` hook records new scripts and edited files (Cursor transcripts carry no tool results, so failures are not captured from Cursor).
- Setup detects Cursor's macOS app under its newer name, Grok Build.app.
- Antigravity's MCP entry goes to `~/.gemini/config/mcp_config.json`, the file the Antigravity 2.x app and the `agy` CLI read. The old `~/.gemini/antigravity/` path is no longer read by either.
- An empty MCP config file (Antigravity creates one) is filled in, not refused as invalid JSON.
- Antigravity session capture ignores file writes that a hook denied or that failed, so they no longer show up as new scripts.
- MCP entries for a development checkout use the stable `node` link on PATH (for example `/opt/homebrew/bin/node`) when it is the same binary, so a Homebrew Node upgrade no longer breaks them.
- `mnema ai status --help` and the docs list the current reviewer and embeddings order.
- The concurrency test uses the offline embedder for its auto-review step and accepts a candidate that auto-review already merged, so it no longer depends on which local model servers the machine runs or on worker timing.
