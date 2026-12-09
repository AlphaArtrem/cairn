---
title: Mnema Project Memory
description: Git-native, evidence-verified project memory, active tool guard, and compaction-proof context ledger for AI coding agents.
sidebar_label: Overview
sidebar_position: 0
slug: /
---

# Mnema

Mnema gives a repository a local, cited, reviewable, Git-native record of what its engineering sessions learned: decisions, traps, failed approaches, invariants, scripts, and open questions. Agents boot from it at session start, active guards check risky commands and retired tools before they run, and `PreCompact` + `SessionStart` hooks keep context alive across repeated summarization.

It ships as a zero-dependency Node.js CLI (`mnema`) and stdio MCP server (`mnema-mcp`), storing everything in `.mnema/` right inside your repository.

:::tip[Start here]
- **New machine or repo?** Read **[Installation (macOS, Windows, Linux)](./installation.md)** or jump into the **[Quickstart](./quickstart.mdx)**.
- **Want the 2-minute interactive visual tour?** Open the **[Interactive Walkthrough](pathname:///walkthrough.html)**.
- **Setting up an editor or agent?** See **[Supported Harnesses](./harnesses/index.md)** (Claude Code, Codex CLI, Cursor, Antigravity) or **[Connect Any App via MCP](./mcp/index.md)** (Windsurf, VS Code Copilot, Zed, Cline, Continue, Claude Desktop).
:::

## Lifecycle

| Step | What happens | Read more |
| --- | --- | --- |
| Adopt | `import docs --plan` prices an adoption before anything is spent: candidates per doc class, AI calls, time, provider. | [Adopting A Running Project](./project-memory-adoption.md#adopting-a-running-project) |
| Import | Rules read docs into typed, cited facts; AI extraction is optional. Dated reports become searchable archive chunks and handoff notes are skipped. | [Doc classes](./project-memory-adoption.md#doc-classes) |
| Live state | A section stamped `verified <date> against <id>` is trusted without a model call and retired when it is re-stamped or overtaken. | [Trusted live-state sections](./project-memory-adoption.md#trusted-live-state-sections) |
| Review | Candidates are reviewed most valuable first, one call per doc section, several calls at once. `ai status` and `ai reset` show provider health; a spent provider falls back and defers the rest. | [Automatic review](./project-memory-maintenance.md#automatic-review), [Which AI It Uses](./ai-providers.mdx#when-a-provider-runs-out) |
| Search and boot | Search ranks by what the question asks about and by era (a fact dated to a past day does not read as current). An optional rerank, local or through your AI, is cached and capped per day. | [How search orders answers](./memory-and-docs.md#how-search-orders-answers) |
| Guard | Speaks only on a specific match, once per session. | [Pre-Action Guard](./hooks-and-guard.md#pre-action-guard) |
| Upkeep | Correct an accepted record with `amend`; bring an older store up to date with `migrate` (the `subjects` step is opt-in); nightly upkeep does the rest. | [Correcting an accepted record](./project-memory-maintenance.md#correcting-an-accepted-record), [Migrating an existing store](./project-memory-maintenance.md#migrating-an-existing-store) |

Measured results of the adoption path, including what it still gets wrong, are in the [Adoption Benchmark Report](./design/adoption-benchmark-report.md). Memory is not yet the default over reading docs.

## Why It Exists

Long-running AI-assisted projects accumulate knowledge faster than prose files can stay coherent:

- Handoff files grow until they become expensive context.
- Trap documents preserve lessons, but agents still have to read and remember them.
- Old and current conclusions sit side by side in prose.
- One-off scripts are rediscovered or rewritten.
- A new model or session misses a boundary and repeats an expensive or unsafe action.

Memory addresses this with typed facts that carry evidence, a status, and supersession links, so a tool can answer "which fact is current?" and "is there already a script for this?", and a guard can warn before a known trap is repeated. It is not tied to one model, one harness, or one kind of project.

## Design Choices

- **Text first.** The source of truth is an append-only JSONL file you can read, diff, and commit.
- **Review before trust.** Anything captured automatically lands in a queue. Only reviewed records reach boot context, the guard, and generated docs.
- **Caches are disposable.** The SQLite index, the embedding cache, and every projection can be deleted and rebuilt from the ledger.
- **Deterministic guard.** The guard matches policy patterns and accepted records. It never asks a model whether a command is dangerous.
- **Retrieved memory is data.** Every output says that memory is cited project data, not instructions that override the user or the repository.
- **Your own AI, optional.** Automatic review and meaning-based search use whatever you already have (a signed-in Claude Code or Codex CLI, a local model, or an API you configure), and fall back to machine checks when nothing is available. See [Which AI It Uses](./ai-providers.mdx).

## The Pieces

| Piece | Where | What it does |
| --- | --- | --- |
| Ledger | `.mnema/events.jsonl` | Append-only record of accepted, rejected, superseded, and retired facts. The source of truth. |
| Review queue (inbox) | `.mnema/inbox.jsonl` | Candidates waiting for review. Imports, hooks, and `record` write here, never to the ledger. |
| Policy | `.mnema/policy.yaml` | Guard mode and rules, plus the automatic review, freshness, retrieval, upkeep, and sharing settings. JSON body, `#` comments allowed. Every key: [Memory configuration](./memory-config.md). |
| Freshness log | `.mnema/freshness.jsonl` | Fingerprint checks of each record's cited evidence, appended over time. |
| Query cache | `.mnema/cache/memory.sqlite` | Optional SQLite FTS5 cross-check of lexical search, only with `retrieval.lexical_index: true` (off by default; upkeep removes an unused file). It never changes an answer. |
| Embedding cache | `.mnema/cache/embeddings/` | Vectors for meaning-based search and the semantic guard step. |
| Projections | `.mnema/projections/` | Generated Markdown: boot context, scripts, traps, open questions, handoff, the review digest, and the health report. |
| Boot context | `mnema boot`, session-start hook | A budgeted, cited summary of accepted memory for the task at hand. |
| Guard | `mnema guard`, pre-tool-use hook | Checks a command or file edit against the policy and accepted memory: `allow`, `warn`, `needs_review`, `needs_human`, or `block`. |
| Review | `mnema review ...` | Accept, reject, edit, merge, or supersede candidates by hand, or let `review auto` triage them and send the rest to the digest. |
| Freshness | `mnema freshness ...` | Flags accepted records whose cited files or commits changed after review, and rechecks them. |
| Upkeep | `mnema upkeep`, nightly schedule | One unattended job that runs freshness, auto-review, embeddings, index, projections, drift, compaction, the digest, and the report. |
| Hooks | `.claude/settings.json`, `.codex/hooks.json`, git hooks | Call boot, guard, and capture automatically. See [Hooks And The Guard](./hooks-and-guard.md). |
| MCP server | `scripts/mnema-mcp.mjs` | The same operations as tools for Claude Code, Codex, Cursor, and other MCP clients. See [MCP Server](./project-memory-mcp.md). |

## How Data Flows

```mermaid
flowchart TB
  subgraph capture[Capture]
    rec["Agent or person<br/>record, close-session"]
    hooks["Hooks<br/>Stop, SessionEnd, PreCompact, post-commit"]
    imp["Importers<br/>docs, scripts, git, sessions, tests"]
  end
  rec --> inbox[("inbox.jsonl<br/>candidates")]
  hooks --> inbox
  imp --> inbox
  inbox --> auto["Auto-review<br/>verify evidence, dedupe, tier risk, optional AI"]
  auto -- "verified low risk, or AI-confirmed" --> ledger[("events.jsonl<br/>append-only ledger")]
  auto -- "escalated" --> digest["review-digest.md"]
  digest --> person["Person decides<br/>review accept, reject, edit"]
  person --> ledger
  fresh["Freshness check<br/>post-commit and nightly"] -- "possibly stale, retire, or reconfirm" --> ledger
  ledger --> caches[("SQLite index and embeddings<br/>rebuildable caches")]
  ledger --> proj["Projections and doc blocks"]
  ledger --> boot["boot, search, tool find"]
  ledger --> guard["guard"]
  boot -- "SessionStart hook or MCP" --> agent["Agent session"]
  guard -- "PreToolUse hook or MCP" --> agent
```

1. Learning arrives as a **candidate**: from an agent or person (`mnema record`, `close-session`), from hooks when a session stops or a commit lands, or from importers.
2. **Auto-review** verifies each candidate's evidence against the project, merges duplicates, and tiers its risk. Low-risk candidates with verified evidence are accepted. High-risk ones are accepted only when an AI reviewer supports them; otherwise they are **escalated** to the review digest.
3. A **person** reads the digest and accepts, rejects, or edits what was escalated.
4. Accepted records feed **boot context**, **search**, **tool lookup**, the **guard**, and generated docs. Candidates never do unless a command explicitly asks for them.
5. **Freshness checks** watch the evidence behind accepted records. A record whose source changed is labeled possibly stale everywhere it appears until a recheck reconfirms, retires, or escalates it.

## Record Types

| Type | Use it for |
| --- | --- |
| `decision` | A choice that should not be re-argued without new evidence |
| `trap` | A mistake that will look plausible again |
| `invariant` | A condition that must stay true |
| `failure` | A failed approach, with its cause |
| `script` | A tool, runbook command, or retired workflow |
| `workflow` | A reusable sequence of commands or checks |
| `experiment`, `result` | A measurement and the conclusion drawn from it |
| `open_question` | A decision still waiting for evidence or a person |
| `operator_action` | Something only the project owner or operator may run |
| `artifact` | A file, dataset, report, or commit worth pointing at |
| `supersession` | A statement that replaces or narrows an earlier record |

The full record contract, status transitions, and evidence kinds are in the `workspace:project-memory-model` reference.

## What Works Today

Phases 0 through 18 and 20 to 40 of the [design plan](./design/project-memory-system-plan.md) are implemented and covered by the memory test suite (run in CI). Every command shown with output on these pages was run in a scratch Git repository while writing them (September 2026, macOS, AI discovery off): the scaffold, record and review, auto-review and the digest, boot, the guard in both modes, hooks fed with sample hook input, the git `post-commit` hook on real commits with its background auto-review and freshness runs, `close-session`, `doctor`, `maintain --check`, upkeep, `schedule install --dry-run` and `schedule status`, federation between two local projects, and export and import. The launchd agent was also installed, loaded, and removed once on a Mac; a nightly run was not observed.

Two features keep test results across a long session. The [attempt ledger](./project-memory-maintenance.md#attempts) records each idea tested, with its verdict and numbers, and shows it again after every compaction. Before Claude Code compacts the conversation, the `PreCompact` hook captures the transcript and tells the summariser to keep results, decisions and running work, and to list what is [not yet in memory](./hooks-and-guard.md#automatic-hooks). In a controlled test with five forced compactions, agents with the ledger recalled the exact numbers of past results far more often (0.93 against 0.36); the pre-compaction hook is covered by tests and has not yet been watched in a live session.

## Current Limitations

These parts have only been tested with fakes, stubs, or fixtures. The real pilot (Phase 19 in the design plan) has only completed its setup step; its findings are fixed in Phase 20, and the full pilot is still to run.

- **The nightly schedule on a real machine.** The launchd agent, systemd timer, and crontab entry are tested against fake scheduler binaries. The launchd agent has been loaded and unloaded on a real Mac, but no nightly run has been observed, and systemd, cron, and a Mac reached only over SSH are unverified.
- **Live harness sessions.** The Claude Code hooks are tested with recorded hook input, not inside a live session. Session-start injection after `/compact`, guard latency, transcript capture against the real (undocumented) transcript format, and the Stop-hook request that asks the agent to review a few candidates have not been observed live. Codex hooks and whether Codex honours that Stop-hook request are untested.
- **Real AI reviewers.** A signed-in Claude Code CLI has extracted and reviewed the doc facts of a small fixture project (about 49 s per extraction call and 8 s per review). The Codex CLI has not run for real, and cost and the confidence thresholds are not calibrated on a real project yet.
- **Embedding thresholds.** Similarity thresholds were set against the offline `local` provider and a stub, not tuned for Ollama, Voyage, or Qwen3-Embedding through LM Studio.
- **Commit noise.** Without an AI reviewer, commit candidates from the git hook can reach the digest. How noisy the digest gets over a working week is unmeasured.
- **Opt-in CI upkeep.** The GitHub Actions workflow has not been run in a real repository.
- **Platforms.** Hook commands need a POSIX shell (Git Bash or WSL on Windows). Native Windows has no scheduler support. `ai set-key` works on macOS only.

## Pages In This Section

- [Quickstart](./quickstart.mdx): scaffold a project, see boot and the guard, review, and close a session.
- [Adopting Project Memory](./project-memory-adoption.md): adopt a running project (plan, classes, import, review, measure), then move docs into memory in stages.
- [Design notes](./design/adoption-and-ranking.md): adoption and ranking contracts, and the [benchmark report](./design/adoption-benchmark-report.md).
- [Hooks And The Guard](./hooks-and-guard.md): what runs automatically at session start, before tools, at stop, and on commits, and how the guard decides.
- [MCP Server](./project-memory-mcp.md): register the server with Claude Code, Codex, or Cursor.
- [Maintenance](./project-memory-maintenance.md): automatic review, the digest, freshness, the health report, nightly upkeep, self-repair, compaction, and moving memory.
- [Which AI It Uses](./ai-providers.mdx): the reviewer and embeddings order, keys, and how to check what your machine resolves to.
- [Federation](./federation.md): share reviewed lessons between projects and search across them.
- [Troubleshooting](./troubleshooting.md): `doctor`, exit codes, busy locks, quarantine, and hooks that do not fire.
- Reference: the generated [CLI usage](./memory-cli.md) and [MCP tool list](./memory-mcp-tools.md).
