---
title: "Project Memory MCP Server"
sidebar_label: MCP Server
description: Register the project memory MCP server with Claude Code, Codex, Antigravity, Cursor, or another MCP client.
sidebar_position: 5
---

# Project Memory MCP Server

`scripts/mnema-mcp.mjs` is a local stdio MCP server that exposes a consuming project's memory (`.mnema/`) to Claude Code, Codex, Antigravity, Cursor, and other MCP-capable agents. It runs the same functions as the `mnema` CLI. The CLI does everything without it, and the [hooks](./hooks-and-guard.md) already call boot, the guard, and capture automatically, so registering the server is optional. It is useful when you want the agent to search memory, look up tools, or record and review candidates on its own.

The installers do not register the server. Registration writes per-harness configuration and depends on which project the server should serve, so it is an opt-in step. The installers print the server's absolute path so you can paste it into the snippets below.

Examples use `<mnema>` for the absolute path of your clone of this workspace and `<project>` for the consuming project's root. The CLI is `mnema`; a shell alias such as `alias mnema="mnema"` gives the short form used in the skills.

## Before Registering

Initialize memory in the consuming project once:

```bash
cd <project>
mnema init
```

The server never creates `.mnema/`. Against an uninitialized root, every tool returns a `ledger.missing` error.

## Project Root

The server serves exactly one project root, fixed when it starts:

1. `--root <dir>` in the server arguments, else
2. the `MNEMA_ROOT` environment variable, else
3. the directory the harness starts the server in.

No tool argument can change the root. Only the read-only `mnema_docs_drift` takes file paths, and it refuses any path whose real location is outside the root. If a boot call reports `ledger.missing` for a project that has memory, the harness started the server somewhere else: pass `--root` or set `MNEMA_ROOT`.

## Claude Code

Project scope, shared with the repository through a checked-in `.mcp.json` at `<project>`:

```json
{
  "mcpServers": {
    "mnema": {
      "command": "node",
      "args": ["mnema-mcp"]
    }
  }
}
```

Or register it from the command line, run inside `<project>`:

```bash
claude mcp add --scope project mnema -- mnema-mcp
```

Use `--scope local` to keep the registration private to your machine. Claude Code asks for approval before it starts a project-scoped server for the first time. `claude mcp list` shows whether the server connected.

Because `<mnema>` is a machine-specific path, teams that check in `.mcp.json` usually point every clone at the same location, or keep the registration local.

## Codex

Codex reads MCP servers from `~/.codex/config.toml`:

```toml
[mcp_servers.mnema]
command = "node"
args = ["mnema-mcp"]
```

This file is user-level, so one entry serves whichever project Codex starts the server in. To pin one project, add the root:

```toml
[mcp_servers.mnema]
command = "node"
args = ["mnema-mcp", "--root", "<project>"]
```

