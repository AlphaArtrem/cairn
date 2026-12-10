# Changelog

All notable changes to Mnema are listed here. Dates use YYYY-MM-DD.

## 0.1.0 — unreleased

First public release.

### Added

- Antigravity CLI (`agy`) as an AI reviewer, next to Claude Code and Codex. It runs headless (`agy -p --output-format json --mode plan`) and reads the review request from a file in a throwaway folder.
- LM Studio and Ollama as AI reviewers through their OpenAI-compatible endpoints, picked after the coding-agent CLIs.
- Detection of installed agent CLIs, desktop apps, local model servers and API key names (`lib/memory/setup-detect.mjs`).
- MCP server setup for Claude Code (`.mcp.json`), Claude Desktop, Codex CLI and the Codex/ChatGPT desktop app (`config.toml`), Gemini CLI, Antigravity, VS Code (`.vscode/mcp.json`) and Copilot instructions (`lib/memory/mcp-install.mjs`).
- One interactive walkthrough (`docs/public/walkthrough.html`), served by the docs site, with the Mnema logo and links to GitHub and the live docs.

### Changed

- AI review and semantic search are on by default, even when `policy.yaml` has no section for them. Offline, logged out or out of quota, Mnema falls back to its built-in offline methods without errors. Set `auto_review.ai.provider: none` or `retrieval.adapters.embeddings.enabled: false` to turn them off.
- AI provider order in `auto` mode: configured endpoint, Claude Code CLI, Codex CLI, Antigravity CLI, LM Studio, Ollama, then no AI.
- Docs use plain language; internal phase numbers and codenames are gone.