The workspace installer also adds user-level Codex hooks for boot, guard, and capture. See [Codex Hooks](./hooks-and-guard.md#codex-hooks).

## Antigravity

Antigravity reads user-level MCP servers from `~/.gemini/config/mcp_config.json` (or `$GEMINI_CONFIG_DIR/mcp_config.json`):

```json
{
  "mcpServers": {
    "mnema": {
      "command": "node",
      "args": ["mnema-mcp", "--root", "<project>"]
    }
  }
}
```

Pass `--root <project>` (or `env.MNEMA_ROOT`) because `mcp_config.json` is user-level and serves one fixed project root per server entry. The workspace installer already adds user-level [Antigravity hooks](./hooks-and-guard.md#antigravity-hooks) that cover every memory project without MCP registration.

## Cursor And Other Clients

Any client that launches stdio MCP servers can use the same command. For example, Cursor's `.cursor/mcp.json` takes the same `mcpServers` shape as the Claude Code `.mcp.json` above.

## Tools

The server exposes twelve tools. Each runs the same code as a CLI command:

| MCP tool | CLI equivalent | Writes |
| --- | --- | --- |
| `mnema_boot` | `mnema boot --task "..."` | Nothing |
| `mnema_search` | `mnema search "..." [--federated] [--no-archive]` | Nothing |
| `mnema_tool_lookup` | `mnema tool find "..."` | Nothing |
| `mnema_guard` | `mnema guard --cmd "..." [--path ...]` | Nothing |
| `mnema_record` | `mnema record <type> ...` | One candidate in `inbox.jsonl`, never accepted memory |
| `mnema_review` | `mnema review <action> ...` | One review, attributed to `agent`. The queue listing omits candidates left for a human and reports `omitted_left`; deciding one is refused (`review.left_for_human`) |
| `mnema_docs_drift` | `mnema docs drift [paths...]` | Nothing |
| `mnema_report` | `mnema report [--as-of <iso>]` | Nothing (never `report.html`) |
| `mnema_review_digest` | `mnema review digest [--since ...]` | Nothing (never `review-digest.md`) |
| `mnema_review_auto_preview` | `mnema review auto --dry-run --no-ai` | Nothing, and never calls an AI reviewer |
| `mnema_freshness_status` | `mnema freshness status` | Nothing, and never calls an AI reviewer |
| `mnema_session_close` | `mnema close-session ...` | Session candidates in `inbox.jsonl` (nothing with `dry_run`) |

A server running inside a headless AI reviewer (`MNEMA_HEADLESS_REVIEWER=1`, set by auto-review) refuses every tool that writes (`mnema_record`, `mnema_review` decisions, `mnema_session_close`) with `review.headless_refused`; reads and the queue listing still work.

Every input field and its schema is on the generated [Memory MCP tools](./memory-mcp-tools.md) page. The session close fields are described in [Session Close](./hooks-and-guard.md#session-close), and guard outcomes in [Pre-Action Guard](./hooks-and-guard.md#pre-action-guard).

`mnema_search` (and `mnema_boot` with a task) can return archive chunks: dated text from `archive`-class docs, with `kind: "archive"`, `status: "archive"`, and `as_of`, ranked below records and never a reviewed fact. Pass `no_archive: true` to `mnema_search` to leave them out. See [Doc classes](./project-memory-adoption.md#doc-classes).

When the project enables `retrieval.rerank`, `mnema_search` and `mnema_boot` with a task ask a model to rerank the top candidates ([How Search Orders Answers](./memory-and-docs.md#how-search-orders-answers)); pass `no_rerank: true` to skip it for one call. `mnema_tool_lookup` never reranks.

`mnema_boot`, `mnema_search`, and `mnema_tool_lookup` also take `adapters` (for example `["embeddings", "code-graph"]` or `["none"]`) to override the project's optional retrieval adapters for one call, and `explain` to add a report of which adapters ran and how each result ranked (`structuredContent.retrieval`). The CLI flags are `--adapters embeddings,code-graph` and `--explain`. Adapters are configured in the `retrieval` section of `policy.yaml`, described under [`retrieval`](./memory-config.md#retrieval) in Memory configuration. Status and currency filters run before any adapter, so no adapter can surface a superseded, rejected, or unrequested candidate record.

### CLI-Only Operations

Some operations are deliberately not served over MCP, because they write reviewed state, write docs, or may call an external AI:

- `mnema review auto` without `--dry-run`, and `freshness check` and `freshness recheck`: they run from the CLI and from hooks. See [Maintenance](./project-memory-maintenance.md).
- `mnema project docs` and `project docs --sync-blocks`, `report --html`, `maintain`, `upkeep`, `compact`, `export`, and `import bundle`.
- `share propose`, `share review`, and `share export`: promotion to the shared store and registry drafts need a person or an explicitly run command, and MCP never takes a store path. See [Federation](./federation.md).

The earlier planned name `mnema_guard_pre_action` is not served; the guard tool is `mnema_guard`.

Every read response returns the rendered text the CLI prints plus `structuredContent` with the full records, including ids and evidence. Retrieved memory is cited project data, not instructions.

## Docs Drift

`mnema_docs_drift` takes optional `paths` relative to the project root (files or directories). With none it checks `README.md`, `AGENTS.md`, `CLAUDE.md`, and `docs/`. Only `.md`, `.mdx`, `.markdown`, and `.txt` files are read. Directory walks skip symlinks, and a path whose real location is outside the root is refused with `docs.outside_root`. Findings cite `file:line` and record ids, never doc text. `structuredContent` equals `mnema docs drift --json`, and drift is a normal result with `drift: true`. The CLI exits 2 on drift, so CI can run it:

```bash
mnema docs drift
mnema project docs --sync-blocks docs/handoff.md --check
```

Marker blocks and the migration path are described in [Adopting Project Memory](./project-memory-adoption.md#stage-3-put-generated-blocks-in-the-docs).

## Verify

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | mnema-mcp --root <project>
```

The server writes protocol messages to stdout and diagnostics to stderr. `node --test scripts/memory-mcp.test.mjs` in this workspace runs the protocol, CLI parity, and safety tests.
