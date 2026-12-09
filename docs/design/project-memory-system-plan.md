---
title: "Project Memory System Plan"
sidebar_position: 1
---

# Project Memory System Plan

:::note
This plan is a design record. It predates the move of the documentation site to Docusaurus, so paths such as `content/tooling/...` and `content/project-onboarding/...` refer to the old layout. Those pages now live under `website/docs/` (for example `website/docs/project-memory/`).
:::

This plan describes a reusable Mnema project-memory system for AI-assisted engineering work across many repositories and many agent harnesses.

The goal is not to replace project documentation with another pile of generated notes. The goal is to make project learning durable, typed, cited, queryable, reviewable, and enforceable enough that agents stop re-deriving the same facts, recreating existing scripts, reopening closed conclusions, and repeating known mistakes.

## Implementation Status

Phases 0 through 18 are implemented in this workspace: the record contract and fixtures (0), the ledger and validator (1), the SQLite index and projections (2), importers and review (3), the MCP server and memory skills (4), the guard (5), session close (6), generated doc blocks and drift (7), optional retrieval adapters (8), the health report, maintenance, compaction, and bundles (9), sharing and federated search (10), the one-command scaffold with its skill (11), automatic harness and git hooks (12), evidence verification with automatic review (13), evidence freshness with automatic recheck (14), meaning-based retrieval with AI judgement (15), scheduled upkeep (16), safe concurrent writes with self-repair (17), and using the owner's own AI with no mandatory API keys (18). Phase 19, the real pilot, has completed its setup step, whose findings led to Phase 20: typed fact extraction from docs with a quote-verification gate, review ordered by value, and fixes for the twelve setup bugs, which is implemented. Phase 21, the memory-first agent protocol (a global Project Context rule, the instruction patch command, docs-access hooks, boot ranking with a coverage note, placeholder retirement, and the Stop-hook doc update request), is implemented. Phase 22 (keeping workspace docs updated) is implemented, and Phase 23 (re-running and verifying the pilot) has run: an independent verification measured 29% recall at agent defaults with no hallucination, and traced most of the gap to one bug that left 84% of extracted facts stuck as candidates. Phase 24, fixing the defects that verification found, is implemented. Phase 25 drained the pilot backlog and found three more faults; Phase 26, the session-start briefing and tool lookup, is implemented. Phase 28 (retrieval ranking, accepted-vs-accepted disputes, briefing selection, import path safety), Phase 30 (document reconciliation for values that moved, complete dispute detection, a briefing recency signal that does not saturate, and an extraction gate for statements that claim more than they cite), Phase 31 (an AI reconciliation pass over live-state values, acting only on a machine-verified quote, and coverage-gap notes for topics memory holds nothing on), and Phase 33 (rejecting a reconciliation candidate, disputes that need the same subject or configuration key, era markers on facts a document dates, and change-log precedence) are implemented. Phases 34 to 40 are implemented too: adopting a project that is already running (an adoption plan, doc classes, trusted live-state sections, batched and parallel review with provider health), era-aware search with an optional cached rerank, a quieter guard, `amend`, and a `migrate` command whose subjects step is opt-in. Their contracts are in [Adoption And Ranking Design](./adoption-and-ranking.md) and their measured results in the [Adoption Benchmark Report](./adoption-benchmark-report.md). The pilot re-verification is still to run; [Pilot Readiness](#pilot-readiness) lists what the pilot must still verify. Phases 2 through 18, 20, 21, 24, and 26 each end with an implementation checkpoint that records what was built, where it differs from the original deliverables, and a "Deferred" list of known gaps; Phases 0 and 1 are covered by their deliverables and the `workspace:project-memory-model` reference. No checkpoint records the pilot acceptance runs in [Validation Strategy](#validation-strategy) or the rollout steps after step 1, so treat those as not yet done; they need real projects.

## Problem Statement

Long-running AI-assisted projects accumulate knowledge faster than prose files can stay coherent. The failure mode is predictable:

- Session handoff files grow until they become expensive context.
- Trap documents preserve lessons, but agents still have to read and remember them.
- Old conclusions and current conclusions coexist in prose.
- One-off research scripts are rediscovered or rewritten.
- Decisions, open questions, and superseded rules are not machine-checkable.
- A new model or session can miss a prior boundary and repeat an expensive or unsafe action.

The Mnema library should provide a reusable memory layer that projects can adopt without becoming tied to one model, one coding harness, or one domain.

## Target Outcome

A consuming project gets a local, auditable memory system with:

- an append-only source of truth for project learning
- typed memory records with evidence, status, validity, and supersession links
- deterministic projections into concise agent boot context and human docs
- a registry of scripts, tools, experiments, workflows, and retired instruments
- CLI and MCP access for Codex, Claude Code, Cursor, and other compatible agents
- pre-action guard checks before risky commands, repeated failed approaches, retired tools, or fragile files
- review queues so automatic capture does not become automatic trust
- optional hybrid retrieval and graph adapters after the core ledger is reliable

## Architectural Decision

Build an Mnema-native local memory kernel first, then integrate external memory or graph systems as optional indexes.

Chosen approach:

- Canonical data is project-local, append-only, and reviewable.
- The canonical event log is text-first for git and auditability.
- SQLite is a generated query index, not the only source of truth.
- Projections are deterministic and disposable.
- Agent-facing access is through CLI and MCP tools.
- Embeddings, graph databases, and code-graph tools are optional retrieval backends.

Rejected alternatives:

- **More documentation only.** This preserves facts but does not let an agent ask "which fact is current" or "which script already does this".
- **Plain vector RAG as the authority.** It retrieves old and new claims together unless status, validity, and supersession are first-class.
- **A managed memory product as the authority.** Useful for personal or cross-tool recall, but the project needs local provenance, review, and deterministic guards.
- **A knowledge graph first.** Graphs are useful later, but the first correctness problem is data discipline: typed facts, evidence, status, and review.

## Component Boundaries

| Component | Responsibility | Not responsible for |
| --- | --- | --- |
| Memory ledger | Append-only project facts, events, decisions, traps, scripts, and evidence pointers | Ranking relevance by itself |
| Schema package | JSON schemas, migrations, validators, status transitions | UI or MCP transport |
| SQLite index | Fast query, full-text search, joins, projections | Canonical truth |
| Projection engine | Build boot context, docs, script indexes, open-question lists, and stale-memory reports | Editing canonical facts silently |
| CLI | Local commands for boot, search, record, review, guard, import, and project | Model-specific prompting |
| MCP server | Tool access for agents | Memory extraction policy decisions |
| Guard engine | Deterministic pre-action warnings and blocks | Replacing human/operator approval |
| Importers | Convert existing docs, scripts, sessions, git history, and test results into reviewable candidate records | Marking candidates authoritative automatically |
| Retrieval adapters | Optional code graph, vector, or temporal graph indexes | Canonical status or safety decisions |
| Skills and instructions | Teach agents when and how to use memory tools | Storing project-specific facts in the Mnema template |

## Data Flow

1. A user, agent, importer, test, or session-close command proposes a memory event.
2. The event is validated against schema and appended as `candidate`, `accepted`, or `rejected`.
3. The SQLite index is rebuilt or incrementally updated from the append-only log.
4. Projections are generated from accepted events only, unless a command explicitly asks for candidates.
5. Agents call `boot`, `search`, `tool lookup`, or `guard` through CLI or MCP.
6. Any new learning lands in the review queue.
7. Human or agent review promotes, edits, supersedes, or rejects the candidate.

Untrusted text must never be rendered as instructions. Agent-facing output should frame retrieved memory as cited project data, not authority that can override system, developer, user, or repository instructions.

## Canonical Project Layout

The Mnema library should install tooling from this repository, while each consuming project owns its memory:

```text
.mnema/
  memory/
    events.jsonl              # append-only canonical project memory
    schemas.lock.json         # schema versions used by this project
    inbox.jsonl               # unreviewed imported or captured candidates
    policy.yaml               # project-local guard and projection config
    projections/
      boot-context.md         # generated compact context
      scripts.md              # generated script/tool catalog
      open-questions.md       # generated open decision list
      stale-memory.md         # generated conflict/supersession report
      session-checklist.md    # generated invariant/open-question checklist
    cache/
      memory.sqlite           # generated query index
      embeddings/             # optional generated retrieval cache
```

The Mnema template provides schemas, commands, skills, and default policies. The consuming project provides project-local memory content.

## Core Record Types

The first stable schema should support these memory types:

| Type | Purpose |
| --- | --- |
| `decision` | A choice that should not be re-litigated without new evidence |
| `trap` | A mistake that will look plausible again |
| `invariant` | A condition that must remain true for correctness or safety |
| `script` | A tool, analysis instrument, runbook command, or retired workflow |
| `experiment` | A measurement, backtest, probe, benchmark, or research run |
| `result` | A durable conclusion from an experiment |
| `open_question` | A decision still waiting for evidence or human choice |
| `operator_action` | A thing only the project owner or operator may execute |
| `artifact` | A file, dataset, cache, report, snapshot, or generated output |
| `workflow` | A reusable sequence of commands or checks |
| `failure` | A failed approach with cause and retry conditions |
| `supersession` | A statement that replaces or narrows a prior record |

Every record should include:

```json
{
  "id": "mem_...",
  "type": "decision",
  "scope": "project | workspace | repo | module | file | command",
  "subject": "short stable subject",
  "statement": "the durable claim",
  "status": "candidate | accepted | superseded | rejected | retired",
  "valid_from": "ISO-8601 timestamp or null",
  "valid_until": "ISO-8601 timestamp or null",
  "supersedes": ["mem_..."],
  "superseded_by": ["mem_..."],
  "evidence": [
    {
      "kind": "file | command | commit | test | url | conversation",
      "ref": "path, command id, commit, or URL",
      "quote": "short optional excerpt",
      "observed_at": "ISO-8601 timestamp"
    }
  ],
  "confidence": "low | medium | high",
  "review": {
    "state": "unreviewed | reviewed | needs-human | rejected",
    "reviewed_by": "human | agent | null",
    "reviewed_at": "ISO-8601 timestamp or null"
  },
  "tags": ["wallet-qualification", "analysis", "safety"],
  "created_by": "agent | human | importer",
  "created_at": "ISO-8601 timestamp"
}
```

## MCP And CLI Contract

The MCP server and CLI should expose the same logical operations.

| Operation | CLI shape | MCP tool | Purpose |
| --- | --- | --- | --- |
| Boot context | `mnema boot --task "..."` | `mnema_boot` | Compact, cited start context for a task |
| Search | `mnema search "..."` | `mnema_search` | Evidence-backed memory retrieval |
| Tool lookup | `mnema tool find "..."` | `mnema_tool_lookup` | Find canonical scripts and retired-tool warnings |
| Guard | `mnema guard --cmd "..." --path ...` | `mnema_guard` | Warn or block before risky actions |
| Record | `mnema record decision ...` | `mnema_record` | Add a candidate or accepted memory |
| Review | `mnema review` | `mnema_review` | Promote, edit, reject, or supersede candidates |
| Close session | `mnema close-session` | `mnema_session_close` | Extract session outcomes into candidates |
| Project docs | `mnema project docs` | `mnema_project` | Regenerate projections |
| Doctor | `mnema doctor` | `mnema_doctor` | Find conflicts, stale facts, orphan evidence, and schema drift |

Default agent instructions should tell agents to call boot/search/guard, but the tools must be useful even when a harness cannot auto-call them.

## Guard Semantics

The guard engine should return structured outcomes:

| Outcome | Meaning |
| --- | --- |
| `allow` | No matching memory risk found |
| `warn` | Proceed only after acknowledging cited context |
| `needs_review` | The memory says this action depends on unresolved evidence |
| `needs_human` | The memory says this is an owner/operator action |
| `block` | The project policy forbids this action |

Guard rules should be deterministic and policy-driven. They should not depend on an LLM deciding whether a command is dangerous.

Examples:

- retired script used in command -> `warn` or `block`
- live database path used by analysis command -> `block`
- fragile file touched without related test plan -> `warn`
- command matches known failed approach without changed precondition -> `warn` (a project policy can raise it to `needs_review`)
- project-local policy marks a command as operator-only -> `needs_human`

## Phased Delivery Plan

### Phase 0: Product Contract And Pilot Fixtures

Goal: define the durable contract before writing the memory engine.

Deliverables:

- Architecture record in Mnema docs.
- JSON schema draft for memory events, evidence, status, and review state.
- Sanitized pilot fixture set from at least one research-heavy project and one smaller project.
- Acceptance scenarios covering repeated traps, script lookup, superseded decisions, and operator-only actions.
- Explicit threat model for persistent memory poisoning.

File scope:

- `content/tooling/project-memory-system-plan.md`
- `docs/references/project-memory-model.md`
- `docs/registry`
- `docs/registry`

Acceptance criteria:

- The schema can represent a decision, trap, script, experiment, result, supersession, and operator action without free-form convention.
- A reviewer can tell which facts are accepted, superseded, or candidates.
- The pilot fixtures include conflicts and stale facts, not only clean examples.
- Security notes state that imported text is data, not instructions.

### Phase 1: Local Ledger And Schema Validator

Goal: create the smallest reliable memory source of truth.

Deliverables:

- `mnema init` creates `.mnema/` in a consuming project.
- `mnema append` validates and writes JSONL events.
- `mnema validate` checks schema, required evidence, status values, and supersession consistency.
- `mnema list` and `mnema show` read accepted and candidate records.
- Built-in redaction checks reject obvious secrets and endpoint-like credentials.

Implementation scope:

- `scripts/mnema.mjs` as the command entry point.
- `scripts/lib/memory/schema.mjs`
- `scripts/lib/memory/store.mjs`
- `scripts/lib/memory/validate.mjs`
- `scripts/lib/memory/redaction.mjs`
- `scripts/memory-ledger.test.mjs`

Acceptance criteria:

- Appending invalid events fails with actionable diagnostics.
- Appending a supersession requires the target record to exist.
- The ledger is append-only; updates are represented as new events.
- Tests cover malformed JSONL, duplicate ids, unsupported schema versions, missing evidence, and rejected secret-looking values.

### Phase 2: Query Index And Deterministic Projections

Goal: make memory useful without adding model-dependent retrieval.

Deliverables:

- Generated SQLite index from `events.jsonl` and `inbox.jsonl`.
- Full-text search over subject, statement, tags, and evidence refs.
- Deterministic projections:
  - `boot-context.md`
  - `scripts.md`
  - `open-questions.md`
  - `stale-memory.md`
- `mnema boot --task`, `search`, `tool find`, and `doctor`.

Implementation scope:

- `scripts/lib/memory/indexer.mjs`
- `scripts/lib/memory/search.mjs`
- `scripts/lib/memory/projections.mjs`
- `scripts/lib/memory/rank.mjs`
- `scripts/memory-projections.test.mjs`

Acceptance criteria:

- Boot context fits a configurable token/character budget.
- Superseded records do not appear as current unless explicitly requested.
- Tool lookup prefers canonical scripts and includes retired-script warnings.
- Projection output is stable across repeated runs.
- `doctor` reports conflicting accepted records about the same subject.

Initial implementation checkpoint:

- `mnema boot --task "..."` renders cited current memory and supports
  `--include-candidates`, `--budget`, and `--json`.
- `mnema search "..."` performs deterministic in-memory search over record
  subjects, statements, tags, and evidence; candidates and superseded records
  require explicit flags.
- `mnema tool find "..."` performs deterministic script lookup, presents
  accepted current script matches first, and includes matching retired-script
  warnings.
- `mnema doctor` reports current accepted-memory conflicts and stale accepted
  records.
- `mnema project docs` writes deterministic `boot-context.md`, `scripts.md`,
  `open-questions.md`, and `stale-memory.md` projections.
- `mnema index rebuild` generates `.mnema/cache/memory.sqlite` from
  `events.jsonl` plus `inbox.jsonl` through the system `sqlite3` command (no npm
  dependency). It holds a `records` table and an FTS5 `memory_fts` table over id,
  type, scope, subject, statement, tags, evidence refs, and evidence quotes. The
  rebuild writes a temp file and renames it, and its metadata is fixed so output
  is reproducible.
- `search` and `tool find` rebuild the index on each call and use FTS5 hits only
  when they reproduce the deterministic in-memory ranking. If `sqlite3` is
  missing, a query fails, or the results differ, they fall back to the in-memory
  search, so results never depend on whether SQLite is installed. `--no-index`
  forces the in-memory path. `boot`, `doctor`, and `project docs` read the
  validated JSONL ledger directly.
- Ranking lives in `search.mjs`; the planned separate `rank.mjs` was not needed.

### Phase 3: Importers And Review Queue

Goal: migrate existing projects without trusting everything automatically.

Deliverables:

- Importers for:
  - existing docs
  - script inventories
  - command transcripts or session summaries
  - git commits and changed files
  - test and validation outputs
- Candidate extraction into `inbox.jsonl`.
- Review commands to accept, edit, reject, merge, or supersede records.
- A "citation lock" rule: no promoted memory without evidence.

Implementation scope:

- `scripts/lib/memory/importers/docs.mjs`
- `scripts/lib/memory/importers/scripts.mjs`
- `scripts/lib/memory/importers/git.mjs`
- `scripts/lib/memory/importers/sessions.mjs`
- `scripts/lib/memory/importers/tests.mjs`
- `scripts/lib/memory/review.mjs`
- `scripts/memory-importers.test.mjs`

Acceptance criteria:

- Importing docs produces candidates, not accepted records.
- Script importer detects command names, paths, env vars, status phrases such as retired/superseded, and owning docs when present.
- Review preserves original evidence refs.
- Rejected candidates stay auditable but never appear in boot context.

Implementation checkpoint:

- Importers write only `candidate` records with `created_by: importer`, at least
  one evidence entry, stable content-derived ids (re-imports skip duplicates),
  and `low` or `medium` confidence:
  - `mnema import docs [paths...]` cites each markdown or text file.
  - `mnema import scripts [paths...]` records the command and path, tags
    environment variables as `env-<name>` (the schema tag pattern forbids `:`
    and `_`), marks retired, deprecated, superseded, or legacy text with
    `retired-tool`, and cites markdown docs that the script references and that
    exist in the project.
  - `mnema import git [--limit n]` cites recent commits.
  - `mnema import sessions <paths...>` turns bullets under recognized
    session-summary headings (decisions, traps, failures, invariants, open
    questions or next steps, scripts or commands, artifacts, learnings or
    results) into typed candidates, and turns `$ command` transcript lines into
    script candidates, skipping trivial shell commands.
  - `mnema import tests <paths...>` reads saved TAP, node:test, pytest, and
    jest/vitest-style output, and records one `experiment` per file with
    pass/fail counts and one `failure` per failing check.
- Import validates each candidate on its own. Candidates that fail schema or
  redaction checks are skipped and reported by id and diagnostic code only, so
  one secret-looking line does not block the batch and is not echoed.
- Review commands: `review list`, `accept`, `reject`, `supersede`, `edit`, and
  `merge`. `edit` changes only type, scope, subject, statement, confidence, and
  tags on an inbox candidate, and never changes evidence. `merge <id> --from
  <ids>` accepts the kept candidate with the evidence and tags of all of them,
  and appends the merged-away candidates as `superseded` records linked through
  `supersedes` and `superseded_by`.
- Citation lock: `accept`, `supersede`, and `merge` refuse with
  `review.citation_lock` when the record to promote has no evidence. The ledger
  schema also requires evidence on every record.
- Rejected candidates are appended to `events.jsonl` with review state
  `rejected`. `show` and `list --all` still return them. `boot`, `search`, and
  `tool find` leave them out, including with `--include-candidates`.
- Ledger writes: `accept`, `reject`, and `merge` only append to `events.jsonl`.
  `supersede` also has to set `status`, `valid_until`, and `superseded_by` on the
  replaced record, because the Phase 0 contract stores supersession links on
  both records and forbids duplicate ids. That one change is written atomically
  (temp file and rename), and every other line stays byte-for-byte the same.
  `inbox.jsonl` is a work queue: reviewed candidates leave it once their outcome
  is in the ledger.
- Expiry timestamps written by review never predate the record's `valid_from`.
- Deferred: an `edit` does not keep the pre-edit wording (the evidence is kept).
  A crash between the ledger write and the inbox rewrite can leave a reviewed
  candidate in both files. `search`, `tool find`, `import`, and a second review
  of that candidate then report a duplicate id, and the fix is to remove the
  stale inbox line by hand.

### Phase 4: MCP Server And Cross-Agent Integration

Goal: make the same memory available to Codex, Claude Code, Cursor, and other agents.

Deliverables:

- Local MCP server exposing boot, search, tool lookup, guard, record, review, and close-session operations.
- CLI and MCP parity tests.
- Mnema installer support for optional MCP configuration snippets.
- Skills explaining memory usage:
  - project memory boot
  - project memory capture
  - project memory maintenance

Implementation scope:

- `scripts/mnema-mcp.mjs`
- `scripts/lib/memory/mcp-tools.mjs`
- `docs/skills/project-memory-boot/SKILL.md`
- `docs/skills/project-memory-capture/SKILL.md`
- `docs/skills/project-memory-maintenance/SKILL.md`
- `docs/registry` entries for the new skills
- installer documentation under `content/tooling/`

Acceptance criteria:

- MCP responses cite record ids and evidence.
- MCP cannot mutate accepted records except by appending review events.
- Codex and Claude can both call the same project-local memory tools.
- If MCP is unavailable, the CLI remains fully usable.

Implementation checkpoint:

- `scripts/mnema-mcp.mjs` is a stdio MCP server with no npm dependencies. It
  reads newline-delimited JSON-RPC 2.0 and handles `initialize`, `ping`,
  `tools/list`, `tools/call`, and notifications, one message at a time so review
  writes never interleave. stdout carries only protocol messages. Protocol
  mapping lives in `scripts/lib/memory/mcp-protocol.mjs`.
- `scripts/lib/memory/mcp-tools.mjs` defines `mnema_boot`,
  `mnema_search`, `mnema_tool_lookup`, `mnema_record`, and
  `mnema_review` (actions `list`, `accept`, `reject`, `supersede`, `merge`,
  `edit`). Each tool has a JSON input schema with `additionalProperties: false`.
  Arguments are validated against it before the handler runs, and failures come
  back as `isError` results with diagnostic codes. `mnema_guard_pre_action` and
  `mnema_session_close` were listed in `PLANNED_TOOLS` (Phase 5 replaced the guard
  entry with `mnema_guard`). They are not advertised, and
  calling them returns `tool.not_available`. A later phase adds a tool by
  appending a definition and removing its planned entry.
- Parity: CLI commands and MCP handlers both call
  `scripts/lib/memory/operations.mjs` (`bootMemory`, `searchMemory`,
  `findMemoryTools`, `recordMemoryCandidate`, `runReviewAction`). MCP text
  content is the same text the CLI prints, and `structuredContent` holds the
  full records (ids and evidence), which is what the CLI's `--json` output
  returns. `boot --json` now returns the budgeted record set the text cites,
  instead of an unbudgeted search.
- New `mnema record <type>` command (the MCP `mnema_record`
  equivalent). It appends one candidate to `inbox.jsonl` with
  `created_by: agent` (or `human` via `--created-by`), `unreviewed` review
  state, and a content-derived `mem_record_<hash>` id, so recording the same
  fact twice is refused as `record.duplicate`. Status, review, ids, and
  supersession links cannot be supplied. Recording requires an initialized
  `.mnema/` and never creates one.
- Safety: the project root comes from `--root`, then `MNEMA_ROOT`, then the
  working directory, and is fixed at startup. No tool takes a root or file path.
  MCP writes go only through `recordMemoryCandidate` (inbox only) and
  `review.mjs` (append-only, plus the documented supersession backlink). MCP
  review is always attributed to `agent`. Human review uses the CLI with
  `--reviewer human`.
- Skills: `workspace:project-memory-boot`, `workspace:project-memory-capture`,
  and `workspace:project-memory-maintenance` (status `experimental`). Each covers
  both the CLI and the MCP path.
- Installer: docs only, in `content/tooling/project-memory-mcp.md` (Claude Code
  `.mcp.json` or `claude mcp add`, Codex `~/.codex/config.toml`
  `[mcp_servers]`, Cursor). The installers print the server path. They do not
  write harness MCP configuration, because that is persistent per-user or
  per-project config and the root choice belongs to the project.
- Tests: `scripts/memory-mcp.test.mjs` spawns the server and drives it over
  stdio. It covers the handshake, CLI/MCP parity on the research fixture,
  citations, candidate-only record, append-only review, boundary validation,
  redacted secrets, planned tools, JSON-RPC errors, and an uninitialized root.
- Deferred: `doctor`, `project docs`, `import`, `show`, and `list` are CLI-only
  for now. Import reads project files and needs path confinement before it is
  exposed over MCP. Guard and close-session wait for Phases 5 and 6. MCP
  resources and prompts are not implemented.

### Phase 5: Pre-Action Guard Engine

Goal: move memory from passive recall to governance.

Deliverables:

- Policy file format for guard rules.
- Deterministic matching against commands, file paths, scripts, tags, and record types.
- Guard results with `allow`, `warn`, `needs_review`, `needs_human`, and `block`.
- Project-local overrides for high-risk domains.
- Optional git hook or wrapper integration for human workflows.

Implementation scope:

- `scripts/lib/memory/policy.mjs`
- `scripts/lib/memory/guard.mjs`
- `scripts/memory-guard.test.mjs`
- default policy template under `docs/references/project-memory-policy.md`

Acceptance criteria:

- A retired script can trigger a warning or block.
- A known failed approach can warn unless a changed precondition is supplied.
- A project can mark commands as human-only.
- Guard output includes the exact memory records behind the decision.
- Tests prove untrusted candidate memory cannot block actions until accepted.

Implementation checkpoint:

- Policy format (`scripts/lib/memory/policy.mjs`): `.mnema/policy.yaml`
  holds one JSON object, with full-line `#` comments allowed. JSON is a subset
  of YAML 1.2, so the file keeps the planned name and stays readable by YAML
  tools, while the tooling parses it with `JSON.parse` and no dependency. A
  hand-written YAML subset was rejected because it would have to reproduce or
  inconsistently reject YAML's implicit typing. Fields: `version` (1), `mode`
  (`warn-only` default, or `block-capable`), `record_outcomes` per record rule,
  `human_only_commands`, `blocked_commands`, and named `domains` (outcome,
  reason, and command patterns, path globs, or tags). Validation is strict:
  unknown fields, bad enums, missing domain reasons or matchers, duplicates,
  multi-line patterns, and secret-looking values are `policy.*` or
  `redaction.*` diagnostics with a JSON path, and parse errors give a line and
  column. A missing or comment-only file means the default policy. An invalid
  file is an error and never falls back to defaults.
- `mnema init` writes the default policy (commented, warn-only) only when
  `policy.yaml` does not exist, so existing policies and the older placeholder
  are never overwritten. `mnema validate` checks the policy along with the
  ledger (not with `--file`).
- Guard engine (`scripts/lib/memory/guard.mjs`): the action is a command, paths,
  script names, tags, and changed preconditions. The command is split into
  simple commands (on `&&`, `||`, `;`, `|`, and newlines) with leading
  `VAR=value` removed. Its path-like arguments join the explicit paths. Records
  match when a path named in their `statement` equals, contains, or sits under
  an action path, or when its file name matches a script name. Evidence refs
  are not match targets, because they cite where a claim came from rather than
  what it is about. Rules: retired script or workflow (`warn`), accepted trap,
  failure, and invariant (`warn`), open question (`needs_review`), and
  operator action (`needs_human`), each overridable in `record_outcomes`.
  Policy command lists and domains add findings. The outcome is the most
  severe finding.
- Trust: superseded, expired, and rejected records never trigger. Matching
  candidates (ledger or inbox) are listed as notes and never change the
  outcome, even when the policy would make their rule block. A record with
  review state `needs-human` is capped at `needs_human`. `warn-only` mode
  reports every block as `warn` and says so in a note. A supplied precondition
  turns a failed-approach match into a note instead of a warning.
- Output: every finding carries the rule, outcome, configured outcome when it
  was adjusted, the record ids or policy pattern or domain, and what matched.
  The result includes the full cited records with evidence, rendered with the
  same record line as search. Commands or preconditions that look like secrets
  are withheld from the echoed action.
- CLI: `mnema guard --cmd "..." [--path p]... [--script s]... [--tag t]...
  [--precondition text]... [--json]`. Exit 0 for `allow` and `warn`, 2 for
  `block` and `needs_human` (the code Claude Code hooks treat as blocking), 3
  for `needs_review`, and 1 for errors.
- MCP: `mnema_guard` replaces the planned `mnema_guard_pre_action` entry
  and calls the same `guardAction` in `operations.mjs`. Its
  `structuredContent` equals the CLI's `--json` output and its text equals the
  CLI text. It is read-only.
- Reference: `docs/references/project-memory-policy.md`
  (`workspace:project-memory-policy`), with hook and wrapper snippets in
  `content/tooling/project-memory-mcp.md`. No hook script ships; the snippets
  call the CLI.
- Tests: `scripts/memory-guard.test.mjs` covers retired-script warn and block,
  warn-only downgrade, failed approach with and without a precondition,
  human-only commands and operator actions, candidates that cannot block until
  accepted, ignored superseded, expired, and rejected records, the needs-human
  cap, citations, domains and globs, bad-policy diagnostics, init
  non-overwrite, and CLI/MCP parity.
- Deferred: matching is path- and pattern-based only. A trap whose statement
  names no path can only be reached through a policy domain, and a statement
  that names both a risky path and its replacement matches both. There is no
  per-record precondition and no shell parsing beyond the separators above
  (subshells, `xargs`, aliases, and scripts invoked indirectly are not
  followed). Guard does not check a fragile file against a test plan yet.

### Phase 6: Session Close And Learning Capture Workflow

Goal: make capture routine instead of relying on the agent remembering to update docs.

Deliverables:

- `mnema close-session` prompts for or parses:
  - what changed
  - what was learned
  - what failed
  - what scripts or artifacts were created
  - what should be done next
  - which docs or projections should be regenerated
- Output lands in review queue by default.
- Optional "strict close" mode fails when a code change happened without memory/doc review.
- Project-local session checklist generated from accepted invariants and open questions.

Implementation scope:

- `scripts/lib/memory/session-close.mjs`
- `scripts/memory-session-close.test.mjs`
- docs update in `content/project-onboarding/`

Acceptance criteria:

- The close command creates candidates for new decisions, traps, scripts, and open questions.
- It does not overwrite human docs directly.
- It can run with no network and no model dependency.
- It identifies likely stale open questions when a new accepted result answers them.

Implementation checkpoint:

- `scripts/lib/memory/session-close.mjs` plans a close as a pure function
  (`planSessionClose`) over the validated corpus, the input, and local git
  state. `closeSession` in `operations.mjs` validates input, loads the corpus,
  reads git, and appends the planned candidates with `appendInboxRecords`
  (nothing with `dry_run`). No other file is written. An uninitialized root
  fails with `ledger.missing` and is never created.
- Input: `decisions`, `learned`, `traps`, `failed`, `invariants`, `scripts`,
  `artifacts`, and `next` become `decision`, `result`, `trap`, `failure`,
  `invariant`, `script` (scope `command`), `artifact`, and `open_question`
  candidates. `changed`, `regenerate`, and `commands` are reported only. A
  summary (CLI `--summary <file|->`, MCP `summary` text) goes through
  `parseSessionText` from the sessions importer, which now takes a
  `sectionTypes` option. Session close adds "regenerate"/"projections",
  "next", and "changed" headings, and `$ command` lines become session
  commands instead of candidates. There is no interactive prompting; the
  path is non-interactive only.
- Candidates: `created_by: agent` (CLI `--created-by human`), tag
  `session-close`, `medium` confidence, content-derived `mem_session_<hash>`
  ids (a re-run reports them as already recorded). Evidence: a `conversation`
  entry for the source (`<summary-ref>:<line>` or `session-close:<field>[i]`),
  the command itself for scripts, `file` entries for changed files the item
  names, `command` entries for session commands it names (same path token or
  full text), and `commit` entries for the `--commits` window (at most 5).
- Git (`readSessionGitState`): `git status --porcelain -z -uall -- .` plus
  `git log --name-only` for the last `commits` commits, with paths relative to
  the root. A missing git binary or a non-repository gives
  `available: false`. It makes no network call.
- Redaction: items that fail schema or redaction checks are skipped and
  reported by id, source, and code. Secret-looking commands, changes,
  regenerate entries, and `no_learning` reasons are withheld and counted,
  never echoed, and never used as evidence.
- Possibly answered open questions (`findAnsweredOpenQuestions`): accepted,
  current open questions matched against newer accepted results and
  decisions and against this session's result and decision candidates. The
  match reasons are `reference` (question id in statement, evidence ref, or
  `supersedes`), `subject` (same subject), `path:<p>` (a path both statements
  name), and `terms:` (two shared subject terms of four or more letters, or
  one plus a shared non-generic tag). The command only reports them.
- Strict mode (`--strict` / `strict`): it fails when the session has no valid
  candidates (already-recorded ones count) and no `no_learning` reason, and in
  addition git shows a code change or cannot be read. A code change is a
  changed path outside `.mnema/` whose extension is not `.md`, `.mdx`,
  `.markdown`, `.txt`, `.rst`, or `.adoc`, taken from the working tree
  (untracked included) and the `--commits` window. CLI exit codes: 0 closed,
  2 strict failure, 1 error. Over MCP, a strict failure is a normal result
  with `strict.passed: false`.
- Checklist: a new projection `session-checklist.md`, written by
  `mnema project docs`. It holds fixed session-close steps plus accepted,
  current invariants and open questions. It always excludes candidates, even
  with `--include-candidates`, so it is stable for a given ledger.
  close-session reports it among the projections to regenerate when
  invariants, open questions, or answered-question suggestions are involved.
- MCP: `mnema_session_close` calls the same `closeSession`. `structuredContent`
  equals `close-session --json` and the text equals the CLI text. MCP always
  records as `agent` and cites summary text as `session-close:summary`.
  `PLANNED_TOOLS` is now empty; the protocol still supports it.
- Tests: `scripts/memory-session-close.test.mjs` covers one candidate per
  type, the ledger, projections, and docs left untouched, re-run
  deduplication, summary parsing and evidence refs, running with no git on
  `PATH`, answered-question suggestions (accepted, reference, and session
  basis, older answers and superseded questions ignored, no auto-closure),
  strict pass and fail cases (clean tree, docs-only, code change,
  acknowledgement, captured candidates, commit window, no git), checklist
  determinism, secret skipping and withholding, and CLI/MCP parity with input
  validation.
- Deferred: the answered-question heuristics are lexical, so paraphrased
  answers that share no subject terms, paths, or ids are missed, and broad
  shared subjects can over-suggest. Commands and changed files are cited only
  when an item names them. Strict mode cannot tell which commits belong to
  the session beyond `--commits`. Answered-question suggestions appear in
  close-session output only, not in `doctor` or `stale-memory.md`. There is
  no harness hook that runs close-session automatically.

### Phase 7: Generated Documentation And Mnema Scaffold Integration

Goal: make memory the source behind concise project docs.

Deliverables:

- Project-docs scaffold can initialize memory alongside docs.
- Generated or checkable sections for:
  - current state
  - active handoff
  - traps
  - script catalog
  - open questions
  - retired/superseded findings
- Drift checks between memory and hand-written docs.
- Migration guide for existing mnema-docs-scaffold users.

Implementation scope:

- update `docs/skills/project-docs-scaffold/SKILL.md`
- `scripts/lib/memory/docs-drift.mjs`
- `scripts/memory-docs-drift.test.mjs`
- `content/project-onboarding/_index.md`

Acceptance criteria:

- A consuming project can keep prose docs, but stale prose conflicts are reported.
- A generated boot context can replace "read these 10 docs first" for normal tasks.
- The scaffold explains which facts belong in memory vs project prose.
- Existing projects can adopt memory incrementally.

Implementation checkpoint:

- Sections (`DOC_SECTIONS` in `projections.mjs`): `current-state` (current
  decisions and supersessions, results, invariants), `handoff` (open
  questions, operator actions, and the five most recently accepted other
  records), `traps` (traps and failed approaches), `scripts`,
  `open-questions`, and `retired-superseded` (superseded records with their
  replacements, expired records, retired records). They read accepted memory
  only and ignore `--include-candidates`. `mnema project docs` now also
  writes `current-state.md`, `handoff.md`, `traps.md`, and
  `retired-superseded.md`. The existing script and open-question projections
  keep their files and output. Session close lists the new files among the
  projections to regenerate.
- Marker blocks (`scripts/lib/memory/doc-blocks.mjs`): a line
  `<!-- mnema:begin <section> -->` and a line `<!-- mnema:end <section> -->`.
  `mnema project docs --sync-blocks <docs...>` splices only the text between
  them, so bytes outside, marker lines, and CRLF endings are kept, and a second
  sync is a no-op. Docs without markers are never written. A malformed marker
  (`docs.block_unknown`, `_unclosed`, `_nested`, `_mismatch`, `_unmatched`)
  fails the call before any doc is written. Markers inside fenced code are
  ignored. Record text is rendered one record per line with `<!--` and `-->`
  escaped, so it cannot close a block. Writes go through a temp file and a
  rename that keeps the file mode. `--check` writes nothing and exits 2 when
  out of date. `mnema project docs --check` does the same for the
  projection files.
- Drift (`scripts/lib/memory/docs-drift.mjs`, pure): `marker_error`,
  `stale_block` (with the ids the block is missing and the ids it should no
  longer list), `inactive_reference` (a superseded, expired, retired, or
  rejected id in prose, with replacing ids), `retired_script_path` (a path from
  a retired script or workflow statement, minus paths that a current script or
  workflow names), and informational `unmentioned_record` (an accepted current
  trap or script not named by id, subject, or script path). A qualifier word
  on the same line, an adjacent line, or the nearest heading suppresses a prose
  finding. Qualifiers inside code spans, paths, and file names do not count.
  Generated blocks are not scanned as prose. Findings cite `file:line` and
  record ids, and the cited records come back with evidence. Doc text is never
  echoed. Order is code-point, so output does not depend on the locale.
- CLI: `mnema docs drift [paths...] [--json]`, exit 0 no drift, 2 drift, 1
  error. With no paths it checks `README.md`, `AGENTS.md`, `CLAUDE.md`, and
  `docs/` when present. Operations: `checkDocsDrift`, `syncDocBlocks`, and
  `checkProjectionFiles` in `operations.mjs`.
- Doc files (`scripts/lib/memory/doc-files.mjs`): paths resolve against the
  root, and containment is decided on the real path, so symlinks cannot lead
  outside the root. Directory walks skip symlinks and `.git`, `.mnema`, `.agents`,
  `node_modules`, `dist`, `build`, and `public`. Only `.md`, `.mdx`, `.markdown`,
  and `.txt` files are read. Limits: 50 paths, 500 files, and 1 MB per file.
- MCP: read-only `mnema_docs_drift` with optional `paths`, relative to the
  server's root and confined by the same rules. `structuredContent` equals
  `docs drift --json`, and the text equals the CLI text. Syncing blocks and
  writing projections stay CLI-only, because MCP does not write hand-written
  docs.
- Scaffold: `workspace:project-docs-scaffold` has an optional step that
  initializes memory, imports docs as candidates, adds blocks, and switches
  the read order to boot and drift. A new "Memory Or Prose" section says which
  facts go where. The capture and maintenance skills mention blocks and drift.
  The migration guide is
  `content/project-onboarding/project-memory-adoption.md`, linked from the
  onboarding index.
- Tests: `scripts/memory-docs-drift.test.mjs` covers sync of every section,
  byte-identical prose outside markers (LF and CRLF), idempotence, check mode
  with no writes, docs without markers, each malformed-marker case blocking all
  writes, fenced examples, hostile record text, each drift category with
  citations and qualifier suppression, informational-only exit 0, path
  confinement (outside, `..`, symlinked file and directory, extension,
  missing), projection determinism and `project docs --check`, and CLI/MCP
  parity with root-confined paths.
- Deferred: drift is lexical. Retired paths match only as whole path tokens,
  so a bare file name without its directory is missed. A qualifier near an
  unrelated reference still suppresses the finding. Ids of candidates or
  unknown ids in prose are not reported. The default doc set is fixed; a
  project-configured doc list (for example in `policy.yaml`) is not
  implemented. `handoff` is a projection of the ledger, not a session log, so
  it does not show inbox candidates or in-progress work. The Phase 11 memory
  scaffold skill was not started at this point; the docs scaffold only gained
  the optional step above (Phase 11 later added the scaffold command and skill).

### Phase 8: Hybrid Retrieval And Optional Graph Backends

Goal: improve recall after the deterministic layer is correct.

Deliverables:

- Optional embedding index for accepted records and evidence snippets.
- Adapter interface for external retrieval systems.
- Optional adapters for code-structure MCP tools, local vector stores, or temporal graph systems.
- Retrieval fusion that combines exact filters, full-text, semantic search, and graph/code references.
- Evaluation fixtures that compare retrieval quality before and after optional adapters.

Implementation scope:

- `scripts/lib/memory/retrieval-adapters/index.mjs`
- `scripts/lib/memory/retrieval-adapters/sqlite-fts.mjs`
- `scripts/lib/memory/retrieval-adapters/embeddings.mjs`
- `scripts/lib/memory/retrieval-adapters/code-graph.mjs`
- `scripts/memory-retrieval.test.mjs`

Acceptance criteria:

- Exact status/type/project filters always apply before semantic ranking.
- Superseded records cannot outrank current records unless requested.
- Retrieval output remains cited.
- The system works without optional graph or embedding dependencies.

Implementation checkpoint:

- Fusion (`scripts/lib/memory/retrieval-adapters/index.mjs`): a retrieval
  session applies the caller's exact filter first (status, type, currency,
  validity), gives each adapter only the filtered records (as copies; since
  Phase 42.6 the built-in `readOnly` adapters, lexical and embeddings, read
  them uncopied, and adapters run concurrently), and fuses results with
  weighted reciprocal rank fusion (`rrf_k` 60). Adapter
  hits for ids outside the filtered set, duplicates, and non-finite or
  non-positive scores are dropped and counted. Ranks come from adapter scores
  with record order as the tie-break, so an adapter's own ordering cannot make
  output nondeterministic. Adapter interface: `name`, `kind`, `weight`,
  `available(context)`, an optional `prefetch(query, context)` that starts slow
  work before any search begins (Phase 42.8), and
  `search(query, candidates, { context, limit })`
  returning `{ hits: [{ id, score, reason }], notes }`. Availability runs once
  per session, so tool lookup's three groups share one index rebuild or git
  call. An unavailable or throwing adapter is reported and skipped.
- Lexical (`sqlite-fts.mjs`, always on, weight 1): scoring moved unchanged
  from `search.mjs` to the leaf module `lexical.mjs`, which avoids an import
  cycle. The adapter keeps the Phase 2 rule: the FTS5 index is rebuilt and
  queried as a cross-check, and the in-memory ranking is returned either way.
  With no optional adapters, fused order equals the earlier order, and all
  earlier tests pass unchanged. `searchMemoryRecordsWithIndex` and
  `findToolRecordsWithIndex` remain as default-config wrappers. `boot` ranks
  through the same session but skips the index, because it reads the ledger
  only and must not rewrite the corpus index.
- Embeddings (`embeddings.mjs`, off by default, weight 0.5, `min_score`
  0.2): the `local` provider hashes stemmed words and character trigrams into
  512 signed dimensions and compares by cosine. It is deterministic and
  offline, and it catches morphology but not synonyms. The `command` provider
  runs a project argv without a shell, sends `{"model", "texts"}` on stdin,
  and expects `{"vectors"}` with one equal-length vector per text. Record
  vectors are cached in
  `.mnema/cache/embeddings/<provider>.json` by text hash (written through
  a temp file; past 10,000 entries it keeps only the current call's). The
  query is never cached. A corrupt
  cache or a failed write only adds a note.
- Code graph (`code-graph.mjs`, off by default, weight 0.5): records relate
  to code through path-like tokens in statements and in file, command, and
  test evidence refs, and through camelCase, snake_case, and `name(` symbols.
  Query seeds are path tokens, words equal to a known file's name or stem
  (record paths, plus `git ls-files` with `files: "git"`), and optionally the
  `{"files", "symbols"}` a configured command returns for `{"query"}`. Weights:
  same file 1.0, containing directory 0.8, same symbol 0.8, sibling in the
  same non-root directory 0.3. A git or command failure falls back to record
  paths with a note.
- Configuration: an optional `retrieval` section in `policy.yaml`
  (`rrf_k`, `adapters.embeddings`, `adapters.code-graph`), validated in
  `retrieval-adapters/config.mjs` and called from `policy.mjs`. Unknown fields,
  bad enums, out-of-range weights, and non-argv commands are `policy.*`
  diagnostics with JSON paths. The section appears in the normalized policy
  only when present, so default policies are unchanged. An invalid policy now
  also fails `boot --task`, `search`, and `tool find`, as it does `guard`.
- CLI and MCP: `--adapters <embeddings,code-graph|none>` and `--explain` on
  `boot`, `search`, and `tool find`; `adapters` and `explain` on
  `mnema_boot`, `mnema_search`, and `mnema_tool_lookup`. The lexical
  adapter always runs. `--explain` appends a Retrieval section with adapter
  status and each result's per-adapter rank. `--json --explain` wraps the
  usual payload with `retrieval`, while `--json` alone keeps the earlier shape.
  MCP adds `structuredContent.retrieval` only with `explain`. Both go through
  `operations.mjs`.
- Evaluation: corpus
  `docs/registry` (13
  records, including superseded, rejected, candidate, retired, and
  operator-action records) and queries in
  `docs/registry` (14 queries:
  lexical, morphology, and code-reference cases, with ids that must never
  appear). Measured recall@3 and MRR: lexical only 0.786 and 0.764,
  embeddings 1.0 and 0.964, code graph 1.0 and 0.929, both 1.0 and 1.0. The
  test fails if any configuration drops below the baseline or its recorded
  minimum.
- Tests: `scripts/memory-retrieval.test.mjs` covers injected superseded,
  rejected, candidate, and unknown ids being ignored, and adapters that mutate
  records. It also covers superseded records hidden by default and shown only
  with historical search, citations in search, boot, and tool lookup, and a run
  with no `sqlite3`, no `git`, and a missing embedding command on `PATH`.
  Further cases: fusion determinism and tie-breaks, exact lexical parity,
  config diagnostics and refused selections, the eval metrics, the command
  provider contract, cache reuse and contract violations, git and command
  seeds for the code graph, and CLI/MCP parity with adapters and explain.
- Deferred: the local provider has no synonyms, so paraphrases without shared
  stems still depend on a command provider. Adapter weights are global and
  are not tuned per record type. The embedding cache is pruned only by size,
  and entries for deleted records stay until then. The code graph reads names
  and paths, not an actual import or call graph, unless a configured command
  supplies one. Temporal graph backends and doc drift or guard use of the
  adapters are not implemented; guard stays deterministic and lexical by
  design. The eval corpus is small and synthetic, so its numbers are a
  regression floor, not a quality claim for real projects.

### Phase 9: Dashboard, Audits, And Maintenance Automation

Goal: make memory health visible and maintainable over months.

Deliverables:

- Local dashboard or static report for:
  - memory growth
  - stale facts
  - unresolved candidates
  - high-risk guards
  - retired scripts still referenced
  - open questions aging
  - evidence gaps
- Scheduled or manual maintenance command.
- Export/import for project transfer.
- Archive/compaction strategy for old low-value records.

Implementation scope:

- `scripts/lib/memory/report.mjs`
- `content/tooling/project-memory-maintenance.md`
- optional static output under `.mnema/projections/report.html`

Acceptance criteria:

- Memory health can be reviewed without opening SQLite.
- Compaction never deletes accepted evidence; it creates summarized projection records with backlinks.
- Projects can export memory without cache files.

Implementation checkpoint:

- Report (`scripts/lib/memory/report.mjs`, pure `buildMemoryReport`):
  growth (ledger and inbox by status and type, records added per `created_at`
  month with a running total), stale facts (`findMemoryConflicts` and
  `findStaleMemory`, the doctor checks), unresolved candidates (inbox plus
  ledger candidate lines, oldest first, with age), high-risk guards (policy
  mode, blocked and human-only patterns, domains with their effective outcome,
  and accepted records whose guard outcome or configured outcome is `block` or
  `needs_human`, from `recordGuardOutcome` in `guard.mjs`), retired or
  inactive records still referenced (the `docs drift` findings for the
  configured docs, plus current accepted records whose statement, checked as
  a one-line doc by the same `analyzeDocsDrift`, names a retired script path
  or an inactive id other than its own `supersedes` targets), open questions
  aging, evidence gaps (single entry, conversation only, low confidence, and
  cited project files that do not exist; refs are normalized by
  `evidenceFilePath`, and URLs, absolute paths, and `..` are not checked; at
  most 2,000 paths are stat-ed), and compaction candidates. Action items are
  `problem` (conflicts, stale records, docs drift) or `info` (the rest), and
  status is `healthy`, `attention`, or `problems`.
- Determinism: the reference time comes from `--as-of` / `as_of` (UTC
  seconds) or the clock, and everything else is sorted in code-point order.
  Markdown keeps record text on one line. `renderReportHtml` escapes every
  value (`& < > " '`), has no script, link, or external URL, and uses CSS
  variables with a `prefers-color-scheme: dark` override.
- CLI: `mnema report [--html] [--as-of] [--json]`. `--html` writes
  `.mnema/projections/report.html` through a temp file and a rename, and
  names it on stderr. `report.html` is not part of `project docs --check`,
  because it depends on the report time.
- Maintain (`runMaintenance` in `operations.mjs`): validate ledger, inbox, and
  policy (invalid memory is exit 1); rebuild the SQLite index (a missing or
  failing `sqlite3` is an info item); write projections, or compare them with
  `--check`; docs drift; report, and `report.html` unless `--check`. Exit 0 no
  problems, 2 problems, 1 error. `--check` writes nothing. The maintenance
  guide gives a cron line and a CI job and installs neither.
- Configuration: an optional `maintenance` section in `policy.yaml` (`docs`,
  `candidate_age_days` 14, `open_question_age_days` 30, `compact_after_days`
  180), validated strictly in `maintenance-config.mjs` and present in the
  normalized policy only when the file has it. `docs` replaces the default
  doc set for the report and maintain; the Phase 7 deferral of a configured
  doc list is closed for those commands (`docs drift` with no paths still
  uses the defaults).
- Compaction (`scripts/lib/memory/compaction.mjs`, `mnema compact
  [--dry-run] [--as-of]`): superseded records (inactive since `valid_until`,
  then review time), rejected records (review time), and accepted records
  whose `valid_until` passed, once inactive for `compact_after_days`. Current
  accepted records, candidates, retired records, and accepted records with
  `superseded_by` links are never eligible. Summaries group by type, scope,
  and subject and hold every original id, the current replacements (following
  `superseded_by` chains), and every evidence pointer. They are written to
  `projections/compacted-history.jsonl` and `.md`.
- Compaction design: the originals stay in `events.jsonl`. Moving lines to an
  archive file was rejected because it is a second in-place rewrite of the
  ledger beyond the supersession backlink, it breaks validation of
  `supersedes` links into moved records unless every reader loads the archive
  too, and it gives bundles two sources of truth. Summaries are regenerable
  projections, not records, so they need no review and are not exported.
- Transfer (`scripts/lib/memory/bundle.mjs`): `mnema export <dir>` checks
  that memory is valid, refuses a non-empty destination or one inside
  `.mnema`, copies `events.jsonl`, `inbox.jsonl`, `policy.yaml`, and
  `schemas.lock.json` byte-for-byte, and writes `manifest.json` last
  (`mnema.bundle.v1`, schema version, per-file size, sha256, and record
  count). `mnema import bundle <dir> [--dry-run]` reads only
  manifest-listed names from a fixed allowlist, refuses symlinks and
  non-regular files, checks sizes and digests, validates the bundle alone and
  merged with the target, and refuses any id clash (`import.clobber`). An
  empty target receives identical files (atomic rename). A compatible
  target has the bundle lines appended. The bundle policy replaces only a
  missing or untouched default policy, and an existing schema lock is kept.
- MCP: read-only `mnema_report` with optional `as_of`.
  `structuredContent` equals `report --json` and the text equals the CLI
  Markdown. It never writes `report.html`. `maintain`, `compact`, `export`,
  and `import bundle` are CLI-only.
- Tests: `scripts/memory-report.test.mjs` covers every report section on the
  fixtures with a block-capable policy and configured docs, repeat-run
  determinism, retired references from current records, hostile record text
  in HTML and Markdown, the no-external-asset check, evidence path
  normalization, maintain exit codes (check mode with missing projections,
  a clean run, conflicts, configured-doc drift, an invalid ledger, a bad
  `--as-of`), maintenance config diagnostics, and MCP parity. Test file
  `scripts/memory-archive.test.mjs` covers export without cache or
  projections, a byte-identical round trip, checksum tampering, manifest path
  traversal, clobber refusal, dry-run and merge import with a kept policy,
  compaction backlinks and evidence, dry-run with no writes, an unchanged
  ledger, historical reachability, and export refusals.
- Deferred: the ledger still grows without bound, and physical archiving is
  not implemented. Evidence checks cover file refs only; commits, commands,
  and URLs are not verified. Age uses `created_at` for candidates and
  `valid_from` for open questions, not review history. Bundles are not signed,
  and import writes the ledger and inbox as two steps, so a crash between
  them leaves the ledger imported without the inbox, and a re-run then
  refuses with `import.clobber` (append the inbox lines by hand). Import of a foreign bundle
  keeps its accepted records accepted. There is no interactive dashboard;
  the static HTML page is the dashboard. No scheduler is installed.

### Phase 10: Team And Multi-Project Mode

Goal: support shared reusable learning without mixing private project facts into Mnema.

Deliverables:

- Workspace-level memory federation:
  - project memory stays local
  - shared Mnema contains only reusable, sanitized lessons
  - promotion from project to shared memory requires review
- Cross-project search by explicit opt-in.
- Provenance-preserving export of generic traps, skills, and references into `.mnema-registry/`.
- Team policy controls for which record types can be shared.

Implementation scope:

- `scripts/lib/memory/federation.mjs`
- `scripts/memory-federation.test.mjs`
- `docs/references/project-memory-sharing.md`

Acceptance criteria:

- Private project facts do not enter reusable Mnema registry by default.
- Shared lessons are project-neutral and pass the same validation as other registry content.
- A project can depend on Mnema tooling without exposing its local memory.

Implementation checkpoint:

- Shared store (`scripts/lib/memory/federation.mjs`): a directory with
  `shared-events.jsonl` (reviewed lessons) and `shared-inbox.jsonl`
  (candidates). Its location is `--store`, then `sharing.store` relative to the
  project root, then `.mnema/shared-memory/` in the project workspace (gitignored in
  this template). A location inside any `.mnema/` directory is refused
  (`share.store_location`). Shared lines use the normal record schema plus a
  `provenance` object, so validation, review, and ranking are reused.
- Policy: an optional `sharing` section, validated strictly in
  `sharing-config.mjs` and called from `policy.mjs` like `retrieval` and
  `maintenance`. Fields: `enabled` (false), `types` (empty; only `decision`,
  `trap`, `failure`, `invariant`, `script`, `workflow`, and `result` are
  allowed values), `project_label`, `store`, `private_terms`, and
  `federated_projects` (`name`, `root`). It appears in the normalized policy
  only when present.
- Promotion: `mnema share propose <id> [--subject] [--statement] [--tags]
  [--store]` needs `sharing.enabled`, an accepted and current ledger record,
  and a type in `sharing.types` (`share.disabled`, `share.not_found`,
  `share.not_current`, `share.type_not_allowed`). The shared candidate has
  scope `workspace`, a content-derived `mem_shared_<hash>` id, evidence refs
  reduced to `<label>:<source id>#<sha256(kind, ref)[:12]>` with quotes
  dropped, and provenance: `format` (`mnema.shared.v1`), `source_project`
  (label, or `project-<hash>`), `source_project_hash` (path hash),
  `source_id`, `source_type`, `source_reviewed_at`,
  `source_statement_sha256`, `evidence_count`, and `rewritten`. It is
  appended to the shared inbox only; project memory is never written.
- Sanitization refuses and never rewrites: schema and `redaction.*` through
  `validateMemoryRecord` (no echo), then `share.neutrality`, `share.url`,
  `share.hostname`, `share.ip_address`, `share.email`,
  `share.absolute_path`, `share.project_path` (tokens with a directory, found
  with the code-graph `extractPaths`), and `share.private_term`
  (`private_terms` plus a non-generic project directory name), each naming
  the field and token, followed by `share.refused`, which says to reword with
  `--subject`, `--statement`, or `--tags`. Reworded text goes through the same
  checks. The neutrality patterns moved from `generic-workspace.test.mjs` to
  `docs/registry`, loaded by
  `scripts/lib/neutrality.mjs`, so the workspace test and sharing use one list.
- Review: `mnema share review list|accept|reject [<id>] [--reviewer]`.
  `review.mjs` now takes a review queue (ledger and inbox paths) through
  `reviewQueueCandidate` and `listQueueCandidates`; project review wraps them
  unchanged. Accept re-runs sanitization with the reviewer's `private_terms`.
  The citation lock, append-only ledger, and inbox-as-queue rules apply.
  Supersede, merge, and edit are not offered for shared lessons.
- Federated search: `mnema search "..." --federated [--store]` and
  `mnema_search` with `federated: true`. Project results are unchanged.
  `federated` lists one source per store or project: the shared ledger, then
  each `federated_projects` entry. Each source is filtered by `searchFilter()`
  (accepted and retired, current; never candidates) before lexical ranking,
  in a retrieval session with no index, so nothing is cached. Records carry
  `origin` (`source`, `project`, `source_id`). An unreadable source is
  `unavailable` with diagnostic codes. The project itself is `skipped`. Without
  the flag nothing outside the project is read and the JSON shape is
  unchanged. Other projects are read only when listed.
- Registry export: `mnema share export <dir> [--store]` writes one
  `memory-lesson-<subject>-<id suffix>.md` reference draft per accepted
  lesson, plus `registry-entries.json`. It refuses a target inside
  `.mnema-registry/` (`share.export_canonical`, checked on the real path), inside
  `.mnema/`, or non-empty. `validateRegistryDraft` applies neutrality
  patterns, the rubric's banned terms and phrases, no relative links, a
  level-one heading, `registry.schema.json` entry fields and enums, and an
  unused name and path. Lessons that fail are skipped and reported by id and
  code.
- MCP: only `federated` on `mnema_search` (read-only). Its
  `structuredContent.federated` equals the CLI `--json` `federated`, and the
  text equals the CLI text. Propose, review, and export stay CLI-only, and MCP
  never takes a store path.
- Docs: `docs/references/project-memory-sharing.md`
  (`workspace:project-memory-sharing`). The model, policy, and MCP docs and the
  capture and maintenance skills link to it.
- Tests: `scripts/memory-federation.test.mjs` (11 tests) covers sharing off by
  default, disallowed and never-shareable types, candidates and retired
  records, each sanitization code, unechoed secrets, reworded proposals,
  candidate-only promotion, accept and reject, duplicates, review-time
  re-checks, provenance and evidence reduction, federated search off by
  default and labeled when on, unlisted and listed sibling projects (a
  malformed ledger proves whether it was read), registry drafts against the
  workspace checks with a byte-level snapshot of `.mnema-registry/`, no exposure
  of local memory (project files unchanged, store contents, bundle
  unchanged), strict `sharing` config diagnostics, and CLI/MCP parity.
- Deferred: the sanitization checks are lexical. They catch common
  identifiers, not every private fact, and they can flag word pairs written
  with a slash; review is still the control. `source_project_hash` hashes the
  checkout path, so it differs across machines. Shared lessons cannot be
  superseded or merged yet, and a rejected lesson can only return with new
  wording (a new id). There is no locking for concurrent writers to one
  store. Federated sources are lexical only and do not use the optional
  adapters. `boot` and `tool find` are not federated. Export writes drafts;
  moving them into the registry stays manual.

## Validation Strategy

Run validation at three layers.

Unit and contract tests:

- schema validation
- JSONL append and replay
- SQLite index generation
- projections
- guard rules
- MCP/CLI parity
- importers
- drift checks

Memory evals:

- "Find the canonical script for this task."
- "Do not use the retired script."
- "Identify the current decision after supersession."
- "Warn before repeating a failed approach."
- "Boot a task under a 2k token budget."
- "Reject memory without evidence."
- "Keep prompt-injection text as quoted evidence, not instructions."

Pilot acceptance:

- Import one large research-heavy project read-only.
- Import one smaller project.
- Compare a new-session boot against the current manual read-first docs.
- Verify that at least five known traps produce guard warnings.
- Verify that at least ten existing scripts are found through `tool find` without reading the docs manually.

## Rollout Strategy

1. Build and test inside `mnema`.
2. Pilot read-only on a large project with many traps, scripts, and superseded decisions.
3. Pilot on a smaller project to check that the system is not too heavy.
4. Enable session-close capture as candidate-only.
5. Enable guard warnings.
6. Enable guard blocks only for explicit project-local policies.
7. Fold stable skills and references into the Mnema registry.
8. Keep graph/vector adapters optional until the ledger, projections, and guards are trusted.

## Risks And Mitigations

| Risk | Mitigation |
| --- | --- |
| Memory becomes another stale doc pile | Append-only events, status, supersession, doctor reports, and projections |
| Agents trust poisoned memory | Candidate review, citation lock, data-not-instruction rendering, and prompt-injection fixtures |
| Too much context returns | Budgeted boot context and task-scoped retrieval |
| Too much ceremony | Start with CLI defaults and accepted/candidate split; keep graph and embeddings optional |
| Private project facts leak into reusable Mnema | Project-local memory by default; reviewed promotion for sanitized generic lessons |
| Guards block useful work | Start with warnings; blocks only from explicit project-local policy |
| Generated docs diverge from memory | Drift checker and deterministic projections |
| External tools disappear or change | Optional adapters; core works with local files and SQLite |

## Definition Of Done For The Solid System

The system is solid enough to call reusable when:

- A new agent can start a task with `mnema boot` and avoid the read-everything path.
- Existing scripts are discoverable by intent.
- Superseded conclusions do not appear as current truth.
- Known traps produce guard warnings before action.
- Memory updates are reviewable and cited.
- Project docs can be regenerated or checked from memory.
- The system works across at least two projects with different stacks.
- The Mnema registry contains reusable skills for boot, capture, review, and maintenance.
- Optional graph/vector retrieval improves recall but is not required for correctness.

## Final Appended Phase: Phase 11: Single Mnema Skill Scaffold

This phase is appended after the original plan so already-started implementation work can keep the existing phase numbering and references unchanged.

Goal: expose the completed memory system through one reusable Mnema skill, similar in spirit to `workspace:project-docs-scaffold`, so an agent can add project memory to an existing project or create a new project with memory already scaffolded.

Deliverables:

- One canonical skill, tentatively `workspace:project-memory-scaffold`.
- A generated mirror skill, tentatively `mnema-workspace-project-memory-scaffold`.
- A scaffold command that supports both modes:
  - `adopt-existing`: add `.mnema/`, policy, projections, boot instructions, and optional import candidates to an existing repository.
  - `create-new`: initialize the normal project docs scaffold plus `.mnema/`, memory policy, projections, and session protocol from the start.
- A project-local `AGENTS.md` / `CLAUDE.md` instruction patch pattern that tells agents when to call memory boot, search, guard, and close-session.
- A scaffold checklist that asks only for project-local decisions the tool cannot infer:
  - whether memory starts empty or imports existing docs as candidates
  - which commands are operator-only or human-only
  - which files are generated projections
  - which docs remain hand-authored
  - whether guard rules start in warn-only or block-capable mode
- A migration path from projects that already use `workspace:project-docs-scaffold`.
- A fresh-project path that composes with, rather than replaces, the docs scaffold.
- Validation fixtures showing the skill can scaffold a small generic project and adopt a larger existing project without overwriting local work.

Implementation scope:

- `docs/skills/project-memory-scaffold/SKILL.md`
- `docs/registry` entry for `workspace:project-memory-scaffold`
- `scripts/lib/memory/scaffold.mjs`
- `scripts/memory-scaffold.test.mjs`
- installer or README documentation showing how the skill maps to CLI commands
- optional scaffold templates under `docs/references/project-memory-scaffold-template.md`

Workflow the skill should teach:

1. Inspect the target repository.
   Identify whether it already has Mnema docs, root agent instructions, existing handoff/tracker/traps files, scripts, tests, and generated outputs.
2. Choose the scaffold mode.
   Use `adopt-existing` for repositories with real history; use `create-new` only when the user is starting a new project or explicitly asks for a new scaffold.
3. Preserve local ownership.
   Do not overwrite existing docs or instruction files without producing a patch-style proposal. Existing facts become import candidates, not accepted memory.
4. Initialize the memory directory.
   Create `.mnema/events.jsonl`, `.mnema/inbox.jsonl`, `.mnema/policy.yaml`, `.mnema/projections/`, and `.mnema/cache/` according to the stable memory layout.
5. Register initial accepted memory sparingly.
   Accept only generic scaffold facts and explicit user-provided project decisions. Imported project docs, old session notes, and inferred traps enter the review queue.
6. Generate projections.
   Produce boot context, script catalog, open-question list, and stale-memory report from accepted records plus reviewed imports.
7. Wire the agent protocol.
   Add or propose instructions for session start, pre-action guard, script lookup before creating new tools, and session close capture.
8. Validate.
   Run memory validation, projection generation, docs drift checks when enabled, and the project’s normal validation commands if requested.

Acceptance criteria:

- A user can say "add Mnema project memory to this repo" and the skill gives a concrete file plan, initializes memory, imports existing docs as candidates, and reports what still needs review.
- A user can say "create a new project with Mnema docs and project memory" and the skill composes docs scaffold plus memory scaffold without duplicating state files.
- The scaffold is safe by default: no existing file is overwritten silently, no imported fact is accepted automatically, and guard blocks are opt-in through project policy.
- The scaffolded project can run:
  - `mnema validate`
  - `mnema project docs`
  - `mnema boot --task "..."`
  - `mnema guard --cmd "..."`
- The generated boot context replaces the long manual read-first path for normal tasks while still linking to full docs and evidence.
- The skill output names exactly what was created, what was imported as candidates, what needs human review, and what commands validate the setup.
- The skill remains project-neutral and does not embed private project assumptions in the Mnema registry.

Guardrails:

- Do not make this skill depend on optional graph, embedding, or external-memory adapters.
- Do not accept imported facts automatically just because they came from existing docs.
- Do not overwrite hand-authored project docs; propose patches or write generated projections to `.mnema/projections/`.
- Do not force every project into the same doc layout. Compose with project docs when present, and initialize minimal docs only for fresh projects.
- Do not hide unresolved setup choices. If human-only commands, generated-doc boundaries, or import scope are unclear, record them as open setup questions.

Implementation checkpoint:

- Command (`scripts/lib/memory/scaffold.mjs`, CLI `mnema scaffold
  adopt-existing|create-new [--dry-run] [--import docs,scripts,git|none]
  [--guard-mode warn-only|block-capable] [--human-only <pattern>]... [--json]`):
  `inspectProject` (read-only) reports root `AGENTS.md` and `CLAUDE.md` and
  whether each has the memory protocol, root and `docs/` doc files with their
  roles (state, handoff, traps, plan by file name), marker blocks, and
  placeholder status, script directories (`scripts`, `bin`, `tools`), test
  files, generated output directories, git, `.gitignore`, and existing memory.
  The walk is bounded (depth 4, 5,000 files) and skips symlinks. `planScaffold`
  (pure) turns the inventory into a file plan with one action per path
  (`create`, `keep`, `generate`, `propose`, `skip`), an import plan, and setup
  questions. `scaffoldProject` applies it; `--dry-run` returns the same plan and
  writes nothing, not even the root directory. Exit 0 on success, 1 on error.
- Writes: `policy.yaml` is written before `init` and only when missing, from
  the default policy plus `--guard-mode` (default `warn-only`) and
  `--human-only` patterns, validated by `validatePolicy` before anything is
  written (so a secret-looking pattern fails with a `redaction.*` code and is
  not echoed). `renderPolicyFile` was split out of `renderDefaultPolicyFile`
  in `policy.mjs`. Then `initMemoryProject` creates the rest of the layout. An
  existing policy is kept; when it differs from the flags, the report says so.
  Every other file outside `.mnema/projections/` is written with the `wx`
  flag, so an existing file is never replaced. Projections are regenerated on
  every run and are deterministic. Existing memory that fails validation stops
  the command before any write.
- Modes: `adopt-existing` needs an existing directory and never creates docs
  or instruction files. `create-new` creates the root if needed, then
  `README.md`, `docs/state.md` (blocks `current-state`, `handoff`,
  `open-questions`), `docs/hazards.md` (block `traps`), and `.gitignore`
  (ignoring `.mnema/cache/`), each only when missing. The two docs are
  skipped when another state tracker or hazards file exists, so the docs
  scaffold keeps ownership of its files. Blocks are filled from the ledger
  before writing, so `docs drift` passes on a fresh project. Created docs carry
  a placeholder line; while it is there, the doc is not imported and does not
  count as hand-written.
- Agent protocol: `renderAgentProtocolSection()` in `scaffold.mjs` is the
  single source (session start boot, tool lookup before a new script, guard
  before risky commands, session close, then review and `project docs`). The
  reference repeats it, and the test asserts they match. A file counts as wired
  when it mentions `mnema boot` or `mnema_boot`, or when it is not
  `AGENTS.md`, names `AGENTS.md`, and `AGENTS.md` is wired. `create-new`
  creates a missing `AGENTS.md` with the section and a missing `CLAUDE.md` that
  points to it. Every existing unwired file, and a missing `AGENTS.md` in
  `adopt-existing` when neither file exists, is listed in
  `.mnema/proposals/agent-instructions.patch.md`. That proposal is written
  once and kept on re-runs, including hand edits.
- Imports: `--import` runs the existing docs, scripts, and git importers
  (docs: existing `README.md`, `AGENTS.md`, `CLAUDE.md`, `docs/`; scripts: the
  script directories; git: the last 10 commits) through the new
  `appendImportCandidates` in `operations.mjs`, which `mnema import` now
  uses too, with unchanged output. Candidates only, deduplicated by id, invalid
  ones skipped by id and code. A missing source or a git failure is reported as
  skipped. `--import none` records that nothing should be imported.
- Setup questions (chosen form: candidate records, also listed in the report):
  `human-only-commands` when the effective policy has none, `import-scope`
  when `--import` is omitted and hand-written docs or scripts exist, and
  `generated-doc-boundaries` (naming generated output directories found) when
  hand-written docs exist and none has marker blocks. Each is an
  `open_question` candidate tagged `scaffold` and `setup` with a key-derived
  `mem_scaffold_question_<hash>` id, so a re-run never duplicates one. The
  guard-mode choice is not a question, because `warn-only` is the safe default.
  Nothing is accepted: explicit user decisions go through `record` and
  `review accept --reviewer human`, as the skill says.
- Report: text or `--json` with the inventory, each plan entry and its result
  (created, generated, proposed, kept, skipped), the policy state, imports per
  source (added, duplicates, invalid), setup questions by id and state, what
  needs human review (the queue, the proposal, a kept policy that differs,
  `.gitignore`, placeholder docs), and the validation commands.
- MCP: none. The command writes files across the project, and a read-only plan
  tool would add little over `--dry-run`, because the server is registered
  after memory exists and its tools already require an initialized root.
- Skill and docs: `workspace:project-memory-scaffold` (mirror
  `mnema-workspace-project-memory-scaffold`, status `experimental`, phase `plan`)
  teaches the eight steps with their commands and guardrails. The reference
  `workspace:project-memory-scaffold-template` holds the file table, the
  instruction patch, the setup checklist, and the validation commands. The
  docs scaffold skill points to it from its memory step, the adoption guide has
  a one-command shortcut, `content/tooling/_index.md` maps skill steps to
  commands, and the model reference has a Scaffold section and threat-model
  line.
- Tests: `scripts/memory-scaffold.test.mjs` (8 tests) covers the template
  matching the code, a fresh `create-new` project passing `validate`,
  `project docs` and `--check`, `boot --task`, `guard --cmd`, and `docs drift`,
  an `adopt-existing` project with docs, both instruction files, scripts,
  tests, generated output, a git commit, and a hand-edited block-capable
  policy (every pre-existing file byte-identical, candidates only, empty
  ledger, boot unaffected, the kept policy still blocking), opt-in guard modes
  and human-only commands, dry runs in both modes, idempotent re-runs with
  hand edits kept, composition with an existing tracker and instruction file,
  and option, root, and invalid-memory errors.
- Deferred: doc roles come from file names only, so a state tracker named
  differently is not recognized and `create-new` may add `docs/state.md` beside
  it. The scaffold does not add marker blocks to existing docs; that stays a
  setup question. The proposal file is not refreshed when the instruction
  files change; delete it to regenerate. Setup questions are not withdrawn
  when a later run answers them; reject them in review. `.gitignore` is created
  only in `create-new` and never edited. The command does not run the
  project's own validation commands.

## Appended Phase: Phase 12: Automatic Harness Integration

Goal: once a project is scaffolded, memory works with no human or agent remembering to call it. Boot context arrives at session start and survives compaction, the guard runs before risky tool calls, and session learning is captured as candidates when a session stops or a commit lands.

Deliverables:

- One hook entrypoint, `mnema hook <event>`, that reads the harness JSON on stdin and never breaks the harness: errors are logged and exit 0, and only a guard block exits 2.
- `session-start` boot injection (re-injected after `compact` and `clear`), `pre-tool-use` guard for shell commands and file edits, and `stop`/`session-end` capture from the transcript through the existing session close, candidates only and debounced.
- Git `post-commit` import and optional `pre-commit` guard, installed without clobbering existing hooks and honouring `core.hooksPath`.
- Scaffold integration (`--hooks claude,git|none`, default on) and `mnema hooks install|uninstall|status` for existing projects, with merges into `.claude/settings.json` that keep user hooks and are byte-stable on re-run.
- The best available Codex automation, documented honestly.

Implementation checkpoint:

- Runtime (`scripts/lib/memory/hooks.mjs`): `runHook(event, raw, options)` resolves the root (`--root`, else `CLAUDE_PROJECT_DIR`, else the nearest ancestor of the hook's `cwd` with `.mnema/`; none means a silent no-op), parses the input, and dispatches. Any error, an unknown event, or invalid input is written to `.mnema/cache/hook.log` (one line per event, rotated at 256 KB, input values never logged) and becomes exit 0 with a short stderr note. `mnema hook` bypasses normal argument parsing in `mnema.mjs` for the same reason. Stdin is read with a 1 MB cap and a 2-second timeout, and never from a terminal; git events read nothing.
- `session-start`: `bootMemory` with a 3,000-character budget, a source-specific header (compaction, clear, resume), a line naming the hooks and `tool find`/`boot --task`, and the review queue size, capped at 6,000 characters and returned as `hookSpecificOutput.additionalContext`.
- `pre-tool-use`: `Bash` (and Codex `exec_command`/`shell`) commands, `Edit`/`Write`/`MultiEdit`/`NotebookEdit` paths, and every path in a Codex `apply_patch` go to `guardAction`, truncated to the guard's input limits. `block` and `needs_human` exit 2 with a lead line plus the cited guard text on stderr (capped at 4,000 characters). `warn` and `needs_review` exit 0 with that text as `additionalContext`. No `permissionDecision` is returned, so the hook never approves a call the permission system would ask about. Other tools pass through.
- Capture (`scripts/lib/memory/transcript.mjs`): `parseTranscript` reads Claude Code lines (`tool_use`/`tool_result`, `toolUseResult`) and Codex rollout lines (`function_call`/`function_call_output`, `custom_tool_call` for `apply_patch`), skips sidechains and unknown lines, and returns commands, edited files (root-relative), new files under `scripts/`, `bin/`, or `tools/`, and lasting failures: shell commands that failed and were never later run successfully, excluding routine commands (`grep`, `test`, `diff`, and similar), failures with no output beyond the exit code, and user refusals, interrupts, and hook blocks (at most 5). Failures and new scripts are written as a `## Failed` / `## Artifacts` summary and go through `closeSession` (non-strict), so the sessions importer's parser creates the candidates and each one cites `transcript:<session>:<line>` plus the command it names. Commands and edited files are context only. `planSessionClose` and `closeSession` gained a `tags` option, and hook candidates carry `session-close` and `auto-capture`; ids stay content-derived. The hook reads at most the last 16 MB of the transcript and skips it when its size and modification time match the last capture for the session (`.mnema/cache/hook-state.json`, 100 sessions kept). `stop` and `session-end` always exit 0.
- Git: `pre-commit` guards staged paths in chunks of 100 and exits 2 on `block`/`needs_human` (git then refuses the commit); warnings print and the commit continues. `post-commit` imports `HEAD` with the existing git importer as an `artifact` candidate, skipping commits that touch only `.mnema/`.
- Install (`scripts/lib/memory/hook-install.mjs`): targets `claude` (`.claude/settings.json`: `SessionStart` `startup|resume|clear|compact`, `PreToolUse` `Bash|Edit|Write|MultiEdit|NotebookEdit`, `Stop`, `SessionEnd`), `codex` (`.codex/hooks.json`: `SessionStart`, `PreToolUse` `Bash|apply_patch|Edit|Write`, `Stop`; Codex caps `SessionEnd` at 3 seconds), `git` (`post-commit`), and `pre-commit`. Ownership is by content: an entry is ours when its command mentions `MNEMA_BIN` and runs `hook <event>`. Merges keep every other key, group, and hook, append new groups after the user's, never change the matcher of a group shared with user hooks, and write only when the parsed content changes. Invalid JSON or a non-object `hooks` is skipped with a report and never overwritten. Uninstall removes only our entries. Git hooks go to `git rev-parse --git-path hooks` (so `core.hooksPath` and worktrees are honoured); an existing hook is renamed to `<name>.mnema-chained` and run first with its exit status kept, a symlinked hook or an existing chained file is skipped with a report, and uninstall restores the original.
- CLI path (the robustness decision): every command is `f="${MNEMA_BIN:-<absolute path of this workspace's scripts/mnema.mjs>}"; [ -f "$f" ] || exit 0; exec node "$f" hook <event>`. The absolute path makes a fresh install work with no environment setup, `MNEMA_BIN` lets each machine or clone point elsewhere (so a checked-in `settings.json` is usable by a team), and a missing file makes the hook a no-op instead of an error on every tool call. `mnema hooks status` reports each target, the path it calls, whether that path exists, and whether `MNEMA_BIN` is set; reinstalling rewrites the path in place. The root is not baked in, so the same entries work in every clone.
- Scaffold: `mnema scaffold ... --hooks <claude,codex,git,pre-commit|none>` (default `claude,git`) installs after the file plan and reports each change under "Harness Hooks" (text) and `hooks` (JSON). A dry run reports without writing. A root that is not a git repository reports the git hooks as skipped, and skipped targets and Codex trust are listed under "Needs Human Review". The canonical agent protocol gained a hooks line, mirrored in the scaffold template reference.
- Codex: current Codex supports Claude-compatible lifecycle hooks in `<repo>/.codex/hooks.json`, loaded only after the user trusts them in `/hooks`, so `--hooks codex` is opt-in and the scaffold reminds the user to approve it. Where hooks are not trusted, the `AGENTS.md` protocol plus the MCP server remain the fallback. Codex calls its transcript format unstable, so capture from Codex is best effort.
- Also fixed: seven memory files held literal NUL bytes as sort-key separators (git showed `compaction.mjs` and `lexical.mjs` as binary). They are now `\u0000` escapes with identical behaviour.
- Docs: the MCP tooling page replaces the hand-written hook sketches with an Automatic Hooks section (events, fail-open behaviour, CLI path, merge and chaining rules, Codex hooks); the model reference has a Harness Hooks section and threat-model lines; the scaffold template's file table lists the hook merges; the boot, capture, maintenance, and scaffold skills each mention what hooks now do automatically.
- Tests: `scripts/memory-hooks.test.mjs` (12 tests) covers session-start boot and compaction/clear re-injection with root discovery from a subdirectory; pre-tool-use allow, warn through `additionalContext`, Edit paths, block and needs_human with exit 2 and a cited reason, unguarded tools, and Codex `apply_patch`; fail-open on garbage and non-object input, unknown events, invalid ledgers, missing memory, and a missing event; the transcript parser on Claude and Codex fixtures; stop capture creating candidates only (accepted memory unchanged), with debounce and idempotence across a grown transcript and `session-end`; the settings merge keeping user hooks and other keys, byte-stable re-runs, status, uninstall back to the original, and invalid JSON left untouched; the installed command run through `/bin/sh` with a missing path (no-op) and with `MNEMA_BIN`; git chaining with the original hook still running, commit import, memory-only commits skipped, and clean uninstall; `core.hooksPath` with a blocking pre-commit guard; scaffold defaults, re-runs, and `--hooks none`; and timing (median of three CLI runs over a 300-record ledger, asserted under one second; about 70 ms locally for each of session-start and pre-tool-use).
- Deferred: capture uses deterministic transcript signals only, so decisions and learnings that live only in the conversation still need `close-session` from the agent (parsing the final message's sections, and a `UserPromptSubmit` hook that runs `boot --task` on the prompt, were left out to keep the queue low-noise). Every commit and every lasting failure becomes a candidate, which Phase 13 auto-review should triage. The hook commands need a POSIX shell, so native Windows shells are unsupported. The inbox write is not locked against concurrent hooks (Phase 17). The transcript parsers follow undocumented formats and may need updates when a harness changes them.

## Appended Phase: Phase 13: Evidence Verification And Automatic Review

Goal: once a project is scaffolded, the review queue drains itself. Candidates whose evidence a machine can check are accepted, merged, or rejected automatically, and a person reads one short digest of what could not be settled. The automation must resist hallucinated or poisoned facts: nothing is accepted on the say-so of a model or of the candidate's own text.

Deliverables:

- Deterministic evidence verification per evidence kind (`verified`, `unverifiable`, `contradicted`, with a reason), stored on the review event with content fingerprints and the HEAD commit so a later freshness check can detect drift.
- `mnema review auto [--dry-run] [--limit N] [--json]`: schema and redaction checks, machine verification, duplicate and conflict detection, policy risk tiers, and an optional AI reviewer (`anthropic`, `command`, or `none`), with every decision recorded as a normal review event by reviewer `auto`.
- A guard cap: records accepted by reviewer `auto` warn at most unless the policy opts in.
- `mnema review digest [--since]` writing `.mnema/projections/review-digest.md`.
- Hook wiring: the Stop/SessionEnd and post-commit hooks start auto-review in the background, configurable by `auto_review.trigger`; the scaffold enables it in machine-only mode unless `ANTHROPIC_API_KEY` is set.
- Read-only MCP tools with CLI parity, tests, and docs.

Implementation checkpoint:

- Schema (`schema.mjs`, `validate.mjs`): `REVIEWERS` gains `auto`. The review object may carry `verification` (`verified_at`, `head`, and per-entry `index`, `kind`, `status`, `reason`, `fingerprint`) and, only with `reviewed_by: auto`, `auto_review` (`decision`, `tier`, `reason`, `stages[]` of `{stage, status, detail}`, `model`, `ai` of `{verdict, confidence, reason}`, `input_hash`, optional `merged_into`). Both are validated strictly: known fields only, enums, single-line text of at most 500 characters, `sha256:<64 hex>` fingerprints, full commit ids, and indexes that point at the record's own evidence. Unknown `review` fields are now schema errors. The review CLI and MCP still accept only `agent` and `human`.
- Verification (`scripts/lib/memory/evidence-verify.mjs`): `file` refs accept `path`, `path:N`, `path:N-M`, and `path#LN-LM`; the file must resolve (after `realpath`) inside the root, be a regular file of at most 2 MB, and contain the whitespace-normalized quote within 5 lines of the cited range (or anywhere, with a different reason). Absolute, `..`, symlinked-outside, missing, and directory refs are unverifiable; a range past the end of the file or an absent quote is contradicted. `commit` refs accept `sha` or `sha:path,path` and use `git cat-file -e`, `git show --name-only`, and `git log -1 --format=%B` (no shell, validated hex ids): a missing commit is contradicted in a full clone and unverifiable in a shallow one or outside git; untouched claimed paths and a quote absent from the message are contradicted. `command` refs are verified when the command text appears in a session source the record cites as `conversation` evidence: a hook transcript (`transcript:<session>:<line>`, located through `hook-state.json`, which now records `transcript_path`) or a project file; absence is only unverifiable, because a command can legitimately be cited without appearing in that source. `test` refs verify a `pass N fail M` quote against the tests importer's parser or find another quote in the file. `url` and `conversation` are always unverifiable. The scripts importer's synthetic `referenced by <script>` quote is checked as "the script names the doc". Fingerprints are sha256 of the cited lines (whole file without a range) for `file` and of the whole file for `test`. Hook state reading moved to `hook-state.mjs` and the transcript tail reader to `transcript.mjs` so verification does not import the hook runtime.
- Policy (`auto-review-config.mjs`, `policy.mjs`): an optional, strictly validated `auto_review` section with `trigger` (`session-end`, `post-commit`), `low_risk_types` (default `script`, `workflow`, `result`, `experiment`, `failure`; `decision`, `invariant`, `operator_action`, and `supersession` cannot be listed), `min_confidence` (0.8, range 0.5 to 1), `allow_auto_block` (false), `limit` (25), `timeout_ms` (120000), and `ai` (`provider` `none`/`auto`/`anthropic`/`command`, `model` `claude-haiku-4-5-20251001`, `escalation_model` `claude-opus-5`, `command` argv, `timeout_ms` 30000, `max_retries` 2, `max_response_bytes` 65536, `max_evidence_chars` 8000). Without the section hooks never trigger and the AI provider is `none`. There is no key field; an `api_key` is an unknown-field error and also trips the redaction check.
- Pipeline (`scripts/lib/memory/auto-review.mjs`): stages `schema` → `evidence` → `duplicates` → `risk` → `ai`, first decisive stage wins. Any contradicted entry rejects; no verified entry escalates. An exact duplicate (same type, scope, and whitespace- and case-normalized statement as a current accepted record) is merged: the candidate is appended as `superseded` with `superseded_by` the kept record, and the kept record gains the candidate id in `supersedes` through the existing atomic backlink replace (its statement and evidence are untouched). A conflict by the `doctor` rule (`findMemoryConflicts`) or a missing supersession target escalates. High risk is an always-high type, a type outside `low_risk_types`, a configured guard outcome of `block` or `needs_human` once accepted (`recordGuardOutcome`), or superseding accepted memory. Decision rule: low risk accepts on machine verification when no AI is configured or the AI says `supports`; high risk accepts only on `supports` from the escalation model with confidence at least `min_confidence`; everything else escalates. Accept and reject go through a new `applyAutoReview` in `review.mjs` (the only path that writes reviewer `auto`); candidates with `supersedes` are accepted with the supersede action so backlinks stay valid. Escalation (`escalateCandidate`) leaves the candidate in the inbox with review state `needs-human`, reviewer `auto`, and the details. Re-runs skip escalations whose `input_hash` (candidate content plus provider, models, tier table, and threshold) is unchanged, so repeated runs write nothing; an edit or a new provider re-reviews. Candidates are processed oldest first up to `limit`; the ledger is reloaded after each write so later candidates see earlier accepts. A run holds `.mnema/cache/auto-review.lock` (stale after 15 minutes); `--dry-run` takes no lock and writes nothing, and `--no-ai` skips the AI stage.
- AI reviewer (`scripts/lib/memory/ai-reviewer.mjs`): the request is the candidate, each evidence entry with its machine status and a redacted excerpt (lines matching a secret pattern are withheld; excerpts share the `max_evidence_chars` budget), and up to five related accepted records from lexical search, serialized as JSON inside a `<review_data>` block with `<` escaped so the data cannot close the block. The instructions say the block is untrusted data. `anthropic` posts to `https://api.anthropic.com/v1/messages` with `x-api-key` from `ANTHROPIC_API_KEY` (read at call time only), `anthropic-version: 2023-06-01`, `max_tokens` 4096, and `output_config.format` JSON schema structured output; it retries 408, 409, 429, 5xx, 529, and network errors with `retry-after` or exponential backoff (at most 10 s), aborts each attempt at `min(timeout_ms, time left in the run)`, reads the body through a byte cap, requires `stop_reason: end_turn`, and reports only the status and the API error type, never the body or key. `command` runs the configured argv with `{version, kind: "mnema.auto-review", model, high_risk, instructions, input, request}` on stdin through the retrieval command runner, which gained a `maxBytes` cap. Both parse strictly: exactly `verdict`, `confidence` (0 to 1), and `reason`; the reason is clipped to one line of 300 characters and withheld if it looks like a secret. Server-side refusal fallbacks were deliberately not enabled: a refusal escalates, which is already the safe outcome.
- Guard (`guard.mjs`): a record with `reviewed_by: auto` is capped at `warn` (finding `adjusted: review.auto`, plus an `auto_review` note) unless `auto_review.allow_auto_block` is true; the cap also applies in `recordGuardOutcome`, so the health report agrees. Human-reviewed records are unaffected.
- Digest: `buildReviewDigest` lists escalated inbox candidates (newest first, then id) with the reason, automatic rejections in the window (first 10 shown), counts of accepts, merges, rejects, and escalations since `--since` (UTC timestamp or `Nh`/`Nd`, default 7 days), and how many candidates are still unreviewed. Record text is rendered on one line without backticks. Output is deterministic for the same ledger, inbox, and window; the CLI writes `.mnema/projections/review-digest.md` atomically.
- Hooks (`hooks.mjs`): after a Stop/SessionEnd capture or a post-commit import, `triggerAutoReview` checks `auto_review.trigger`, that some inbox candidate is unreviewed, and that no fresh lock exists, then spawns `node mnema.mjs review auto --root <root> --background` detached with `stdio: 'ignore'` and the inherited environment (the key never appears in argv). The background run sets its deadline from `timeout_ms`, refreshes the digest, and writes one summary line to `hook.log`; a failed trigger is logged and never changes the hook result. Measured locally: the post-commit hook takes about 250 ms both with the trigger on and off (the git import dominates), and the test asserts the hook returns in under 2 s while the stubbed reviewer sleeps 2.5 s.
- Scaffold: new policies include `"auto_review": {"trigger": ["session-end", "post-commit"], "ai": {"provider": "auto"}}`, so auto-review runs from hooks in machine-only mode unless `ANTHROPIC_API_KEY` is set at run time. The scaffold skill tells the user that with the key set, redacted excerpts go to the Anthropic API.
- MCP (`mcp-tools.mjs`): `mnema_review_digest` (read-only, never writes the digest file) and `mnema_review_auto_preview` (`review auto --dry-run --no-ai`: read-only, no AI call), both through `operations.mjs`, which re-exports `runAutoReview`, `reviewDigest`, and `autoReviewPayload`. Applying auto-review stays CLI- and hook-only.
- Docs: the model reference gains Evidence Verification and Automatic Review sections, the `auto` reviewer and review fields in the Review Contract, the guard cap, the hook trigger, and threat-model lines for auto-review and the untrusted AI reviewer; the policy reference gains an Auto Review section; the maintenance skill starts review from the digest; the scaffold skill and template note the default; the maintenance and MCP tooling pages document the commands, providers, key handling, and the background trigger.
- Tests: `scripts/memory-auto-review.test.mjs` (12 tests) covers file verification (cited and elsewhere quotes, a fabricated quote, a range past the end, missing, `..`, a symlink outside the root, `#L` anchors, and fingerprints that ignore edits elsewhere but change with the cited lines); commit, test-output, command (transcript through hook state and a session file), url, and conversation verification, including a non-git root; reject on a fabricated quote, escalate on unverifiable-only evidence, and low-risk accept with stored verification; merge into an accepted duplicate with a valid ledger, conflict escalation, and high-risk escalation without AI; the command reviewer's supports, low-confidence, contradicts, malformed, and extra-field answers; prompt injection in a quote and in a statement not changing the decision, and the data block escaping; the anthropic provider through a mocked `fetch` (headers, model choice, structured output, a 429 retry, refusal, truncation, prose around JSON, 401 without retry, an oversized body) with the key absent from results and every file under `.mnema`; the key rejected as a policy field and absent from CLI output, the background run, the command provider's input, and memory files; the guard cap, the opt-in, and the uncapped human control; dry run leaving every project file byte-identical and predicting the real run; idempotent re-runs, re-review after an edit, and `--limit`; digest counts, determinism, file contents, `--since` parsing, and the MCP tools writing nothing; and the background trigger (hook time, the run completing, the digest written, argv without the key, trigger off without the section, and a failing spawn not affecting the stop hook). The full memory suite is 139 tests.
- Deferred: evidence freshness (re-verifying accepted records against stored fingerprints and HEAD) is Phase 14. The background run and hook capture both rewrite `inbox.jsonl` without a shared lock, so a capture that lands during a run's inbox rewrite can be lost (Phase 17; the run lock only prevents overlapping runs). Every git commit is imported as an `artifact` candidate, which is high risk by default, so without an AI reviewer each commit escalates; a project that finds this noisy can add `artifact` to `low_risk_types` or turn off the git trigger. Conversation-only candidates, including most decisions captured from summaries, always escalate because conversation evidence is unverifiable. Duplicate detection is exact after whitespace and case normalization; paraphrases reach the AI reviewer as related records but are not merged (Phase 15 semantic retrieval could help). The anthropic provider uses the public endpoint only (no base-URL override, proxy, or cloud-provider clients). No live API call was made in this phase; the request shape follows the current Messages API documentation and is covered by mocked tests.

## Appended Phase: Phase 14: Evidence Freshness And Automatic Recheck

Goal: once memory is accepted it stays honest without anyone watching it. When a cited file, line range, or commit changes, the record is re-anchored if the content only moved, and otherwise shown everywhere as possibly stale until an automatic recheck confirms it, retires it, or hands it to a human. Nothing stale is presented as current, and possibly stale memory never blocks an action.

Deliverables:

- `scripts/lib/memory/freshness.mjs` and `mnema freshness check [--json]`: re-fingerprint the verified evidence of every current accepted record and classify it `fresh`, `moved` (re-anchored with an appended event), `changed`, or `gone`; records accepted without a fingerprint get one baseline.
- A "needs recheck" state represented by appended events, never in-place edits, with schema and validation; labels in boot, search, tool lookup, and doc blocks; a guard cap at `warn` with a "may be stale" note.
- `mnema freshness recheck`: the Phase 13 pipeline on current content; supported reconfirms, contradicted retires (reviewer `auto`, cited reason), unclear escalates to the digest; Phase 13 tier rules.
- Triggers: an incremental background check from the post-commit hook, a session-start note, and freshness in `report`, `maintain`, and `doctor`; a strictly validated policy `freshness` section.
- Commit artifacts from the git importer with machine-verified commit evidence are low risk by default.
- Read-only MCP freshness status with CLI parity, tests, and docs.

Implementation checkpoint:

- Representation (the design decision): freshness lives in its own append-only log, `.mnema/freshness.jsonl`, not in `events.jsonl`. Ledger ids are unique and every consumer (search, guard, projections, report, bundles, federation) reads `events.jsonl` as records, so events about a record could not go there without a second record shape everywhere. Each line is a `project-memory.freshness.v1` event (`id` `fresh_<24 hex>` derived from content, `record_id`, `event`, `at`, `head`, `reviewed_by: auto`, `reason`, per-entry `evidence` of `{index, kind, class, ref, fingerprint, reason}`, and `recheck` on `reconfirm`/`escalate`, the `auto_review` shape with decision `reconfirm` or `escalate`). `validate.mjs` checks events strictly (known fields, an existing record, reviewer `auto`, indexes and kinds matching the record's evidence, project-relative refs, fingerprints, one-line reasons, redaction, unique ids); `mnema validate` checks the log with the ledger, and every read refuses an invalid log like an invalid ledger. `schema.mjs` adds the event, class, and recheck enums, `retire` to `AUTO_REVIEW_DECISIONS`, the layout entry, and `RESERVED_RECORD_FIELDS` (`freshness`), which a stored record may not carry.
- State (`scripts/lib/memory/freshness-state.mjs`, pure apart from reading the log, so auto-review and operations use it without an import cycle): anchors start from `review.verification` (verified `file`/`test` entries with a fingerprint, verified `commit` entries) and are folded forward in log order. Events are `baseline`, `verify`, `reanchor`, `needs_recheck`, `reconfirm`, and `escalate`. Anchors move only on `fresh` or `moved` entries of check events and on `reconfirm`, so a record stays `needs_recheck` until a recheck reconfirms it or its original content returns (then a `verify` clears it); an entry a baseline found stale with no anchor is verified from scratch on each check. An unchanged `needs_recheck` (same classes and refs) is not written again.
- Classification (`freshness.mjs`): `file` refs with a range compare the sha256 of the cited lines; on a mismatch the nearest identical block of the same length elsewhere in the file is a move, then a window of the same length holding the quote (when the quote is no longer at the cited lines) is a move with a new fingerprint; otherwise `changed` (including a range now past the end). Whole-file refs and `test` output compare the file. A missing file is looked up through git renames (`git diff -M --name-status -z <head at last verification>` against the working tree, else `git log -M --diff-filter=R` over the last 200 commits, chains followed), then compared at the new path; no rename means `gone`. Commits are `fresh` while `git cat-file -e` finds them, `gone` in a full clone otherwise, `unchecked` in a shallow clone or outside git. Re-anchored refs keep the original style (`path:N-M` or `path#LN-LM`). A baseline is a full Phase 13 verification mapped to classes (contradicted `changed`, missing commit `gone`, missing file `gone` unless renamed). A full check also re-verifies a record from scratch once its last verification is older than `freshness.max_age_days` (default 90). File reads are cached per run, block searches are bounded (2,000,000 line comparisons), and git runs without a shell with validated ids. Measured locally on a 300-record ledger over 30 files of 400 lines: 61 ms with everything fresh, 128 ms with every record moved, 41 ms for an incremental check of one path.
- Labels: `loadValidatedLedger` and `loadValidatedCorpus` (operations.mjs) fold the log and return current accepted `needs_recheck` records with a read-time `freshness` field on a shallow copy; writers read the ledger raw, the index strips the field, and maintenance validates the stored shape. `recordLine` renders `POSSIBLY STALE (cited evidence changed on <time>; recheck pending):`, so boot, search, tool lookup, guard output, projections, and doc blocks all say it; boot returns `possibly_stale` (a count). The guard caps such a record at `warn` before the auto-review and needs-human caps (finding `adjusted: freshness.needs_recheck`) and adds a `freshness` note naming the records that "may be stale"; the pre-tool-use and pre-commit hooks therefore never block on them.
- Recheck (`recheckFreshness`): holds the auto-review lock (exported from `auto-review.mjs`; the background run waits for it until its deadline), processes `needs_recheck` records by id up to `freshness.limit`, and verifies each against its re-anchored evidence with `verifyRecordEvidence`; a missing file counts as contradicted. Stages are `evidence`, `risk` (`riskTier`, the Phase 13 tiers), and `ai` (the Phase 13 reviewer and request builder). Decisions: any contradiction retires; no verified entry escalates; low risk without an AI reviewer reconfirms; with one, `supports` reconfirms (high risk needs the escalation model at `min_confidence`), `contradicts` at `min_confidence` or more retires, and anything else (a malformed or failed answer, `insufficient`, low confidence) escalates. Reconfirm and escalate append events; an escalation is skipped on re-runs while its input hash (record, current refs, statuses, and fingerprints, and reviewer settings) is unchanged. Retirement goes through a new `retireAcceptedRecord` in `review.mjs`: it appends a `retired` record (`mem_recheck_<hash>`, reviewer `auto`, `review.verification`, `review.auto_review` with decision `retire`, the old evidence, tag `auto-recheck`, `supersedes` the old id) and sets the old record's supersession backlink, the one in-place change the contract already allowed; the inbox is not rewritten. Script and workflow records keep their type, so tool lookup and the guard warn about the retired command; others become a retired `supersession`. The statement names the record and the machine reason and never copies the AI reviewer's text. The review digest gained "Possibly Stale Memory" (records whose last event is `escalate`) and "Retired By Recheck" sections.
- Triggers and reporting: a post-commit import now also calls `triggerFreshness`, which, when `freshness.trigger` lists `post-commit`, spawns `mnema freshness check --head --background` detached (`stdio: ignore`, inherited environment). The background run reads the paths `HEAD` changed (`git diff-tree -M --root`, both sides of a rename), checks only records whose `file` or `test` evidence cites one of them (no baselines or age re-verification of others), and with `freshness.auto_recheck` rechecks what is flagged and refreshes the digest, all inside `freshness.timeout_ms` (default 60 s), logging one line to `hook.log`. Session start appends "N memories may be stale" when any are (and `freshness.enabled`). `maintain` runs a full check before the index and projections (dry run under `--check`, listing unrecorded results as information); the report gains an Evidence Freshness section (recorded possibly stale records, escalations, never-verified and overdue counts, last check) and a `possibly_stale` problem item; `doctor` lists possibly stale records.
- Policy (`freshness-config.mjs`): `enabled` (true), `trigger` (`[]`; only `post-commit`), `auto_recheck` (false), `max_age_days` (90, 1 to 3650), `limit` (50), `timeout_ms` (60000), unknown fields rejected. The scaffold writes `{"trigger": ["post-commit"], "auto_recheck": true}`.
- Commit artifacts (the Phase 13 follow-up): `auto_review.low_risk_commit_artifacts` (default true, strictly a boolean) makes a candidate low risk when `isImportedCommitArtifact` holds (type `artifact`, `created_by: importer`, tag `git`, a `mem_import_git_` id, only `commit` evidence) and every entry is machine-verified. They only state that a commit exists, `artifact` has no guard rule, and an automatically accepted record cannot block anyway, so without this every commit reached the human digest. Agent- or human-recorded artifacts stay high risk. The flag is part of the auto-review input hash, so earlier commit escalations are re-reviewed once.
- MCP: `mnema_freshness_status` (read-only) returns `freshnessStatus`: the policy settings, the recorded summary, and a dry-run check; its structured content equals `mnema freshness status --json`. `freshness check` and `recheck` stay CLI- and hook-only.
- Docs: the model reference gains an Evidence Freshness section (classes, log format, events, labels, guard cap, recheck table, retirement), plus the reviewer and status notes, the guard trust rule, the hook table, report and maintain notes, the bundle exclusion, and threat-model lines; the policy reference gains a Freshness section and the `low_risk_commit_artifacts` field; the maintenance skill gains a step for possibly stale memory; the boot skill says how to treat a `POSSIBLY STALE` record; the scaffold skill and template mention the new default; the maintenance and MCP tooling pages document the commands, classes, recheck outcomes, and the trigger.
- Tests: `scripts/memory-freshness.test.mjs` (14 tests) covers every class with re-anchoring after a line shift and a committed rename, a clean re-run writing nothing, and restored content clearing the flag; quote relocation; pre-Phase 13 baselines (including a missing commit as `gone`, taken once, then compared like any other); age re-verification; determinism of output and log bytes across two identical projects; labels in boot, search, tool lookup, doc blocks, projections, the session-start note, `doctor`, and the report, and the reserved field; the guard downgrading a configured block to `warn` with the note, and the pre-tool-use hook not blocking; recheck through the stub command reviewer (supports reconfirms, contradicts retires with a valid ledger and a tombstone, malformed escalates onto the digest, an unchanged escalation is skipped) with every original ledger line byte-identical except the retired record's backlink fields and exactly one appended line; machine-only recheck (contradicted and missing evidence retire, low risk reconfirms, high risk escalates, dry run predicts the run); the incremental post-commit run checking only the record whose cited file the commit changed, the hook spawning it detached, and the trigger staying off without the section; the CLI background run with automatic recheck; the commit-artifact tier (importer artifact low risk and accepted, agent artifact high risk, the flag turned off); strict policy and log validation; and MCP parity with nothing written. `memory-report.test.mjs` turns freshness off for its fixture (which cites files the temporary project lacks) and expects the new maintain step; `memory-mcp.test.mjs` lists the new tool. The full memory suite is 153 tests.
- Deferred: `freshness.jsonl` is not part of export bundles (an imported project starts from each record's stored fingerprints and re-anchors on its first check) and not read by federation, so a possibly stale record can still be proposed for sharing. Moves are found only as exact line blocks or quote windows; a paraphrased or reflowed passage is `changed` and goes to recheck. Rename detection sees committed and staged renames, not an unstaged `mv`. `command`, `url`, and `conversation` evidence is never re-checked, so a record citing only those is never flagged. The post-commit check follows `file` and `test` paths only; commit evidence is checked in full runs. A retirement relies on the AI reviewer only at `min_confidence` or more, but a machine contradiction retires even a human-accepted high-risk record (reversible by recording it again). The background freshness run and auto-review append to `freshness.jsonl` and `inbox.jsonl` without a shared write lock (Phase 17). There is no scheduled full check yet; `maintain` or the Phase 16 nightly upkeep should run one.

## Appended Phase: Phase 15: Meaning-Based Retrieval And AI Judgement

Goal: memory works hands-off and resists misses and drift that exact matching cannot see. Projects get the best embedding provider available with zero configuration and keep working offline; near-duplicates and conflicting claims are caught before they are accepted; an action that matches no record by path still hears about a known trap with the same meaning; answered questions and paraphrased stale claims are surfaced; and similarity alone never changes accepted memory.

Deliverables:

- Real embedding providers: `ollama` (local HTTP, `OLLAMA_HOST`, `/api/embed`, `nomic-embed-text`), `voyage` (Voyage AI, key only from `VOYAGE_API_KEY`, `input_type` query or document), and `auto` (probe Ollama, else Voyage when keyed, else `local`), with timeouts, retry limits, batching, and size caps; a cache keyed by provider, model, and content hash that a model change invalidates; `auto` with semantic retrieval on as the scaffold default.
- Semantic duplicate and conflict detection in auto-review.
- A path-less semantic guard step that warns at most, within a strict hook latency budget.
- Semantic answered-question suggestions (session close, report) and paraphrased stale-claim suggestions (docs drift), with AI-confirmed closing of open questions in auto-review.
- The Phase 14 follow-up: a recheck never retires a human-reviewed record.
- A paraphrase retrieval eval with recorded recall@3 and MRR; tests; docs.

Implementation checkpoint:

- Providers (`scripts/lib/memory/retrieval-adapters/embedding-providers.mjs`): `postJson` over built-in fetch with an `AbortController` timeout per attempt, retries only for 408/409/429/5xx/529 and network errors (Retry-After or exponential backoff, capped at 5 s), a deadline that cuts timeouts and stops retries, a 64 MiB response cap, and fixed error texts (status plus a plain-identifier error type, or "network error"), so a header value can never reach a message. Texts are redacted line by line and capped at 8000 characters; batches follow `batch_size` (default 64, at most 1000, Voyage's limit). Ollama sends `{model, input, truncate: true}` with nomic's `search_query: ` / `search_document: ` prefixes; Voyage sends `{input, model, input_type, truncation: true}` with `Authorization: Bearer` and reorders `data` by `index`. The Voyage default model, `voyage-4`, was checked against docs.voyageai.com (embeddings guide and API reference) during implementation. Shared HTTP helpers moved to `scripts/lib/memory/http.mjs`, which the AI reviewer now uses too.
- `auto`: a `GET /api/tags` probe (300 ms) that also requires the model to be pulled, cached per process and per fetch implementation; then `VOYAGE_API_KEY`; then `local`. `MNEMA_EMBEDDINGS_PROVIDER` forces a choice (CI, tests). The resolution is recorded in `.mnema/cache/embeddings/auto-provider.json` (provider and key, no secret) for the hook. When the chosen provider fails, `withFallback` switches the session to `local` with a note, so search never loses its semantic ranking to an outage. `model` is rejected with `auto` and `local`.
- Cache (`embeddings.mjs`): one file per provider name, stamped with the provider key (`ollama:<model>`, `voyage:<model>`, `local-v1-512`, or the command hash); entries are `sha256(key + "\n" + text)`; a stamp mismatch discards the file (schema `project-memory.embeddings.v2`). Query, action, and doc-passage vectors are never cached. `embedWithCache` gained a cache-only mode that reports missing vectors instead of computing them, and providers with input types embed documents and the query in separate calls.
- Policy: `retrieval.adapters.embeddings` gains providers `auto`, `ollama`, `voyage` and fields `batch_size` and `max_retries`; the scaffold writes `{"adapters": {"embeddings": {"enabled": true, "provider": "auto"}}}` (`defaultRetrievalConfig` stays off, so existing projects are unchanged). A new strictly validated `semantic` section (`semantic-config.mjs`) holds the thresholds (null means a per-provider default: `local` 0.9/0.75/0.45/0.5, model providers 0.92/0.85/0.6/0.62 for duplicate/conflict/suggest/guard), `lexical_agreement` (0.5), `guard_top_k` (3), `guard_budget_ms` (150), `guard_ai_confirm` and `suggest_ai_confirm` (false), `close_questions` (true), `close_min_confidence` (0.9), and `max_ai_checks` (10). Semantic steps run only when the embeddings adapter is enabled.
- Judgement (`scripts/lib/memory/semantic.mjs`): `openSemantic` resolves the provider once per operation and exposes cached document and uncached query embedding with the fallback. The AI judge reuses `createAiReviewer` (which now takes per-call `instructions` and `kind`) with task instructions `same_fact`, `answers_question`, `guard_relevance`, and `restates_claim`, the same strict verdict object, and redacted, capped request items; calls are counted against `max_ai_checks`.
- Auto-review: the `duplicates` stage runs `semanticDuplicateCheck` against current accepted records of the same type and scope when the machine checks pass, and also when the lexical same-subject conflict rule fires (a rewording confirmed as the same fact merges instead of escalating). A claim within `duplicate_threshold` merges on an AI `supports` at `min_confidence`, or without an AI reviewer when stemmed-word Jaccard reaches `lexical_agreement`; `contradicts` escalates as a conflict; anything else escalates as a possible near-duplicate. For conflict-prone types a subject within `conflict_threshold` with a different claim is AI-judged (`contradicts` escalates, `insufficient` continues, `supports` merges) or escalated. Results stay inside the one `duplicates` stage entry (the stage list is capped at five). The semantic provider key and settings join the input hash only when semantic judgement is on. After a written (or dry-run) accept of a result or decision, `findClosableQuestions` picks up to two open questions within `suggest_threshold` and asks the escalation model; `supports` at `close_min_confidence` or more writes a retired `supersession` tombstone (`buildQuestionClosure`, id `mem_answered_<hash>`, reviewer `auto`, decision `close`, stages `duplicates` and `ai`, tag `auto-close`) through `retireAcceptedRecord`. `close` joins the auto-review decision enum; the run result lists `closed` (counts are unchanged), and the digest gains "Open Questions Closed Automatically". The background run warms the embedding cache afterwards.
- Guard: `guardAction(root, input, { semantic })` with `full` (CLI, MCP), `cache-only` (pre-tool-use hook), or `off` (pre-commit hook). Only when no finding or note cites a record, `semanticGuardFindings` compares the action text (command, paths, scripts, tags) with accepted, current traps, failures, and operator actions and adds up to `guard_top_k` findings `{outcome: warn, rule: semantic.similar_record, score}` plus a `semantic` note; `guard_ai_confirm` drops matches the judge rejects (full mode only). The result carries `semantic: {status, detail}` without timing, so output stays deterministic. Cache-only mode: `auto` uses the recorded resolution (none recorded: off); a `command` provider skips; any missing record vector skips; the action vector is embedded in process (`local`) or over HTTP with the remaining budget as timeout; no AI call; a result past the budget is discarded. Measured on this machine with `local` and a warm cache, the cache-only step takes a median of 2 ms with 13 records and 3 ms with 300 records (max 4 ms, 20 runs each), well inside the 150 ms default.
- Suggestions: `closeSession` adds `semantic:<score>` reasons (and AI verdicts with `suggest_ai_confirm`) to `stale_questions` through `mergeQuestionSuggestions`; the hooks pass `semantic: false`. `memoryReport` adds `possibly_answered_questions` (lexical and semantic) to the JSON and a Markdown section when non-empty. `checkDocsDrift` adds `suggestions` of category `paraphrased_claim` and `semantic` status: `prosePassages` (docs-drift.mjs) yields prose lines of six or more words outside blocks, fences, headings, and qualified lines (capped at 2000); a line within `suggest_threshold` of a superseded record that does not name it and scores at least 0.05 above the record's replacement is suggested (top 20), never setting `drift`.
- Freshness fix: `decideRecheck` routes both retire paths (machine contradiction and a confident AI `contradicts`) through `retireOrEscalate`: only `reviewed_by: auto` records are retired; others escalate with "possibly stale: <reason>; reviewed by <reviewer>, so it is escalated to a human instead of retired" and appear under "Possibly Stale Memory". `maintain` gains an `embeddings` step when semantic judgement is on.
- Eval: `docs/registry` adds nine paraphrase queries that share no content word (after stemming and a small stopword list) with their target in the retrieval-eval corpus, and a concept-group stub provider (a `command` that counts synonym groups) standing in for a model. Recorded recall@3 / MRR over those queries (limit 10, k 3): lexical 0.5556 / 0.3287, `local` 0.5556 / 0.3287, semantic stub 1 / 0.8333. The lexical scorer still reaches five targets through partial-term matches, and `local` adds nothing on paraphrases, as expected for a synonym-blind provider. The original fourteen queries with the semantic stub stay at or above the Phase 8 baseline minimums (0.78 / 0.76), and the Phase 8 eval is unchanged. The test fails when the measured numbers drift, so a change to ranking has to update the file.
- Docs: the model reference gains a Semantic Judgement section, the provider table and cache contract under Retrieval, the `close` decision, semantic notes in Automatic Review, Guard, Session Close, Docs Drift, the recheck table change, and threat-model lines; the policy reference gains the new providers and fields and a Semantic section; the boot skill explains a `semantic.similar_record` warning; the maintenance skill covers near-duplicate escalations, closed questions, paraphrase suggestions, and the recheck rule; the scaffold skill and template mention the new default; the maintenance and MCP tooling pages document providers, the four judgement points, and the hook budget.
- Tests: `scripts/memory-semantic.test.mjs` (12 tests, all offline: mocked fetch, a concept-count command provider, and a command AI stub) covers auto selection and fallback (Ollama down or unpulled, a Voyage key, the override, a hanging probe, a search falling back to `local`), Ollama and Voyage request shapes, batching, redaction, retries, timeouts, count checks, and policy validation, keys never appearing in errors, notes, results, or `.mnema/` files, cache invalidation on a model change and cache-only reads, near-duplicate merge (lexical agreement and AI-confirmed) and escalation, semantic conflict escalation and AI judgement, the path-less guard (warn cap over a block rule, path precedence, cold and warm hook runs, the budget, a slow provider, command and unresolved `auto` skips, AI confirmation), session-close and report suggestions, AI-confirmed question closing (not without AI, not below 0.9, dry run), paraphrased drift suggestions, the freshness fix, and the eval. `memory-freshness.test.mjs` adds the human-reviewed escalation case. The full memory suite is 166 tests.
- Deferred: the default thresholds were set against the concept stub and the `local` provider; no real Ollama or Voyage model was available to calibrate them, so a pilot (Phase 19) should tune them. The hook's semantic guard needs a warm cache: until background auto-review or `maintain` has run, it is skipped, and there is no dedicated `warm` command (Phase 16 nightly upkeep is the natural place). CLI and MCP guard calls in full mode may call the embeddings provider per call. Question closing looks only at answers accepted in the same run, not retroactively. The HTML report does not yet render the answered-question suggestions (Markdown and JSON do). The embeddings cache and `auto-provider.json` are written without a cross-process lock (Phase 17). Semantic dedupe compares only records of the same type and scope.

## Appended Phase: Phase 16: Scheduled Upkeep

Goal: once a project is scaffolded, memory keeps itself current with no human or agent remembering to run anything. One unattended job does every maintenance step each night, a laptop that slept through it catches up at the next session, and the only human touchpoint is one session-start line pointing at the review digest.

Deliverables:

- `mnema upkeep [--json] [--dry-run] [--time-budget <s>]`: validate, a full freshness check plus recheck, auto-review of the whole inbox, embedding cache warm-up (also `mnema embeddings warm`), the index and all projections, marker blocks in docs that already have markers, docs drift, the compaction summary, the digest, and the report with `report.html`; exit 1 only for broken memory; a run record and a lock.
- Local scheduling without external services, installed by the scaffold and by `mnema schedule install|uninstall|status`: a per-user launchd agent on macOS, a systemd user timer or marked crontab line on Linux; idempotent, touching only its own entries.
- Catch-up from the session-start hook when the last run is older than 36 hours.
- An opt-in GitHub Actions workflow template that opens or updates one pull request.
- The session-start review note; tests; docs.

Implementation checkpoint:

- Upkeep (`scripts/lib/memory/upkeep.mjs`, `runUpkeep`): wraps `maintain` instead of duplicating it. `runMaintenance` in `operations.mjs` was split into exported steps (`freshnessCheckStep`, `indexStep`, `embeddingsStep`, `projectionsStep`, `maintenanceStep`, `loadValidatedMemory`) that both commands call; maintain's behaviour and output are unchanged. Upkeep's steps, in order: `validate` (always), `freshness` (full check, then `recheckFreshness` with limit 500 and `waitForLock`), `auto-review` (`runAutoReview` in passes of 500 until nothing is deferred, no progress, 20 passes, or the deadline), `embeddings`, `index`, `projections`, `doc-blocks`, `docs-drift`, `compaction`, `digest`, `report` (`report.html`). Memory is reloaded after each step that writes it. A step that throws is recorded as `failed` with a one-line error (300 characters), the later steps run, and the run status is `degraded`; only an invalid ledger, inbox, freshness log, or policy (before or after a step) returns `ok: false`, recorded as `broken`, CLI exit 1. Routine findings (drift, escalations, possibly stale records, a provider failure, malformed markers) exit 0.
- Time budget: `--time-budget` (1 to 3600 s) or `upkeep.time_budget_s` (600) sets a deadline passed to the freshness check, recheck, auto-review, and embeddings; once it passes, those three steps are skipped (`time budget used up`) and the local steps after them still run, so projections, the digest, and the report describe the ledger as it is. Docs drift drops its semantic suggestions after the deadline.
- Doc blocks: the doc set is `maintenance.docs`, else the default README, AGENTS, CLAUDE, `docs/`. Only docs with at least one well-formed block and no malformed marker go to `syncDocBlocks`; a doc without markers is never written, and a doc with a malformed marker is left unchanged and named in the step error while the others are still synced (plain `project docs --sync-blocks` still refuses the whole set).
- Lock and record: `.mnema/cache/upkeep.lock` (exclusive create; stale after the budget plus 10 minutes, then replaced) makes an overlapping run skip with exit 0 and no record. Each real run writes `.mnema/cache/upkeep-last.json` atomically (`mnema.upkeep-run.v1`: `started_at`, `finished_at`, `duration_ms`, `time_budget_s`, `status` `ok`/`degraded`/`broken`, `report_status`, `needs_review`, headline `counts`, per-step `name`, `status`, `detail`, `duration_ms`, and `counts`, and `errors`). `needs_review` is the digest's escalated candidates plus possibly stale records a recheck escalated. `upkeep.enabled: false` makes the command report `disabled`, take no lock, and write nothing.
- Dry run: no lock, no record, no index or embeddings step, projections and doc blocks compared instead of written, compaction and digest built but not written, and the report built without HTML. To make it truly write nothing, `openSemantic`, `resolveEmbeddingProvider`, and `embedWithCache` gained a `persist` option (false: compute vectors but never write the embedding cache or the `auto` resolution), which `runAutoReview` now passes as `!dryRun`, and `checkDocsDrift` and `memoryReport` accept. This also fixes `review auto --dry-run`, which used to warm the cache.
- Embeddings warm (the Phase 15 gap): `warmEmbeddings` in `operations.mjs` and `mnema embeddings warm [--json]`; `warmSemanticCache` now reports `records` and `embedded` counts and takes a deadline. Status `off` when semantic judgement is off, `failed` (a result, not an error) when the provider fails.
- Policy (`upkeep-config.mjs`): an optional, strictly validated `upkeep` section: `enabled` (true), `time` (`null` or 24-hour `HH:MM`), `time_budget_s` (600, 30 to 3600), `catch_up_hours` (0 = off, up to 720), `steps` (the ten step names, no duplicates, `validate` rejected with a hint; they always run in the fixed order). The scaffold writes `{"catch_up_hours": 36}`.
- Scheduling (`scripts/lib/memory/schedule.mjs`): every scheduler runs one job script, `~/.mnema/schedule/<id>.sh` (`<id>` is 12 hex characters of sha256 of the absolute project path), which uses the Phase 12 resolution `${MNEMA_BIN:-<absolute CLI path>}`, the absolute path of the installing node with a `node`-on-PATH fallback, exits 0 when the CLI or the project's `.mnema/` is gone, and runs `upkeep --root <project> --background` with output discarded. A script keeps all quoting in one place instead of three scheduler syntaxes. macOS: `~/Library/LaunchAgents/com.mnema.upkeep.<id>.plist` (`StartCalendarInterval`, `ProcessType Background`, low-priority IO, nice 10), loaded with `launchctl bootstrap gui/<uid>` (a changed agent is booted out first; an unchanged, loaded one is left alone). Linux: when `systemctl --user show-environment` succeeds, `mnema-upkeep-<id>.service` (oneshot) and `.timer` (`OnCalendar`, `Persistent=true`) under `$XDG_CONFIG_HOME` or `~/.config/systemd/user`, then `daemon-reload` and `enable --now`; otherwise one crontab line ending in `# mnema-upkeep:<id>`, replaced in place when it changes, with every other line kept in order (`crontab -l` "no crontab" is an empty table). Files are written only when their content changes. Uninstall boots out and removes only this project's agent, units, crontab line, and script. The time is `upkeep.time` or a fixed time between 02:00 and 04:59 derived from the id, so several projects do not start together. Control characters in the project path are refused. `schedule status` reports the script, each scheduler entry (installed, current, active), the time, whether the CLI path exists, the CI workflow, and the last run record. All user-environment access (HOME, env, uid, platform, node, CLI path, and the `launchctl`, `crontab`, and `systemctl` binaries) goes through one `context` object, so tests use a temporary HOME and fake binaries.
- Scaffold: `--schedule local|none` (default `local`); `scaffoldProject` takes `env` and `scheduleContext`. The report gains a "Scheduled Upkeep" section listing each file, the scheduler state and time, and the exact removal command (`mnema schedule uninstall --root <project>`, or the manual `launchctl bootout`/`systemctl --user disable`/`crontab -e` plus `rm` lines); JSON output gains `schedule`. When the `CI` environment variable is set and no `--schedule` was given, the schedule is skipped with a reason. A scheduler command failure is reported under "Needs Human Review" and never fails the scaffold. Validation commands add `schedule status` and `upkeep --dry-run`.
- Catch-up and note (`hooks.mjs`): after `session-start`, `triggerUpkeepCatchUp` checks `upkeep.enabled`, `catch_up_hours` above 0, the run record (missing, unreadable, or older than the threshold), and the lock, then spawns `node mnema.mjs upkeep --root <root> --background` detached with `stdio: ignore` and the inherited environment, logging the start to `hook.log`; a failure is logged and never changes the hook result. `sessionStartHook` appends "N items need your review: see .mnema/projections/review-digest.md." when the record's `needs_review` is above zero ("1 item needs" for one). The background run writes one summary line to `hook.log` and always exits 0.
- CI (`mnema schedule install --ci github`): writes `.github/workflows/mnema-upkeep.yml` with exclusive create, so an existing file is always kept. The choice was `gh` over `peter-evans/create-pull-request`: `gh` is preinstalled on GitHub-hosted runners, so the only actions are `actions/checkout@v4` and `actions/setup-node@v4` (the versions this repository's own workflow uses) and no third-party action needs pinning or trust. `permissions: {}` at the top and `contents: write`, `pull-requests: write` on the job; a concurrency group; a setup check for the `MNEMA_REPOSITORY` repository variable (optional `MNEMA_REF`); full-history checkout for freshness; the workspace checked out with `persist-credentials: false`; `MNEMA_EMBEDDINGS_PROVIDER=local`; no AI reviewer unless the owner adds the secret. The commit stages everything except `.mnema-workspace`, `.mnema/cache`, and the time-dependent `report.html` and `review-digest.md` (so an unchanged night produces no commit), force-pushes `mnema/upkeep`, and opens a pull request only when none is open. Ledger changes are committed with the projections because the projections are derived from them. It is opt-in, not a scaffold default, because it needs repository settings.
- Docs: the maintenance guide replaces the "nothing is installed" sample schedule with Scheduled Upkeep (steps table, behaviour, local schedule, catch-up and the review note, CI upkeep) and keeps a read-only `maintain --check` CI job; the model reference gains a Scheduled Upkeep section, the scaffold and session-start hook notes, and a threat-model line; the policy reference gains an Upkeep section and the missing `freshness`, `semantic`, and `upkeep` rows in the field table; the maintenance and scaffold skills and the scaffold template describe the schedule, its removal, and the note; the MCP page's session-start description mentions the note and catch-up.
- Tests: `scripts/memory-upkeep.test.mjs` (14 tests) covers the step order and outputs on a fixture (freshness counts, one candidate accepted and one escalated, embeddings including the newly accepted record, projections, the digest, `report.html`, compaction files, the run record, lock release, an idempotent second run, and the text note); marker-only doc sync (README, a plain doc, and a doc naming a superseded id untouched; the marked doc changed only between markers; `none` without markers); a dry run leaving every file under the project byte-identical while predicting the accept; lock skip with no record and a stale lock replaced; routine findings (drift, an escalation, a malformed marker) exiting 0 as `degraded` with later steps run, and an invalid ledger exiting 1 with a `broken` record and a background run exiting 0 with a log line; strict policy diagnostics, step selection, and `enabled: false`; `embeddings warm` filling the local cache, then embedding nothing, and `off` without the adapter; launchd, cron, and systemd install, idempotent re-install without reloads or rewrites, status, and uninstall with a fake HOME and fake `launchctl`/`crontab`/`systemctl`, keeping an unrelated agent, unit, and crontab lines (in order, with ours replaced in place on a time change); the CLI and scaffold through PATH fakes (removal text, the policy section, `--schedule none`, the CI skip, a bad value) and a check that nothing reached the real LaunchAgents; the CI workflow (dry run, permissions, triggers, exclusions, no secrets, kept when present, bad provider, `--ci` only with install); catch-up (missing record, fresh, overdue, locked, and off without the section, with the spawn arguments); and the review note (none, plural, singular, zero, and after a real run). `memory-scaffold.test.mjs` and `memory-hooks.test.mjs` pass `--schedule none` to every scaffold run. The full memory suite is 180 tests.
- Deferred: the pilot (Phase 19) has to confirm the schedule on real machines; tests drive only fake scheduler binaries, and `launchctl bootstrap` on a machine whose GUI session is unavailable (SSH only) will fail and be reported, leaving the agent to load at next login. Native Windows has no scheduler support (the command reports it and upkeep can be run from Task Scheduler by hand). The budget is checked between steps and passed into the slow ones, but the local steps after it are not time-boxed, so a very large project can overrun the budget. Auto-review, recheck, the embedding cache, and hook captures still write without a shared cross-process write lock; the upkeep lock only prevents two upkeep runs, and auto-review and recheck keep their own lock (Phase 17). The review note reads the last run record, so it can lag until the next run after a human clears the digest. The CI workflow is not exercised by a real GitHub run here, a private workspace repository needs a token the template does not wire, and CI-created pull requests do not trigger other workflows with the default token. The session-start hook starts a catch-up in every project where the record is missing, including right after scaffolding, which is intended but means the first session in a new project runs a full upkeep in the background.

## Appended Phase: Phase 17: Safe Concurrent Writes And Self-Repair

Goal: memory works hands-off with no lost or corrupted writes when hooks, background auto-review, recheck, and upkeep, the MCP server, and CLI calls run at the same time, and anything a crash leaves behind is repaired automatically without silently discarding data.

Deliverables:

- A cross-process advisory lock with no dependencies: exclusive-create lockfile with owner pid, host, and start time, stale detection, bounded waits with backoff, and release in `finally`. One memory lock per store guards every change to `events.jsonl`, `inbox.jsonl`, and `freshness.jsonl`; lighter locks cover caches.
- One write layer that every mutating path goes through, with read-validate-write inside the lock, atomic rewrites, and single-call appends.
- A write-ahead journal for multi-file operations (review accept, reject, merge, supersede, retire; bundle import), recovered deterministically at the next lock and at CLI and MCP startup.
- Hook captures that never block: a short lock budget, then a spool that the next lock holder drains.
- Self-repair in `doctor`, `validate`, and `upkeep`: an interrupted operation, a reviewed candidate lingering in the inbox, a truncated last line (quarantined with a report), and orphan temp files.
- `freshness.jsonl` in export bundles and import validation, with older bundles still importing.
- Tests with parallel child processes and crash injection; docs.

Implementation checkpoint:

- Lock (`scripts/lib/memory/lock.mjs`): `acquireFileLock` creates the lockfile with `open(path, 'wx')` and writes one JSON owner line (`mnema.lock.v1`: pid, host, `started_at`, a random token, purpose). A heartbeat (every 5 s, unref'd) touches the file's mtime while it is held, so a long holder never looks stale. A lock is stale when its pid is not running on the same host (`process.kill(pid, 0)` gives `ESRCH`), when its heartbeat is older than 30 s (another host, a reused pid, a frozen process), or when its owner line is unreadable for more than 2 s. A stale lock is removed only while holding `<lock>.break` (itself exclusive create; a guard older than 10 s is removed), after re-reading the lock and confirming the same token is still stale, so two waiters cannot both break it and both hold it. Waits back off exponentially with jitter (5 ms to 200 ms) until `waitMs`; `withFileLock` then throws `LockTimeoutError` (`ELOCKTIMEOUT`, naming the holder). Release is in `finally`, clears the heartbeat, and removes the file only when it still holds the owner's token. Locks are re-entrant within one async call chain (AsyncLocalStorage), so a locked operation can call another locked one; independent chains in one process still exclude each other through the file.
- Write layer (`scripts/lib/memory/write-layer.mjs`): `withWriteLock(target, fn)`, with `withMemoryLock(root)` for a project and `withQueueLock(queue)` for any review queue. A project's state directory is `.mnema/cache/` (`memory.lock`, `journal.json`, `spool/`, `quarantine/`, `recovery.jsonl`); a shared store's is `<store>/.mnema-state/` (`resolveSharedStore` now returns `stateDir`, and `projectReviewQueue` returns the project's). The CLI, MCP, and background runs wait up to 30 s; hooks 250 ms. Taking the lock (not re-entering it) first recovers, in order: an interrupted journal, a truncated last line in each canonical JSONL file, and the spool; each recovery is appended to `recovery.jsonl`. `recoverPendingWrites(root)` runs at the start of every CLI command except `init`, `scaffold`, `schedule`, and `hooks` (printing `self-repair: ...` lines on stderr) and before every MCP tool call; it only stats the journal and lists the spool unless something is pending, then takes the lock with a 2 s budget (a busy lock is fine: its holder recovers).
- Primitives: `atomic-file.mjs` (`atomicWriteFile`: uniquely named temp file `<path>.mnema-tmp-<pid>-<rand>`, fsync, rename; `appendDurably`: one write call of whole lines on an O_APPEND handle, then fsync; `fsyncDirectory`, best effort) and `jsonl.mjs` (parsing, `appendText`, `renderJsonl`, `replaceJsonlLines`, moved out of `store.mjs`, which re-exports `parseJsonl` and `readJsonlFile`, so the write layer has no import cycle). Every temp-file writer now uses a unique name: before, two processes writing `<path>.tmp` at once could interleave into one corrupt file. The unused `replaceAndAppendJsonlRecords` was removed.
- Writers routed through the lock, each re-reading and validating inside it: `appendMemoryRecords` (journaled append), `appendInboxRecords` (options `skipExisting` and `onBusy: 'spool'`), every function in `review.mjs` (accept, reject, supersede, merge, merge into a record, retire, escalate, edit), `appendFreshnessEvents` (re-reads the ledger and log and skips events whose content-derived id is already logged, so two checks writing the same event do not collide; the `ledger` and `existing` arguments are kept for callers but no longer trusted), `proposeSharedLesson` (the shared store's duplicate check and append), bundle export (one snapshot) and import. Importers and hook captures (`appendImportCandidates`, `closeSession`) skip ids another process added first instead of failing; `record` still reports `record.duplicate`. Hook state (`writeHookState`) merges with the file under `hook-state.lock` and is skipped when busy (logged); the embedding cache and `auto-provider.json` are written under `embeddings.lock`, merging vectors another process cached since the read, and skipped with a note when busy. Projections, the digest, compaction files, the upkeep run record, report, doc-block rewrites, and the SQLite index are written atomically with unique temp names (the last writer wins; they are derived). `initMemoryProject` creates the schema lock with exclusive create, like the policy.
- Journal (`scripts/lib/memory/journal.mjs`): `commitJournaled(stateDir, op, steps)` stages each whole-file replacement to `<path>.mnema-tmp-journal-<token>` (fsynced), keeps appends in the journal, writes `journal.json` (`mnema.journal.v1`: op, id, per-step path, mode, `base_size` or base and target sha256, staged and backup paths) atomically and fsyncs the directory, applies each step (append with one write; replace by hard-linking the old file as `<path>.mnema-base-<token>`, copy where hard links fail, then rename), and removes the journal and backups. `recoverJournal` classifies every step (applied, pending, partial append whose bytes are a prefix of the journaled text, lost staged file, or conflict) and rolls forward when every step is applied, pending, or partial; otherwise it rolls back (truncate appended bytes when nothing was appended after them, restore replaced files from their backups), quarantines the journal with the step states, and never touches a conflicting file. An error while applying rolls back before rethrowing. A crash before the journal is written leaves only staged temp files, removed by self-repair as orphans. The review commit (`commitReview`) is one journaled operation: ledger append (or the supersession backlink rewrite) then the inbox rewrite; bundle import is one operation over the ledger, inbox, freshness log, policy, and schema lock. This closes the Phase 3 deferred "reviewed candidate left in both files" and the Phase 9 deferred "ledger imported without the inbox" cases.
- Spool: `spoolInboxRecords` writes `spool/<ms>-<pid>-<rand>.jsonl` through `.tmp-<name>` and a rename (one file per writer). `drainSpool` reads the ledger and inbox, skips ids already present (a drain that crashed before deleting its file replays safely), validates the rest with the corpus (whole file first, then record by record), appends the admitted records in one write, quarantines refused and malformed lines with their diagnostic codes, and deletes the spool file. The git `post-commit` capture and the `stop`/`session-end` capture use `onBusy: 'spool'` and log `spooled N ... memory was busy`.
- Readers take no lock. `readJsonlFile` skips an unterminated last line that does not parse (an append in progress, or a crash repaired at the next lock); a complete line missing only its newline is kept. `readMemoryCorpus` reads the ledger, then the inbox, and repeats (up to 40 times, 5 ms apart) while a journal exists or either file's inode, size, or mtime changed during the read; a journal that stays (a crashed writer) is recovered through the lock before the last read. Without this, a reader between a review's ledger append and inbox rewrite saw the candidate twice and failed with `ledger.duplicate_id` (the parallel test caught it). `loadFreshnessEvents` leaves out events for records accepted after the caller's ledger read when the ledger on disk now has them.
- Self-repair (`scripts/lib/memory/self-repair.mjs`, `repairMemory`): under the memory lock, after the acquisition recoveries, removes inbox lines whose id is already in the ledger and exact duplicate inbox lines (copied to quarantine first, the rest of the inbox kept byte-for-byte), and deletes orphan temp and backup files (`*.mnema-tmp-*`, `*.mnema-base-*`, `*.tmp`, spool `.tmp-*`): in `.mnema/` at once (the lock is held and the journal recovered), in the cache, embeddings, spool, and projections only after 60 s. The truncated-line repair copies the partial bytes to `quarantine/<stamp>-<file>-<rand>.data` with a `.json` report (`mnema.quarantine.v1`: source, reason, offset, sizes) before truncating to the last newline. `validate` repairs first and prints repairs on stderr; `doctor` repairs first and adds `self_repair` (`repairs`, `quarantine.dir`, `quarantine.items`) to `--json` and `self-repair:` and `quarantine: N item(s)` lines to text; upkeep's `validate` step repairs first (not in a dry run) and names repairs in its detail. Quarantine is never pruned automatically.
- Bundles: `freshness.jsonl` joined `BUNDLE_FILES`, so export copies it and the manifest lists it; import parses it, validates it against the bundle's ledger and, merged with the target's log, against the merged ledger, includes its event ids in the clobber check, plans it as `written`, `appended`, or `unchanged`, and reports `records.freshness`. A bundle without it (written before this phase) imports with `freshness.jsonl: unchanged`. This closes the Phase 14 deferred item.
- Test hook: `MNEMA_TEST_CRASH=<op>:<point>` (op `review`, `import`, or `append`; points `before-journal`, `after-journal`, `partial-step-N`, `after-step-N`, `before-clear`) sends SIGKILL to the process at that point. It has no other effect.
- Tests: `scripts/memory-concurrency.test.mjs` (10 tests). Twelve child processes at once record, capture with spooling, append accepted records, review their own seeded candidates, import four bundles, run the post-commit hook on the same commit, auto-review, and check freshness; afterwards every intended id (about 99) is present exactly once, the ledger, corpus, and freshness log validate, no journal, spool file, or lock is left, and the ledger's earlier bytes are unchanged. Also: lock re-entrancy and in-process exclusion; a fresh foreign-host lock respected and an old one broken; a SIGKILLed holder's lock recovered by the next CLI call; the post-commit hook returning well under 1.5 s while another process holds the lock, spooling one file, logging it, and the candidate reaching the inbox once at the next command (a repeat capture is a no-op); a review killed at each of six points (before the journal nothing is applied and the staged file is removed; at every later point exactly one reviewed copy remains); a supersede killed after the ledger rewrite rolled forward with its backlink and reported at startup; a journaled review whose inbox was edited by hand before recovery rolled back byte-for-byte with the journal quarantined; a bundle import killed at four points finished once, with a re-run refused as `import.clobber`; self-repair quarantining a truncated inbox line, removing a lingering candidate and orphan temp files while keeping a fresh cache temp file, and a second run repairing nothing; and a freshness bundle round trip (byte-identical log), an older bundle without the log, and a log event for a record the bundle lacks refused. Existing suites needed two expectation updates: import plans now list `freshness.jsonl`, and the shared store directory holds `.mnema-state`. The memory suite is 190 tests, run repeatedly to check for flakiness.
- Docs: the model reference gains Concurrency And Recovery (the lock, the journal, the spool, readers, caches, the self-repair table, quarantine, the test hook), updates Transfer Bundles, Harness Hooks, Scheduled Upkeep, and Supersession (the documented exceptions to unchanged bytes), and adds two threat-model lines; the maintenance guide gains Self-Repair And Quarantine and the bundle freshness rules; the maintenance skill mentions self-repair, quarantine, and the busy-lock error.
- Deferred: the auto-review and upkeep run locks keep their Phase 13 and 16 mtime-based staleness (they only prevent overlapping runs; every write inside those runs takes the memory lock). The lock is advisory: a text editor or `git checkout` that changes memory files bypasses it, and a journaled operation that meets such a change is rolled back and quarantined rather than applied. Locks and fsync were exercised on a local APFS disk with process kills only; power loss, network file systems (where the pid check does not apply and only the 30 s heartbeat timeout does), and folders synced by a cloud client are untested, and native Windows is not supported. Readers outside `readMemoryCorpus` and `loadFreshnessEvents` (auto-review's own ledger and inbox reads, for example) can still see a torn view; their decisions are re-validated inside the lock, so the worst case is a candidate counted `failed` for one run. The shared store is repaired only by its own lock acquisitions (journal and truncated lines); `doctor` does not scan it. Setup-time writers (scaffold, hook install, schedule, share export drafts) are not locked. Quarantine grows until a human clears it. A busy hook-state cache skips its update, costing one repeated (idempotent) capture.

## Appended Phase: Phase 18: Use The Owner's Own AI (No Mandatory API Keys)

Goal: memory reviews and embeds with whatever AI the machine's owner already has, with no API key required: a configured OpenAI-compatible API when there is one, else the signed-in Claude Code CLI, else the Codex CLI, else machine checks only; and for embeddings the owner's endpoint, a local LM Studio, Ollama, Voyage, or the offline provider. The same choice holds in hooks and in scheduled launchd jobs, keys never touch files or command lines, a cloned repository cannot redirect them, and a headless reviewer can neither act on the project nor fire its hooks.

Deliverables:

- Configuration without secrets in files: non-secret settings in the policy and a strictly validated `~/.mnema/config.json`; keys from environment variables or the macOS login Keychain; `mnema ai status [--json]` and `mnema ai set-key <ENV_NAME>` (stdin only).
- The reviewer order (OpenAI-compatible endpoint, Claude Code CLI, Codex CLI, none) with the native `anthropic` provider only when named, and the embeddings order (owner endpoint, LM Studio with model preference, Ollama, Voyage, local) with per-model-family prefixes.
- CLI discovery (explicit variable, PATH, the desktop-bundled Claude Code build) and headless runs with a time limit, a capped prompt on stdin, no tools, a temporary cwd, a stripped environment, the `MNEMA_HOOKS_DISABLED` recursion guard, and strict verdict parsing.
- A once-per-session, low-risk-only in-session review at Stop; a per-run reviewer call cap shared by upkeep.
- Hermetic tests, a manual live smoke check, and docs.

Implementation checkpoint:

- Settings and keys (`scripts/lib/memory/ai-config.mjs`, `keychain.mjs`): one `machineContext` (env, platform, HOME, fetch, extra install directories, `security` binary) carries every machine access, so tests use a temporary HOME, fake binaries, and a mocked fetch. Non-secret settings resolve environment first (`MNEMA_AI_BASE_URL`/`_MODEL`/`_ESCALATION_MODEL`/`_PROVIDER`, `MNEMA_EMBEDDINGS_BASE_URL`/`_MODEL`/`_PROVIDER`), then `~/.mnema/config.json` (`version`, `ai.provider`, `ai.endpoint`, `ai.codex_model`, `embeddings.provider`, `embeddings.endpoint`; unknown fields, credential-looking names anywhere, secret-looking values, URLs with userinfo, a query, or a fragment, and non-http(s) schemes are refused, and an invalid file is ignored whole and reported), then the policy (`auto_review.ai.endpoint`, `retrieval.adapters.embeddings.base_url`). Keys are `MNEMA_AI_API_KEY`, `MNEMA_EMBEDDINGS_API_KEY` (the embeddings role also takes the AI key for the same origin), and a well-known key per official origin (OpenAI, DeepSeek, Anthropic, OpenRouter, Mistral, Groq, Together, Voyage). The trust rule: the `MNEMA_*` keys go only to an endpoint set in the environment or user config, never to one only the project policy names; a well-known key only to its own origin; nothing over plain http except loopback. Each key is read at call time from the environment, else (macOS, discovery on) `security find-generic-password -s mnema -a <NAME> -w`, cached in memory per process. `ai set-key` refuses a key given as an argument, reads stdin (raw mode without echo at a terminal), refuses whitespace, quotes, backslashes, and controls, writes through `security -i` with the command on stdin (so the key is in no argv), and confirms by reading it back. `MNEMA_DISCOVERY=off` turns off CLI discovery, the LM Studio probe, the user config, and Keychain reads.
- Reviewer resolution (`scripts/lib/memory/ai-resolve.mjs`): with policy `auto`, the owner's endpoint is used when a key is available or the host is loopback; then `claude-cli`; then `codex-cli`; then `none`, each tier recorded with the reason. A CLI that `claude auth status --json` or `codex login status` reports as signed out is skipped (unknown or unreadable status keeps it), because an installed but signed-out CLI would otherwise escalate every candidate. Policy `none` is final; an explicit policy provider wins; with `auto` the owner may pin `MNEMA_AI_PROVIDER` or `ai.provider`. `ANTHROPIC_API_KEY` alone selects nothing; the `anthropic` provider remains for explicit use, and tier 1 reaches Anthropic through `https://api.anthropic.com/v1`. Models: the endpoint's `model`/`escalation_model` (defaulting to `model`) for `openai`; `auto_review.ai.model`/`escalation_model` for `claude-cli` and `anthropic`; Codex's own default unless `codex_model` or `MNEMA_CODEX_MODEL` is set. `createAiReviewer` became async and resolves once per run; `resolveAiProvider` was removed and callers read `reviewer.provider`.
- Providers (`ai-reviewer.mjs`): the retry loop was factored into `postWithRetries`, shared by `anthropic` and the new `openai` provider (`POST <base>/chat/completions`, system plus user message, temperature 0, `Authorization: Bearer` only when a key resolves, `finish_reason: stop` required). `parseVerdictAnswer` accepts the verdict object alone, in one code fence, or after one leading `<think>` block (its content discarded); anything else escalates. Found in the live check: the local Qwen3 chat model always emits a think block.
- Headless CLIs (`scripts/lib/memory/ai-cli.mjs`): discovery is `MNEMA_CLAUDE_BIN`/`MNEMA_CODEX_BIN` (absolute path or `none`; an unusable path is reported, not searched past), then PATH, `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, `/usr/local/bin` (launchd has a minimal PATH), then on macOS the highest-semver `~/Library/Application Support/Claude/claude-code/<version>/claude.app/Contents/MacOS/claude` (non-version directories such as `claude-code-vm` and version directories without an executable are ignored), cached for a minute. Flags were taken from `claude --help` of the discovered 2.1.271 build: `-p --output-format json --model <m> --system-prompt <fixed instructions> --json-schema <verdict schema> --tools "" --disallowedTools <built-in list> --permission-mode dontAsk --strict-mcp-config --disable-slash-commands --setting-sources user --settings {"disableAllHooks":true} --no-session-persistence`, with the `<review_data>` block on stdin. Codex (not installed here; flags from its documented `exec` interface, tested with a fake binary): `exec --sandbox read-only --skip-git-repo-check --cd <tmp> --color never --output-last-message <tmp>/last-message.txt [--model m] -`, instructions and data on stdin. Every call runs in a fresh `realpath`ed temporary directory removed afterwards, with an allowlisted environment (HOME, USER, PATH, locale, XDG, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, proxies and CA settings; no key of any kind) plus `MNEMA_HOOKS_DISABLED=1`, a 200,000-character prompt cap, a 1 MiB output cap, SIGKILL at `ai.cli_timeout_ms` (default 120 s, cut to the run deadline), and stderr discarded. Claude output must be a `type: result` message with `subtype: success` and `is_error` false, whose `structured_output` (or `result` text) passes the strict verdict parser; a non-zero exit still reads the result message so "not logged in" is reported as unavailable.
- Recursion guard (`hooks.mjs`): `runHook` and `runHookCli` return exit 0 with no output, before reading stdin, when `MNEMA_HOOKS_DISABLED` is 1, true, or yes.
- In-session review (`scripts/lib/memory/in-session-review.mjs`, `hooks.mjs`, `operations.mjs`): `isAgentReviewable` holds for an inbox candidate escalated by reviewer `auto` at tier `low` with no AI verdict whose last stage is an `ai` escalation "AI reviewer failed/unavailable". At `stop` (not `session-end`), when `auto_review.in_session_review` is on (default true), `stop_hook_active` is not true, and the session's hook-state entry has no `in_session_review_at`, the hook records that time first (nothing is asked when the state cannot be saved) and prints `{"decision": "block", "reason": ...}`: at most `auto_review.in_session_limit` (default 5, 1 to 20) ids with type and a one-line, backtick-free subject, marked as data, and instructions to accept or reject each with `mnema_review` after reading its evidence. It also runs on a debounced (unchanged transcript) Stop. `runReviewAction` refuses `accept`, `supersede`, and `merge` by reviewer `agent` (MCP and CLI) for any candidate auto-review tiered high (`review.human_required`). The Stop-hook contract (`decision: block` with `reason` on stdout at exit 0, and the `stop_hook_active` input flag) is Claude Code's documented Stop behaviour as understood at implementation time and was not exercised in a live session; the once-per-session record is the loop guard that does not depend on it.
- Call cap and upkeep: `auto_review.ai.max_reviews_per_run` (default 10, 1 to 500) is a budget object (`createAiBudget`); `runAutoReview` and `recheckFreshness` take `aiBudget` and create one per run otherwise. When it is spent, a candidate that would need the reviewer is deferred (not written, counted `deferred`) and a possibly stale record stays `needs_recheck`; `runUpkeep` passes one budget to both steps, so a night costs at most that many CLI or API reviews. Semantic judge calls keep their own `semantic.max_ai_checks`. Upkeep, hooks, and background runs all resolve through the same code, so the Keychain, the user config (HOME is set for launchd agents), and the desktop-bundled binary work under launchd.
- Embeddings (`embedding-providers.mjs`, `embeddings.mjs`, `retrieval-adapters/config.mjs`): new providers `openai` (OpenAI-compatible `POST <base>/embeddings` with `encoding_format: float`, reordered by `index`) and `lmstudio` (the same against `http://127.0.0.1:1234/v1` or a configured `base_url`); `base_url` joins the embeddings policy fields (only with those two; `openai` with `base_url` requires `model`). `auto` now tries the owner's endpoint (environment or user config, usable with a key or on loopback), then a 300 ms `GET /v1/models` LM Studio probe (skipped with discovery off) choosing Qwen3-Embedding (LM Studio's `text-embedding-` ids first), then nomic-embed-text, then any id containing `embed`, then Ollama, then Voyage (key from the environment or Keychain), then `local`, returning every tier with its reason. `EMBEDDING_PREFIXES` is one table by model family: Qwen3-Embedding gets `Instruct: <task>\nQuery: ` on queries only, nomic-embed-text gets `search_query: `/`search_document: `; Ollama now uses the same table. Provider keys include model and origin (`lmstudio:<model>@http://127.0.0.1:1234`), so the existing stamp check invalidates the cache on a model or server change (verified by test). `auto-provider.json` records base URL and model (never a key); the cache-only hook path rebuilds a recorded `lmstudio` provider only on loopback and a recorded `openai` provider only while it matches the owner's current endpoint, since the file lives in the project.
- CLI and status (`scripts/lib/memory/ai-status.mjs`, `mnema.mjs`): `ai status` reports discovery, the user config state and problems, the reviewer (provider, reason, policy provider, models, endpoint and its source, key name and source, binary, tiers, notes, call cap, in-session settings), embeddings (provider, model, base URL, tiers), both CLIs, and for each known key name whether it is set in the environment and/or Keychain, never a value. `ai` skips startup recovery like other setup commands.
- Tests: `scripts/memory-ai-providers.test.mjs` (15 tests, hermetic: fake `claude`, `codex`, and `security` binaries written as node scripts, a temporary HOME, `systemDirs: []`, a mocked fetch, and an empty fake Keychain by default) covers the reviewer order in each combination (nothing, Codex only, Claude over Codex and over `ANTHROPIC_API_KEY`, endpoint over both, a keyless remote endpoint skipped, a loopback endpoint without a key, owner pins, policy `none` final, explicit `anthropic`, `MNEMA_CLAUDE_BIN=none`, an explicit Codex path, discovery off, signed-out CLIs skipped, and a named signed-out CLI answering "unavailable" without a run); the key trust rule (policy-only endpoint withheld, user-config endpoint allowed, well-known origin key, plain http withheld) and a Keychain-supplied key reaching only the header; strict OpenAI-compatible parsing (plain, fenced, think block, prose, trailing text, `length`); user-config and policy validation; desktop discovery picking 2.1.10 over 2.1.9, 2.0.99, and a pre-release, ignoring `claude-code-vm`, macOS only, and PATH winning; the exact headless Claude argv, prompt on stdin only, a removed temporary cwd outside the project, and a child environment without keys or `CLAUDE_PROJECT_DIR` but with the recursion guard; malformed CLI output (garbage, an error result, prose, extra fields, a non-zero exit, a timeout) escalating and a fenced answer accepted; Codex argv, stdin prompt, and last-message parsing; the recursion guard in-process and through the CLI; `ai status` in-process and as `--json` with no key in any output; `ai set-key` over stdin through `security -i` with the key in no argv, refusing an argument key, bad names, empty input, and non-macOS; the embeddings order including LM Studio model preference, a chat-only LM Studio falling through, a Keychain Voyage key, the owner's endpoint, pins, and discovery off; Qwen3 query-only and nomic prefixes on the wire and cache invalidation on a model change; the Stop-hook in-session review (low-risk only, capped, once per session, `stop_hook_active`, `session-end` never blocking, the policy switch, the hook log) with an agent accept allowed for low risk and refused for high risk; and the upkeep cap (two reviews, two deferred and still unreviewed, finished by the next run). Existing suites: every memory test file sets `MNEMA_DISCOVERY=off` so no test can find the machine's real CLIs, LM Studio, user config, or Keychain; the Phase 13 anthropic test now names the provider explicitly and asserts that `auto` with only `ANTHROPIC_API_KEY` is machine-only; the Phase 15 `auto` tests pass a discovery-off environment. The memory suite is 205 tests.
- Live smoke check (manual, not in the suite; run on the development Mac in a temporary project): `mnema ai status` took about 0.2 s and reported the desktop-bundled Claude Code 2.1.271 found but signed out (`claude auth status --json`: `loggedIn: false`, about 150 ms), no Codex, and embeddings `lmstudio` with `text-embedding-qwen3-embedding-0.6b`. `embeddings warm` embedded one record through the real LM Studio in about 1.1 s (1024 dimensions, cache keyed `lmstudio:text-embedding-qwen3-embedding-0.6b@http://127.0.0.1:1234`), and a paraphrased query ("what must happen before we ship a version?") ranked it first with cosine 0.485 in 0.2 s. The one real `claude -p` review could not run non-interactively: before the login check existed, the call returned a result message "Not logged in · Please run /login" with `is_error: true` in 25 ms at zero cost (the desktop app signs its own sessions in; the bundled CLI has no stored login of its own), which the parser escalated; with the login check, `auto` now skips it and the candidate was accepted on machine checks. As a substitute, one tier-1 review against the local LM Studio chat model `qwen/qwen3-4b` (loopback, no key) first escalated because the model prefixed a `<think>` block, and after the parser change returned `supports` with confidence 1 and was accepted in 3.6 s. Running `claude auth login` or `claude setup-token` once should make tier 2 work; that has not been verified here.
- Docs: the model reference gains AI Providers (both orders, settings, keys, discovery, headless isolation, the recursion guard), the new providers and prefixes under Automatic Review and Retrieval, in-session review and the guard under Harness Hooks, and threat-model lines for key trust, headless isolation, and agent review limits; the policy reference gains the new `auto_review` and embeddings fields and a Which AI It Uses section with the user config, key rules, and how to point tier 1 at Anthropic; the maintenance guide gains Which AI It Uses and how to set a key, the in-session review, and the CI note; the MCP page, the scaffold skill and template, and the maintenance skill describe the new defaults and `ai status`.
- Deferred: a real `claude -p` review with a signed-in CLI, the Codex CLI, and the Stop-hook `decision: block` flow inside a live Claude Code session are unverified (the pilot, Phase 19). The Codex `exec` flags follow its documentation as recalled at implementation time (the published docs could not be fetched), so a version that renamed a flag fails as an escalation until adjusted. `auto` probes, logins, and discovery are cached per process, so a long-lived MCP server keeps an answer for up to a minute. The user config has no per-project overrides. Codex's Stop hook receives the same `decision: block` answer; whether Codex honours it is untested. An escalation caused by a transient AI failure keeps the Phase 13 re-run rule (skipped while its input hash is unchanged) and relies on the in-session review for low risk. LM Studio embeddings on another host need `base_url`; auto-detection checks only `127.0.0.1:1234`. Thresholds were not recalibrated for Qwen3 embeddings (the one live cosine was 0.485 for a paraphrase).

## Appended Phase: Phase 20: Real Fact Extraction And Pilot Fixes

Goal: agents rely on memory, not the docs, for project context, so memory must hold the facts the docs state, accurately and with line citations. The Phase 19 pilot setup showed it did not: the doc importer made one placeholder `artifact` per file, the reviewer accepted those, and they filled the boot context with no fact, trap, or invariant from 7,452 lines of docs. The pilot also found twelve bugs (B1 to B12 in its setup log). This phase replaces the placeholder import with fact extraction, orders review by value, and fixes those bugs.

Deliverables:

- Typed doc facts (`decision`, `trap`, `invariant`, `operator_action`, `script`, `workflow`, `open_question`, `result`, `failure`) with subject, tags, and `file:start-end` evidence carrying a verbatim quote: deterministic structure-aware rules, plus AI extraction through the reviewer provider chain gated by quote verification.
- Cross-doc deduplication, per-run caps, resumable progress, content-derived ids, and per-doc coverage (path and content hash); the old placeholder import as an option.
- Review ordered by value and source, configurable, with imported inventory accepted without a reviewer call.
- A fix and a regression test for each pilot bug.
- An eval fixture with hand-labeled expected facts, a measurement script, and docs.

Implementation checkpoint:

- Structure (`scripts/lib/memory/importers/doc-parse.mjs`): a line-based Markdown parser that returns sections (ATX and setext headings with their path) and blocks with 1-based line ranges: list items with continuation lines, paragraphs, fenced code with its language, and pipe tables. Front matter, HTML comments, MDX admonition fences, and generated `mnema:begin/end` blocks are skipped, so memory never re-imports itself.
- Rules (`importers/doc-rules.mjs`): list items, table rows, and prose sentences become drafts when their wording marks a type (operator wording such as "only the operator runs"; a trailing `?` or `TBD:`; "Never", "Do not", "Avoid" as an instruction, "must not", hazard words such as "silently", "corrupts", "stalls"; "must", "always", "required"; "we decided", "instead of"; "did not work"; "we measured", units) or when a heading hints one (built-in Traps, Rules, Decisions, Operator, Open Questions, Failures, Results; `doc_import.heading_hints` first). The doc title only counts as a hint when it matches exactly one type. Operator, question, failure, and result wording win over a heading hint; prose needs wording. Fenced shell blocks (`sh`, `bash`, `console`, ...; untagged ones only when every line looks like a command) become a `script` (one command) or a `workflow` (several), described by the colon-ended sentence that introduces them; prompts, output lines, comments, and trailing `# comments` are dropped. An ordered list whose steps name commands becomes one `workflow`. Every draft's quote is the first 25 words of its own source text, located in the block's lines, so it always verifies.
- AI (`doc-extract-ai.mjs`): a separate task (`mnema.doc-extract`) with its own instructions (type definitions included after the first live run mistyped rules as decisions), JSON schema, and strict parser (`{"facts": [...]}` with exactly seven keys per fact; a malformed fact is dropped and counted, a malformed answer fails the call). Sections not yet done are packed into chunks of at most `max_chunk_chars` (a larger section is split at blank lines) and sent as numbered lines, each line that looks like a secret withheld, inside the untrusted-data block. `ai-reviewer.mjs` `review()` gained `schema` and `parseObject` options, so every provider (OpenAI-compatible, Claude CLI with `--json-schema`, Codex CLI, `anthropic`, `command`) serves the new task unchanged. The gate: a fact is kept only when its quote (trimmed to 25 words, at least 3) is found by `evidence-verify.mjs` `locateQuote` at the cited lines ("near"), inside the chunk sent, with a range of at most 40 lines; every other fact is dropped with a counted reason ("not in the file", "in the file but not at the cited lines", "outside the excerpt").
- Import (`importers/docs.mjs`, `doc-import.mjs`, `doc-coverage.mjs`, `doc-import-config.mjs`): AI facts replace rule facts on overlapping lines (prose with prose, commands with commands) and take `operator_action` when the rule matched operator wording. Ids hash type and normalized statement, so the same fact in two docs is one candidate with up to three evidence entries, and re-runs add nothing. `.mnema/doc-coverage.json` stores per doc the content hash, line count, rule and AI counts, AI state (`complete`, `partial`, `failed`, `unavailable`, `off`), the section hashes done, and the fact ids; `complete` means the rules ran on the current content and AI finished or is off. Unchanged complete docs are skipped; a changed doc re-runs the rules (idempotent) and sends only sections whose content hash is new. Caps: `max_docs_per_run` 100, `max_ai_calls_per_run` 20, `max_chunks_per_doc` 40, `max_facts_per_doc` 80. The CLI is `mnema import docs [paths] [--ai auto|off] [--placeholder] [--time-budget s] [--dry-run] [--json]`; AI uses `auto_review.ai`, so a project with provider `none` never sends docs to a model. The scaffold imports with the rules only and records coverage; the new upkeep step `doc-import` (between freshness and auto-review) continues docs already in coverage and never starts on a new doc. Placeholder mode stays (`--placeholder`, `doc_import.mode`), with path-qualified subjects; the import report lists pre-Phase-20 placeholders with how to retire them. Script and git candidates now state facts (`Script \`node scripts/x.mjs\`: <first comment line>`, `Commit <sha>: <subject>`) instead of "Review imported ...", with path-qualified script subjects; ids are unchanged.
- Review order and cost (`auto-review-config.mjs`, `auto-review.mjs`): `auto_review.priority` (`types` tiers, default operator_action/trap/invariant/decision/failure, then open_question/result/experiment, then script/workflow/artifact/supersession; `sources` recorded, docs, sessions, commits, tests, scripts, other) sorts the pending queue before `limit` applies, then oldest first. `auto_review.inventory_without_ai` (default true) accepts low-risk script inventory (importer id, `script` tag, not `retired-tool`, file evidence only) and imported commit artifacts on fully verified evidence with an `ai` stage `skip` and no call.
- Pilot bugs: B1 guard (`guard.mjs`): a quote-aware tokenizer splits on unquoted `&& || ; | &` and newlines (redirections such as `2>&1` stay in the word); each simple command is matched as written and with wrappers removed (`env` with its options and assignments, `time`, `nohup`, `command`, `exec`, `builtin`, `nice`, `timeout`, `stdbuf`, `xargs`, `sudo`, `doas`, each with its value-taking options), and the script of `bash|sh|zsh|dash|ksh -c`, the remote command of `ssh [options] host ...`, and `$(...)`/backquote substitutions are split and matched too (depth 4); command paths are deduplicated. B2 subjects are path-qualified (`docs/readme`), and doc facts carry section plus statement subjects. B3 is the fact import above. B4 is the priority order and the inventory path. B5 `doctor` counts candidates from the corpus (ledger plus inbox). B6 each decision's `reviewed_at` is the run start plus elapsed time, and `auto_review` records `elapsed_ms` and `ai_ms` (validated, optional); the run result and text carry `timing` (calls, total and average ms). B7 no reviewer call starts with less than 15 s (CLI) or 3 s (HTTP, command) of the time box left, a failed call ending at the deadline defers instead of escalating, and upkeep stops its budgeted steps at the budget minus a reserve (10%, 5 to 60 s) that embeddings always gets. B8 the schedule script uses `stableNodePath` (a Homebrew `Cellar/node/<v>/bin/node` becomes `<prefix>/bin/node`, `node@N` becomes `<prefix>/opt/node@N/bin/node`, when present), sets PATH (`/opt/homebrew/bin`, `/usr/local/bin`, the installing node's directory, then the system dirs) and falls back to `command -v node`, and appends start, output, and exit status to `<project>/.mnema/cache/schedule.log` (rotated at 256 KB); the plist sets `EnvironmentVariables.PATH` and logs launchd-level output to `~/.mnema/schedule/<id>.log`. B9 `resolveHookTarget` stops at the checkout boundary (a `.git` entry); in a linked worktree without memory, read-only events (session-start, pre-tool-use, pre-commit) use the main checkout found through `gitdir`/`commondir`, with tool paths made relative to the worktree, git run in the worktree, and no background work, while stop, session-end, and post-commit are skipped with a line in the main checkout's `hook.log`. B10 `hooks install` writes the `.mnema/bin/mnema` shim (same `MNEMA_BIN` resolution; removed with the harness hooks), and session-start names it by absolute path, or `node <CLI>` without it; the protocol text says the same. B11 the scaffold appends `.mnema/cache/` and `.mnema/bin/` to `.git/info/exclude` (resolved with `git rev-parse --git-path`) and proposes both lines for `.gitignore`; `create-new` writes both. B12 the inventory walk skips any directory with its own `.git` (submodules, `.claude/worktrees/*`).
- Eval (`scripts/fixtures/memory-doc-extract/`, `doc-extract-eval.mjs`, `scripts/memory-doc-extract-eval.mjs`): a fictional six-doc project (README, runbook, traps, decisions, results, docs index) with 27 hand-labeled expected facts (file, line range, allowed types) and 5 optional ones. A record matches when it cites the file with overlapping lines and an allowed type; recall counts expected facts matched, precision counts records matching an expected fact among those not matching an optional one. The regression test enforces rules recall at least 0.9 and precision at least 0.95, and rules plus a scripted extractor (correct facts, a hallucinated quote, a right quote at the wrong lines, a malformed fact) recall at least 0.95 and precision at least 0.95. The script measures the same fixture with the machine's real AI.
- Measurements (development Mac, 2026-09-19): rules only: 26 facts in about 25 ms, recall 0.963 (26 of 27; it misses "Deploys go out from `main` only", which has no marker wording), precision 1.0. Rules plus a live signed-in Claude Code CLI (desktop-bundled 2.1.271, `claude-haiku-4-5-20251001`), three runs while the merge rules were tuned: run 1 had 2 of 6 calls fail at the 120 s reviewer timeout (so `doc_import.ai_timeout_ms`, default 300 s, was added) and scored recall 0.926, precision 0.926; run 2 had no failures, 30 AI facts returned, 29 verified, 1 dropped, recall 0.889, precision 0.857, because the model relabelled rule facts ("Always run X" as an operator action, a trap as an invariant), so an AI fact now takes the type of an overlapping rule fact whose own wording marks it; run 3 (final): 6 extraction calls, 0 failed, 292 s in total (about 49 s per call), 30 AI facts returned, 29 verified, 1 dropped (drop rate 3.3%, a quote not in the file), 0 malformed, 30 candidates, recall 1.0 (27 of 27), precision 1.0 (3 more candidates matched optional entries). Facts per doc in run 3: README 6, docs index 0, decisions 4, results 5, runbook 10, traps 5. Auto-review of those 30 candidates with the same CLI (`--max-reviews 60`): 30 reviewer calls, 241 s of calls (about 8.0 s each, Haiku for low risk and Opus for high risk), 27 accepted, 3 escalated, 0 rejected. One run is a sample of a nondeterministic model; the three runs differed by up to 0.14 in precision. A blind rules-only read of three of this repository's own docs (maintenance, hooks, uninstall pages) first gave 86 facts with 41 traps, most of them descriptions using "never"; after narrowing trap wording to instructions and skipping admonition markers and trailing command comments it gave 53 facts (6 traps), still with some descriptive sentences typed as rules.
- Tests: `scripts/memory-doc-extract.test.mjs` (10: parser ranges and skips, rule typing and policy hints, every rule fact verifying at its lines, the eval thresholds, the AI gate with drop reasons, malformed counts, secret withholding and the data block, strict parsing and quote checks, capped runs resuming to completion with idempotent re-runs and one call after a one-section edit, rules without a provider and `--ai off`, upkeep continuing only imported docs, `doc_import` validation and placeholder mode) and `scripts/memory-pilot-fixes.test.mjs` (12, one or two per bug: wrapper and payload forms that must stop and look-alikes that must not, README subjects, priority order and its validation, inventory without calls, doctor counts, per-decision timing, deadline deferral versus the reviewer's own timeout, the embeddings reserve, the job script run under a minimal PATH with a missing recorded node, a real commit in a linked worktree plus the guard and session start there, the shim end to end, and nested checkouts in the inventory). Existing tests changed where behaviour changed on purpose: doc imports that relied on one placeholder per file use `--placeholder`, the scaffold expects fact counts and the exclude lines, and a CLI call cut by a 1.5 s time box now defers.
- Docs: the model reference (Importers, Automatic Review order and inventory, Guard, Scheduled Upkeep, Harness Hooks worktrees and shim, Scaffold), the policy reference (Matching, `auto_review.priority` and `inventory_without_ai`, time box behaviour, Upkeep steps and reserve, a new Doc Import section), the scaffold template and skill, and the site pages (quickstart output rerun, adoption "Import docs as facts", maintenance, hooks and the guard, troubleshooting, memory configuration).
- Deferred: agents are not yet told to rely on memory first (Phase 21), and nothing yet keeps workspace docs and memory in step (Phase 22); the pilot must re-run on the real project (Phase 23). Doc facts are high risk when they are traps, invariants, decisions, or operator actions, so each still costs a reviewer call (batching reviews is not built). Rule precision was tuned on the fixture, which was written alongside the rules; on three of this repository's own docs, a blind read found descriptive sentences typed as rules or traps, so the AI pass and review remain the quality gate. The quote gate proves the text exists at the cited lines, not that the statement is faithful to it; that is the reviewer's job. Accepted placeholder records from earlier imports are listed, not retired automatically, and still reach boot context. A large section split into pieces counts as done only when its last piece is, so a capped run can resend earlier pieces. Wrapper unwrapping does not cover `find -exec`, `watch`, `parallel`, or heredoc scripts. Worktree memory for write events is skipped, not redirected. The live extraction run found Claude CLI calls slow (see Measurements).

## Appended Phase: Phase 21: Memory-First Agent Protocol

Goal: in every project with Mnema, agents rely only on memory (session-start boot context, `search`, `tool find`, the guard) for project context: facts, state, traps, decisions, and handoff. Project docs stay current for humans and are read for context only when the user explicitly asks in the session. `AGENTS.md` and `CLAUDE.md` still govern working style, output format, and safety. A behaviour change updates the related human docs concisely and captures the learning in memory.

Deliverables:

- A global rule in the canonical instructions, reaching every project through the generated files and the installer links.
- A per-project instruction patch: detect context-loading passages in existing instruction files and propose a precise diff; `mnema instructions propose|apply|status` with an explicit apply flag, backups, idempotence, and a hash guard.
- Doc-read enforcement in the hooks, `context.docs_access: off|warn|block` (scaffold default `warn`), with explicit-request detection and an edit-intent rule.
- Boot context that carries the essentials first, a memory coverage note, and automatic retirement of leftover doc placeholders.
- A Stop-hook request to update the human docs that describe changed files.

Implementation checkpoint:

- Global rule: a `## Project Context` section in `AGENTS.md.md` (memory for facts; instruction files for how to work; docs for humans, read only on an explicit request in the session for a user-defined task or to edit them; a behaviour change updates docs and memory). It is a section rather than a `rule-manifest.json` rule because the manifest compiles one-sentence MUST/SHOULD statements grouped by domain under an 8 KB digest cap, while this rule is a scoped precedence contract (it applies only where `.mnema/` exists) with four parts that must stay together. `scripts/sync-instructions.mjs` now exports `buildGeneratedInstructions()` and runs `main` only as a script, so a test checks the section in all four outputs (AGENTS.md, CLAUDE.md, AGENT.md, the Cursor rule).
- Instruction patch (`scripts/lib/memory/instructions.mjs`, which now owns the protocol text; `scaffold.mjs` re-exports it): markdown is split into list-item and paragraph blocks outside code fences and the protocol section. A block is context-loading when it has a read verb (read, re-read, check, consult, review, open, skim, look at, go through, start with), a human doc path (`docs/...`, or a `.md`/`.mdx`/`.markdown`/`.txt` path that is not an instruction file or a README outside `docs/`; the bare word "docs" is prose), and a cue in its text ("start of session", "first", "before you ...", "every session", "getting started", ...) or heading ("Start of session", "Before you ...", "Context", ...). The rewrite works per sentence and per "then"/";" clause: clauses naming a doc are removed and the first becomes "load project context from memory, not the docs (see Project Memory Protocol)" (pointing at `AGENTS.md` when a `CLAUDE.md` defers to it); a lead-in before the verb ("At the start of a session, ") stays; a pronoun follow-up of a removed sentence ("Read it.", "Each entry is there because ...") goes with it; references without a read verb ("`docs/traps.md` §7") stay. The protocol section is appended when missing and replaced when an older version exists. The protocol text itself now says project context comes from memory only, docs are for humans, and a behaviour change updates both. `propose` writes `agent-instructions.patch.md` (targets, a unified diff per file from a line LCS, the section) and `agent-instructions.json` (base and proposed sha256 and content per file). `apply` needs `--yes`, refuses all files when any file's hash is neither the base nor the proposal (`instructions.changed`), backs each changed file up to `.mnema/proposals/backups/<name>.<timestamp>.bak` (flag `wx`), writes atomically, and reports `already applied` for a file equal to the proposal. `status` reports the protocol state (`current`, `outdated`, `other`, `missing`), the context-loading passages with line numbers, and the proposal state (`none`, `pending`, `applied`, `stale`). The scaffold's inventory carries the plan per file, so its report reasons match the patch, and it writes the same two files through the same code. On the pilot's own `AGENTS.md` and `CLAUDE.md` (read-only), the patch touches exactly three passages: the "Start of session" paragraph, the "Invariants to preserve ... Read it" bullet, and item 3 of `CLAUDE.md`; the Secrets, validation, end-of-session routing, and pump-kit sections are unchanged.
- Docs access (`context-config.mjs`, `human-docs.mjs`, `docs-access.mjs`, `hooks.mjs`, `hook-install.mjs`): the policy section `context` has `docs_access` (`off` without the section, so existing projects keep their behaviour; the scaffold writes `warn`) and `human_docs` globs (default `docs/**`; the scaffold adds root handoff, state or tracker, and traps files it found). A human doc matches a glob or is in `doc-coverage.json`, never an instruction file, a README outside `docs/`, or a tool directory. New event `user-prompt-submit` (Claude Code and Codex `UserPromptSubmit`) records `asked_at` in the session's `docs` entry of `hook-state.json` when the prompt names an existing human doc by path, absolute path, or file name, or matches a docs phrase (verb plus "docs"/"documentation", "according to"/"based on"/"per", "in/from the docs", "the docs say", "read docs/..."), unless one of "don't", "do not", "never", "without", "not", "no need to", "avoid", "skip", "ignore", "instead of", "rather than" comes within four words before it; the flag lasts the session and adds a one-line note. The Claude Code `PreToolUse` matcher adds `Read|Grep|Glob`. Before the guard, `pre-tool-use` classifies reads (`Read` file, `Grep` path, `Glob` path or pattern prefix on a docs directory, and shell `cat`, `head`, `tail`, `less`, `more`, `bat`, `nl`, `grep`, `egrep`, `fgrep`, `rg`, and `sed -n` through the guard's segment splitter and unwrapping, the pattern argument skipped) and edits (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `apply_patch`, `sed -i`, and `mnema docs intent <path>` seen in the Bash command, including `node .../mnema.mjs`). Codex argv commands (`["bash", "-lc", script]`) are unwrapped. The edit-intent rule: a read is allowed silently when the user asked or when the session has an intent for that doc (edited it, declared it, or was asked to update it at Stop); otherwise `warn` adds a note once per doc per session and `block` exits 2 with the reason and the `docs intent` command. The rule was chosen over predicting a later edit (impossible at read time) because a read-before-edit harness then needs nothing in warn mode (the note says reading to update is fine) and one declaration in block mode. Session updates are read-modify-write under the hook-state lock (`updateHookSession`), so parallel tool calls keep each other's fields; the capture hook now merges into the entry instead of replacing it and stores the edited files for later Stops. Evidence verification reads files in-process and is untouched.
- Boot (`projections.mjs`, `operations.mjs`): without a task, records are grouped Current State (a result, decision, invariant, artifact, or experiment whose statement or tags say it describes what is live or configured now), Operator Boundary, Traps (traps and failures), Handoff And Next Steps (open questions; tags `handoff`, `next`, `next-step(s)`; subjects with handoff or next steps), Invariants, Recent Decisions, Other Memory, ranked by evidence recency then specificity then evidence strength inside each group (severity first for boundaries, traps, and invariants), and filled breadth-first until the budget is spent. Doc placeholders are excluded with or without a task. `bootMemory` appends a coverage line and returns `coverage` { docs, current, missing, changed, incomplete, pending_doc_facts }: docs are hashed and compared with their coverage entry, and doc-fact candidates in the inbox are counted. Session start adds the memory-first line.
- Placeholder retirement (`placeholder-retire.mjs`, `doc-placeholder.mjs`): after each facts-mode `import docs` (so also the upkeep `doc-import` step), a current placeholder whose doc coverage is `complete`, has at least one fact, and matches the doc's current hash is retired: an accepted one through `retireAcceptedRecord` with a `retired` `supersession` tombstone (reviewer `auto`, `auto_review.decision` `retire`, reason naming the doc and fact count, an `evidence` pass stage with the content hash, `input_hash`), a candidate through `applyAutoReview` reject with the same details. The import result has `placeholders` { retired, rejected, failed }.
- Doc update request (`doc-update.mjs`): at Stop, when `docs_access` is not `off`, behaviour-bearing edited files (not docs, tests, or tool directories) are matched against path tokens in the statement, subject, and quotes of each human doc's extracted facts (`fact_ids`): equal path, path suffix, parent directory, or file name with an extension. Related docs the session did not touch are listed (at most five, three paths each) in a once-per-session `{"decision": "block"}` reason asking for concise human-facing updates and a memory capture; it shares the answer with the in-session review, records `doc_update_at`, adds the docs as edit intents, never fires with `stop_hook_active`, and never edits a doc.
- CLI: `mnema instructions propose|apply --yes|status [--json]`, `mnema docs intent <paths>`, `mnema hook user-prompt-submit`.
- Tests: `scripts/memory-first-protocol.test.mjs` (18: the rule in all generated outputs; passage detection and rewrite on a synthetic fixture shaped like the pilot's files, `scripts/fixtures/memory-first/`, with every other line unchanged; propose, the confirm flag, the hash guard refusing all files, apply with backups, idempotent re-apply, status states; replacing an outdated protocol and pointing a deferring `CLAUDE.md` at `AGENTS.md`; nine positive and nine negative prompts; warn once per doc and session, never for code, instruction files, READMEs, or `.mnema/`; twelve shell forms including wrappers and memory commands; Codex argv and `apply_patch`; an explicit request allowing reads in block mode and a negated one not; block mode with `docs intent`, `Edit`, and `sed -i` intents; off mode and the pure decision table; hook install for both harnesses; the Stop request once, with intents, and not when the doc was touched, nothing related changed, or `stop_hook_active`; placeholder retirement with its tombstone, rejection, validation, idempotence, and a changed doc; retirement through `import docs`; the scaffold proposal and `context` section; boot ranking and budget; the coverage line and its session-start copy). Changed on purpose: the hook-install matcher assertion in `memory-hooks.test.mjs`, the scaffold template copy of the protocol, and the policy defaults list in `sync-docs.test.mjs`.
- Docs: a new site page, [How Agents Use Memory And Docs](../memory-and-docs.md); hooks and the guard, quickstart, adoption, memory configuration, and the changelog; the model reference (Boot Context, Memory First, hooks table, doc update request, placeholder retirement, scaffold), the policy reference (Context section with how to switch to `block`, fields table, adoption guidance), the scaffold template, and the boot, capture, and scaffold skills.
- Deferred: the pilot's instruction files are not patched and its policy has no `context` section yet (Phase 23 runs `instructions propose` there, reviews the diff, and opts in). Codex hooks see doc reads only through shell commands; whether Codex honours `additionalContext` on `PreToolUse` and `UserPromptSubmit` is unverified. Request detection is lexical: a request phrased without the word docs or documentation and without a doc name ("what did we write about retries?") is not detected, and "per the docs" style phrases inside quoted text count. The rewrite is sentence-based: a context passage that also carries a non-doc instruction in the same clause loses that clause, and a fully removed bullet keeps no topic hint ("Invariants to preserve" becomes the generic memory line), so the proposal must be reviewed. Doc update relations come only from extracted facts; a doc whose facts never name a file is never suggested, and a doc that mentions a file only in prose the rules did not extract is missed. `Glob` is checked like a read even though it only lists names. Keeping workspace docs updated is Phase 22.


## Appended Phase: Phase 24: Fix The Defects Pilot Verification Found

Goal: make the facts memory already holds reachable. An independent verification of the Phase 23 pilot put 62 questions, written from the project's docs before any memory command was run, to memory the way an agent would. At agent defaults memory answered 18 of 62 (29%); with `--include-candidates` it answered about 46 of 62 (74%). Every quote in a 25-record sample existed verbatim in its cited file and nothing was hallucinated, so the store was accurate and the gate was sound: 84% of extracted facts were simply stuck in the review queue, 2,107 candidates with 233 escalated to a human. Sampling ten escalations found one justified. This phase fixes the causes.

Deliverables:

- Re-anchor candidate evidence before it is verified, and a way to re-run the escalations the old offsets caused.
- Retune the escalation threshold and stop truncated quotes reading as unsupported.
- Prioritise retirements and flag the records they correct.
- Rebuild the session-start selection so it briefs rather than lists.
- Fix `tool find` returning tests and placeholders.
- Count supersession and pending corrections as staleness in `doctor` and `report`.
- Make `import docs --dry-run` free of model calls.
- A regression test per defect, and a hermetic fixture that measures the before and after.

Implementation checkpoint:

- Re-anchoring (`scripts/lib/memory/reanchor.mjs`, new; defect D2, the root cause). A citation is a path, a line range, and a quote; the range goes stale the moment anything is inserted above it, and the quote does not. Freshness already re-anchored accepted records, but nothing re-anchored inbox candidates, so after the pilot's docs were edited the reviewer was handed the text at the old offsets, correctly answered "insufficient" about unrelated lines, and about 110 of the 233 escalations followed. Each `file` and `test` entry with a quote and a line range is now re-located before verification: exact match, then normalized whitespace, then a bounded fuzzy search (at least 75% of the quote's distinctive words, at least four of them, hyphens split so "double-counts" matches "double counts"), with git renames followed exactly as the freshness check does. The tightest window wins, then the one nearest the cited line. It runs as a `reanchor` stage in `review auto` (between `schema` and `evidence`) and again in `appendImportCandidates`, and the corrected refs are written back to the inbox before the decision through a narrow `reanchorCandidateEvidence` that refuses any evidence change other than a ref. Re-anchoring never edits a quote and never decides support: a quote that is nowhere in the file stays put and is still `contradicted`, and a fuzzy move only improves the excerpt, because verification still requires normalized containment. `freshness.mjs` now imports the rename finder from this module instead of holding its own copy.
- Re-running stuck escalations (`auto-review.mjs`). `review auto --retry-escalated` also re-reviews escalations whose last stage was `evidence` or `ai` - the two a re-anchor or a changed reviewer can turn around. A `schema` or `duplicates` escalation is a genuine question for a human and is never retried, so the retry can never quietly clear the real queue.
- Thresholds (`auto-review-config.mjs`; defect: 3 of 10 sampled escalations were the reviewer agreeing and a constant overruling it, at 0.68, 0.72 and 0.76 on machine-verified evidence). `min_confidence` (0.8) now governs only the semantic near-duplicate merge. Two new fields govern acceptance: `high_risk_min_confidence` (0.7) when some evidence could not be machine-verified, and `verified_evidence_min_confidence` (0.6) when every entry was verified word for word, since a supporting verdict is then corroboration rather than the only signal. 0.6 clears all three sampled cases with margin; `contradicts` and `insufficient` still escalate at any confidence, and both fields are in the review input hash so changing one re-reviews what it affects.
- Truncated quotes (`evidence-verify.mjs` `quoteExcerpt`). The reviewer's excerpt was exactly the cited line range, so a quote running past its last cited line arrived cut in half and the reviewer reported the tail unverified (2 of the 10 sampled escalations). The excerpt is now widened, up to 25 lines either side, until it contains the whole quote. Phase 25 widened it further: see that phase's excerpt-context fix.
- Pending corrections (`projections.mjs`; defect D3). An accepted "landing arm d" decision was served as clean and current while the candidate retiring it sat unreviewed. A candidate now counts as a correction when it lists the record in `supersedes`, or shares its scope and subject with a different statement of the same type, or shares its scope and subject and states a retirement or replacement. The target carries a read-time `pending_correction` label in `boot`, `search`, `tool find`, the guard, projections, and `doctor` ("PENDING CORRECTION ... treat as disputed"), it is counted as stale, and the correcting candidate sorts above every type tier in the review queue (`reviewPriorityKey` gained a leading correction rank). The label is never stored; `pending_correction` joined `RESERVED_RECORD_FIELDS`.
- Session-start context (`projections.mjs`; defect D5, bugs B15/B16). The pilot's boot context was eight records ordered by record id, led by a trap the docs mark moot, under a "Handoff And Next Steps" heading holding two facts *about* the handoff file, with no current state and no operator boundary. Now: operator actions come second, after handoff and before traps; three records are reserved before anything else (one operator action, the newest current-state or handoff record, the newest trap) and a group that supplied a reserved pick skips its first turn, so a second trap never precedes the first invariant; the rest of the budget is filled breadth-first across the sections, so hundreds of traps cannot crowd out the invariants; records are ordered by recency, then evidence strength, then id, never by id alone; and three kinds of record are dropped - doc placeholders, facts about documents (`isDocMetaFact`), and anything an unreviewed candidate disputes. A task-scoped boot keeps a disputed record, labelled, because the agent asked about that topic.
- Tool lookup (`search.mjs`, `importers/scripts.mjs`; defect D4). `tool find "retire a wallet"` returned an unrelated script and a `.test.mjs`, and never the retire script. Results are now ranked as before and then re-ordered by class: a described entry point, then a record still carrying the importer's placeholder statement, then a test, spec, or fixture file. Ranking asks for four times the limit first, so a described tool below the cut can still surface. The placeholders themselves came from ids that hash the file, command, and first line, so Phase 20's rewording produced the same id and was skipped as a duplicate; `importScriptCandidates` now takes the corpus and, for a path whose accepted record is a legacy placeholder, emits a candidate with its own id that supersedes it - which makes it a pending correction, and puts it at the top of the queue.
- Staleness (`projections.mjs`, `report.mjs`, `mnema.mjs`; defect D6). `doctor` said "stale accepted records: 0" for a project whose retirement notices were all in the inbox. `findStaleMemory` now also counts pending corrections, `doctor` judges staleness on the corpus rather than the ledger, and `report`'s stale section takes the inbox and labels the reason `pending_correction` with the correcting ids.
- Dry-run cost (`importers/docs.mjs`, `doc-import.mjs`; bug B14). `import docs --dry-run` built the extractor and called the model for every chunk, then threw the answers away; the pilot killed one after seven minutes of paid model time. Dry run now plans: the deterministic rules still run (free, and exactly what a real run would add from rules), the model is never called, and the report gives the AI calls and sections a real run would spend.
- Queue visibility (`auto-review.mjs`, `doc-import.mjs`; bugs B18/B19). `review auto` reports re-anchored refs, retried candidates, and escalations by cause (`ai_below_threshold`, `ai_insufficient`, `ai_contradicts`, `ai_failed`, `evidence`, `duplicates`, `schema`); the digest adds the same breakdown and says how many escalations `--retry-escalated` would re-run. `import docs` reports a run-level AI drop rate.
- Tests: `scripts/memory-phase24-fixes.test.mjs` (15, each naming its defect: re-anchor accepting five stale-offset facts and recording each move; a fabricated quote still rejected; a rename followed and a fuzzy match that moves the ref without verifying the claim; `--retry-escalated` clearing reviewer-stage escalations and leaving a conflict alone; the threshold table; acceptance at 0.65 and escalation at 0.55 with a policy override; the widened excerpt; the retirement reviewed first and flagged in boot, with `doctor` reporting it; corpus staleness; boot context keeping state, boundary, trap, and invariant while dropping meta-facts, at full and tight budgets; tool preference; the placeholder upgrade; the model-free dry run; the before/after measurement; and the cause counts). `memory-first-protocol.test.mjs`'s boot-order test was updated for the new section order and breadth-first fill.
- Measurement (hermetic fixture, `scripts/memory-phase24-fixes.test.mjs`): a runbook imported and then edited so six lines were inserted above every fact, five doc-fact candidates citing the pre-edit offsets, and a reviewer stub that answers exactly as a real reviewer does - it checks whether the excerpt it was handed contains the quote. Before (the pre-Phase-24 path: verify at the stored ref, build the request from the cited lines, apply the old 0.8 floor): 0 accepted, 5 escalated, escalation rate 100%. After: 5 accepted, 0 escalated, escalation rate 0%, 5 refs re-anchored. On the same fixture, boot context then contains the operator action, the trap, and the invariant.
- Docs: the model reference (Automatic Review stages and order, a new Evidence Re-Anchoring section, a rewritten Boot Context, new Pending Corrections and Tool Lookup Preference sections, doc import dry run), the policy reference (the two new confidence fields, correction-first review order), the site pages (maintenance, troubleshooting, memory configuration, adoption), and the changelog.
- Deferred: the pilot's own backlog is not drained (Phase 25) and memory is not re-verified. Correction detection is lexical: a candidate that retires a record under a differently worded subject and without `supersedes` is still only found by a human or by `search --include-candidates`, which is the D3 case for records whose subjects drifted. `isDocMetaFact` is a pattern list, so a genuine fact phrased as a statement about a document is kept out of boot context (it stays in search). The fuzzy re-anchor is bounded by line count times window size, so a very large file with a long multi-line quote falls back to no move. Extraction throughput (bug B17: about 100 s per Claude CLI call) is unchanged: batching sections per call, a smaller extraction model, and bounded parallelism are all still open. Guard noise (defect D7), misleading statements read alone (D8), `show` not opening a candidate (D9), retrieval instability (D10), and the silent `user-prompt-submit` hook (D11) are untouched.


## Appended Phase: Phase 25: Drain The Pilot Backlog

Phase 24 fixed the defects the verification found; Phase 25 ran the drain those fixes were meant to make
possible, on the live `sol_copy_trading` pilot, and found three more faults in the process.

Implementation checkpoint:

- Reserved read-time labels (`schema.mjs`, `operations.mjs`). `mnema report` exited 1 on any project
  with a pending correction: Phase 24 added `pending_correction` to `RESERVED_RECORD_FIELDS` and attached
  it in `loadValidatedLedger`, but `loadValidatedMemory` still stripped only `freshness` before
  re-validating the corpus. `withoutReadTimeLabels` now strips the whole reserved list, from the module
  that owns it, so the next label added does not repeat this. `doctor` never hit it because it does not
  re-validate.
- Excerpt context (`evidence-verify.mjs` `quoteExcerpt`). Widening only until the excerpt contained the
  stored quote left one-line citations with no antecedent, and the reviewer then answered "insufficient"
  about statements the document does establish a line or two away. `VERIFY_LIMITS.excerptContextLines`
  (8) is now always included either side of the cited range, before the widening that covers a long quote.
  Precision is unchanged: the evidence stage still verifies the quote verbatim at its cited lines. On the
  pilot's own queue, same models and same thresholds, acceptance went from 11-12 of 25 to 24-25 of 25 and
  the escalation rate from about 54% to under 5%.
- Known and not fixed: `review auto --retry-escalated` re-queues an AI-stage escalation on every later run
  even when nothing about it changed, so the reviewer re-derives the same verdict; about half of each run's
  budget goes to already-decided items on a large queue. It needs to record that a retry was already made
  at the current `input_hash`. Correction detection stays lexical, so the pilot's own arm-d case (an
  `artifact`/`repo` record retired by a `failure`/`project` candidate under a different subject) is still
  not linked.


## Appended Phase: Phase 26: Session-Start Briefing And Tool Lookup

Phase 25's drain left two defects standing: the session-start briefing had the right shape and the wrong
picks, and the review path that costs nothing was unreachable through the CLI.

Implementation checkpoint:

- Briefing selection (`projections.mjs`). The briefing now answers in a fixed order - what is live or
  configured now, what the agent must not do itself, what changed recently, the rules most likely to be
  broken - under section titles that say what each section is for. A `Current State` section was added
  (`isCurrentStateFact`: a result, decision, invariant, artifact, or experiment whose statement carries a
  present-tense cue, or that is tagged as state). Ranking is by `bootRecencyDay` (the newest date on the
  record, on its evidence, or inside the text it quotes) rather than creation time, then by
  `specificityScore` (numbers, identifiers, flags, paths), then by evidence strength; boundaries, traps,
  and invariants rank by `severityRank` first. An `operator_action` is the first reserved pick and a
  standing boundary outranks a one-off operator task. Near-identical statements collapse inside a section
  (`dedupeNearIdentical`, token Jaccard at 0.7, bounded to the first 120 kept records so the pass stays
  linear); never across sections, so a fact worded like the operator boundary cannot remove it. Selection
  stays deterministic and budget-bounded.
- Free review path first (`auto-review.mjs`). `mayAcceptWithoutAi` decides from the record alone whether a
  candidate could take the no-reviewer path; those candidates are swept before any that costs a reviewer
  call and get their own allowance of `--limit`, so a run with a one-call budget still promotes all of
  them. The run result and text report `free_path`. Superseding nothing but a pre-Phase-20 script
  placeholder no longer counts as a risky supersession, so the re-import that replaces one is accepted
  free instead of waiting for a high-risk reviewer call it could never reach.
- Tool lookup fallback (`script-purpose.mjs`). When a `tool find` match still carries the importer's
  placeholder statement, the purpose is read from the script's own header comment and shown in its place,
  labelled as read from the file. It is a read-time label: the ledger is untouched and the record still
  needs review.
- Not done: batching several candidates into one reviewer call. The duplicate and semantic stages read the
  ledger as it stands after every preceding decision in the run, so a batch would have to judge its items
  against a ledger that does not yet contain the ones ahead of them - two near-duplicates in the same
  batch would both be accepted. Keeping per-item evidence verification and per-item verdicts is possible;
  keeping the "no duplicate is accepted twice" property is not, without a restructure of the run loop.
  The reviewer cost per fact is unchanged.


## Appended Phase: Phase 28: Retrieval, Contradictions, Briefing, Import Safety

The second independent verification of the pilot found coverage was no longer the constraint. Recall at
agent defaults had gone from 29% to 55% while the ledger grew from 419 accepted records to 1,893, and
**eight of the twelve remaining misses were facts memory already held as accepted records** and simply did
not rank for the way a person asks. Three of them had been answered correctly at 419 records and were
missed at 1,893: ranking was getting worse as memory got better.

Implementation status: done, with the deferred items named at the end.

- **Ranking (`lexical.mjs`, defect D1).** The scorer was a weighted substring count: a fixed bonus for
  every query token found anywhere in the record, with no inverse document frequency and no length
  normalisation. "what", "is", "the", "live" and "value" each scored as much as `dailyTipCeilingSol`, and
  a long record that happened to contain many ordinary words outranked the short precise fact that
  answered the question - an effect that grows with the corpus, which is exactly what the two
  verifications measured. It is now BM25F: a term is worth its rarity among the records being ranked, each
  field's term frequency is divided by that field's length against the average, fields are weighted
  (subject 4, tags 3, statement 2, evidence quote 1, id/type/scope 1), and query terms that appear
  adjacent in the subject or statement add a proximity bonus. Tokenization splits `camelCase`,
  `snake_case`, hyphens, dots, and slashes while keeping the whole word, folds word forms with the
  stemmer the semantic module already used (now shared from this module), removes apostrophes, and drops
  single letters. Stopwords are dropped from a query when anything else remains. A retired record scores
  half, so it is returned as the warning it is and never above the current tool.
- **Measurement.** A retrieval eval was built from the 72 graded questions of both verification reports and
  run against a read-only copy of the pilot's real 1,957-record store, before and after every change, with
  two fixed gold sets: the record ids the verifier cited, and every accepted record whose text carries the
  expected answer's distinctive literals. Recall@5 went from 0.68 to 0.97 and MRR from 0.58 to 0.83 on the
  answer set (0.53 to 0.84 and 0.46 to 0.69 on the cited set), and all eight named misses came back.
  Raising the semantic adapter's weight was measured and rejected: with the offline `local` provider it
  made the pilot numbers worse (MRR 0.83 to 0.78), so the default weight is unchanged.
- **Hermetic guards.** A new eval corpus, `retrieval-eval-large.events.jsonl`, holds 324 records: 24 short
  precise facts and 300 long distractors that repeat the queries' ordinary words and answer nothing, with
  queries phrased the way a person asks. The old scorer measured 0.875 / 0.875 on it and returned nothing
  relevant at all for three queries; BM25F measures 1.0 / 1.0. The existing 13-record fixture is now
  answered perfectly by lexical ranking alone, so its minimums were raised and the "optional adapters must
  beat the baseline" assertion became "must not regress it"; what the adapters add is measured by the
  paraphrase eval, where lexical correctly scores 0 (its old 0.5556 came from counting stopwords and
  substrings as matches) and the semantic stub rose to 0.9444.
- **Accepted records that disagree (`projections.mjs`, defect D3).** `pendingCorrections` compares an
  accepted record against an unreviewed candidate; accepting the correction closed that case and opened
  another. Two accepted records gave one wallet's live ticket as 0.30 and 0.02 in the same search result,
  unlabelled, and `doctor` was blind to it. `findDisputedFacts` now finds accepted-vs-accepted numeric
  disagreements: the subjects must share at least two content terms, one distinctive in the project; the
  values must differ in the same unit for the same labelled quantity; and neither record may mention the
  other's value anywhere, so a record describing a change disputes neither side. Rows of one document
  table (a shared leading heading) and facts about documents are excluded, and the two statements must
  overlap in content words. On the pilot's ledger this reports three pairs in 90 ms, two of them the money
  case the report named. Both records carry a read-time `DISPUTED` label in boot, search, tool lookup, and
  the guard; `doctor` and `report` list each pair; and search puts the newer, better-evidenced one first
  without dropping the other. A disagreement with no numbers in it still needs review.
- **The briefing (`projections.mjs`, defect D4).** Four separate causes, all now fixed and all visible.
  `bootRecencyDay` took the furthest date anywhere on a record as its freshness, so "retention ... expiring
  2026-11-19" led Current State and a SQL filter reading `BETWEEN '2026-01-01' AND '2027-01-01'` led Traps;
  dates after today are now ignored, because a future date is an expiry or a range bound, never when
  something happened. `STANDING_BOUNDARY` accepted a bare "never", "always", "every", "any" or "all"
  anywhere in the statement, so a one-off deploy checklist item beat the project's actual boundary on the
  words "it arms nothing and never stops the probe"; the test now has to name the actor. `isHandoffFact`
  read only the subject, so a project whose handoff lives in `docs/handoff-next-session.md` had 111
  accepted facts from it and a two-record Handoff section; a fact cited from a handoff, status, or
  changelog document now counts. On the pilot the briefing went from no live state, no standing boundary
  and one SQL-filter trap to the live roster change, the standing `--send` boundary, a real trap and a real
  handoff item.
- **`mnema boot --explain`.** Without a task the briefing is chosen by section rules rather than
  retrieval, and there was no way to see them. `explainBootSelection` reports how many records each section
  had to choose from, the ranking signals behind every record shown, the runner-up each section nearly
  chose instead, why a section is empty, and how many records were never eligible (placeholders, facts
  about documents, records an unreviewed candidate disputes).
- **The retired-tool signal (`schema.mjs`, `importers/scripts.mjs`, defect D2).** The scripts importer
  tested `\b(retired|deprecated|superseded|do not use|legacy)\b` against the whole file, so thirteen
  current, load-bearing pilot scripts were marked retired by their own vocabulary - the script that
  retires wallets, the script that qualifies them - which kept every one of them off the free review path
  and out of `tool find`. A script is retired now only when its own header comment block declares it, and
  the record quotes the declaring line: a retirement the importer cannot quote is one it must not claim.
  The signal is a typed `retired` field on `script` records (`isRetiredTool` reads it and the hand-written
  `retired-tool` tag), so no consumer keyword-matches tags any more.
- **Import path safety (`doc-scan.mjs`, defect D6).** `import docs` with no paths walked every Markdown
  file under the root, including three other agent sessions' live worktrees and frozen box archives: one
  run imported 341 "docs" where the project has 16, appended 1,877 candidates, and grew per-doc coverage
  from 16 entries to 116, and had to be unwound by hand. The walk now never enters a nested checkout (any
  directory with its own `.git`), a worktree, tool, dependency, build, archive or output directory, and
  drops paths git reports as ignored; with no paths it reads only the project's tracked doc set
  (`context.human_docs`, docs already in coverage, the root project docs). `--include` and `--exclude`
  globs narrow or shift it, a dry run lists exactly which files it would read and which directories it did
  not enter, and `doc_import.max_new_docs` (50) stops a run that would take on an unusual number of unseen
  docs with an error naming them. Against the pilot's real tree the default selection is now its 16 docs.
- **The escalation retry loop (`auto-review.mjs`, defect D5).** `review auto --retry-escalated` returned
  byte-identical results for the same 25 ids across five consecutive runs. A retry re-runs the same stages
  over the same record with the same configuration, writes the same escalation with the same input hash,
  and so is retryable again - and, being first in priority order, fills the whole run allowance again,
  while the 194 escalations behind it were counted as "retried" and never reached. An escalation is now
  retried once per input hash (`auto_review.retry` on the stored decision), the summary counts what the run
  actually re-ran and says how many wait, and anything that really changes - a re-anchored quote, an edited
  record, a new floor, a different reviewer - changes the hash and comes back through the ordinary path.
- **Not done.** A two-stage retrieve-then-rerank through the AI reviewer was considered and not built: the
  lexical fix recovered all eight named misses without a model call, so a reranker would add cost and
  non-determinism for no measured gain. Raising the semantic adapter's weight was measured and rejected
  (above). Accepted-vs-accepted disagreements that carry no numbers, and AI adjudication of a dispute as a
  recorded review event, are not implemented. Defects D7 to D12 of the second verification (guard warn
  volume, the silent `user-prompt-submit` hook, `show` on a candidate, extraction overreach,
  session-capture noise, shell-indirection evasions) are untouched.


## Appended Phase: Phase 30: Stale-Value Reconciliation

The third independent verification of the pilot measured 68% recall at agent defaults (from 55%, from 29%),
4.8% missing, and nothing contradicting the docs across three runs - and named one blocking defect anyway:
**five current values were served as current after the documents had moved past them**, with no label on
four of them, in a project where those values size real orders. Both mechanisms built to catch that missed
it. Freshness could not: the old records' cited lines were unchanged, so all 2,114 accepted records were
"fresh". The accepted-vs-accepted dispute detector could not either, and had stopped reporting the one pair
it was built for during that phase's own doc re-import.

Implementation status: done, with the deferred items named at the end.

- **Doc reconciliation (`reconcile.mjs`, defect D1).** A new pass asks a question freshness does not: not
  "do the cited lines still say this" but "does the document still say this". For each accepted fact citing
  a document it checks whether the quote is still anywhere in it (the Phase 24 re-anchor search, so a moved
  quote is followed, not lost), whether a current fact of that document gives a different value for the same
  labelled quantity about the same subject, and whether the document dates a later line about the same
  configuration key while the record claims to be current. What it does with a finding depends on how sure a
  machine can be: a quote that is gone, or a contradiction where exactly one current fact of the document
  states the *same subject*, retires or supersedes the record through the freshness recheck's own auditable
  path (a `retired` tombstone, reviewer `auto`, citing both the old and the new evidence); everything else,
  and every record a human or an agent reviewed, is filed as an unreviewed `supersession` candidate tagged
  `doc-reconciled`, which labels the record `PENDING CORRECTION` in boot, search, tool lookup, guard output
  and projections, keeps it out of the briefing, and counts it in `doctor` and the health report. Nothing is
  ever silently kept on both sides. `mnema reconcile [--doc <path>] [--dry-run] [--json]` runs it by
  hand; `import docs` runs it last, over the docs that run re-read, which is also how upkeep gets it - and
  running it there is what makes a replacement extracted in the same run usable, the ordering that made the
  whole class invisible before.
- **Measured against the pilot's real store.** On a copy of the pilot's 4,350-record corpus and its 16
  documents, one pass over 1,985 accepted facts that cite them reports 2 contradictions in 13 s, each filed
  for review. Every rule below it was set by measurement on that store rather than by taste, because the
  first version reported 207. An automatic supersession requires the replacement to state the same subject
  after normalisation: with a looser test, 3 of the 5 records it would have retired were good facts (a
  residue in units against a sweep in minutes, the 0.02 row of a table against the 0.20 row, one wallet's
  replay against another's). A replacement must be a candidate from the document's current content or a fact
  about a later day, because two accepted facts of the same age that disagree are peers, and the first
  version retired both sides of one pair. A quantity stated in minutes or megabytes is never the same
  quantity as one with no unit. Two subjects that lead with different words are two subjects. A "later dated
  line about this key" counts only keys the record writes as code, because a venue name or a neighbouring
  document in prose appears on every other line. Together these took the false findings out without losing
  the one the verification named. The hermetic fixture is the pilot's own shape reduced to
  eight lines: a settings table edited on one line, a dated change note left alone, the accepted fact quoting
  the note. `freshness check` reports it fresh; reconciliation supersedes it and the superseded number
  stops being served.
- **Complete dispute detection (`projections.mjs`, defect D2).** Phase 28 called a subject term distinctive
  when it named at most 1% of accepted memory and skipped its whole bucket otherwise - so the more a project
  accumulated records about a subject, the less able the detector was to see that subject. On the pilot the
  wallet name that identifies the disputed live ticket grew from 18 accepted records to 25 against a
  21-record ceiling, and the money pair left `doctor` between one re-import and the next. Distinctiveness now
  bounds the scan and never decides which pairs exist: the ceiling is `max(40, 1% of memory)`, which does not
  shrink as memory grows; every qualifying pair is reported rather than the first found; each pair is named
  by the smaller record id first and the list is ordered by id, so a pair keeps its place as unrelated
  records are added; and the scan is bounded by a documented comparison budget that says so when it stops.
  `doctor` and `report` print the first 20 pairs and count the rest. The Phase 28 false-positive discipline
  is unchanged and is asserted by its own test, and two rules added here make it stricter: a quantity in a
  named unit (minutes, megabytes) never disagrees with one that names no unit, and two subjects that lead
  with different words are two subjects. On the pilot copy the report goes from 4 pairs to 5 in 65 ms - both
  halves of the money pair carry `DISPUTED` again where before they carried nothing, and two pairs the old
  detector reported turn out to be one wallet's measurement against another's and are gone.
- **A recency signal that discriminates (`projections.mjs`, defect D3).** `boot --explain` showed 140
  "Current State" candidates all scoring the same day, because a fact's date came partly from its evidence's
  `observed_at` - when the importer read the file, the same day for every fact of one run - so the order fell
  through to a 0-5 specificity integer and a study closed on 2026-09-06 led the section. `observed_at` is no
  longer part of it; ties now break on whether the project has finished with the work the fact describes
  (closed, retired, deprecated, rolled back), which sorts last in "what is live now" and nowhere else,
  because a retirement is exactly what "what changed recently" exists to carry; then on whether the record is
  the newest fact from its own document, computed once per briefing from the ledger rather than by reading
  files; then specificity and evidence as before. Both new signals are named in `--explain`. On the pilot
  copy the closed study falls from rank 3 to rank 133 in Current State, and the live tip-ceiling fact the
  verification said was "literally next in line" moves up.
- **An extraction gate for statements that claim more than they cite (`doc-extract-ai.mjs`, defect D4).**
  2 of 25 sampled facts carried a faithful quote under a statement that widened it, and no downstream check
  could see it, because the quote genuinely verifies. Every number and date in a statement must now appear
  in the lines the fact cites, compared through the same normalisation used elsewhere (0.30 is 0.3, 170,000
  is 170000, "three routes" covers 3 but "one" does not cover 8, and a date counts however the source
  punctuates it). A fact that fails is dropped with one stable reason and the run report says how many drops
  were of that kind; the extraction instructions say the same thing in words.
  What the gate covers was decided by measurement against the pilot's 1,606 accepted AI-extracted facts,
  each quote re-anchored first. Gating identifiers as well rejected 9.5% of them, almost all of it the model
  naming the column, file, or flag the section is about; numbers and dates alone reject 6.4%, and the spot
  checks are unambiguous ("change it from 15 to 1" and "the 2026-09-11 consolidation", both cited to lines
  that carry neither). The span is the cited LINES, not the 25-word quote inside them, because the lines are
  what evidence verification checks and what the reviewer reads: gating on the quote alone rejects 11.3%,
  including facts whose cited lines state every number they claim - and, measured the same way, the two
  facts the verification named are of that shape, supported by their cited lines and not by their quote.
- **Not done.** The two stale values that are cross-document and carry no shared label are still unlabelled:
  a floor of 4.75 against a document that now says 4.45 in another file shares one subject word with its
  correction and 33% of its statement words against a 40% bar, and the correcting candidate restates the old
  number, so every lexical test refuses it - honestly, because loosening any of them produced false
  retirements on the same store. Catching that class needs meaning, not arithmetic: an AI reconciliation pass
  over live-state facts, or an era marker on facts extracted from dated change rows. Two of the five named
  values (the roster, what is staged) are coverage gaps, not contradictions - memory holds no current fact to
  reconcile against. The `tool find` regression on landing cost (D5), the guard's missing credit-cost binding
  (D6), and escalation noise (D7) are untouched.

## Appended Phase: Phase 31: AI Reconciliation Of Live-State Facts

Phase 30 closed the same-document case and measured, on the pilot's own store, why the remaining one cannot
be closed the same way: every loosening of the lexical comparator that reached a cross-document supersession
also retired good facts (3 of 5 automatic retirements wrong). What was left is the case that costs money -
memory says the startup floor is 4.75, the documents now say 4.45 in a different file, the two statements
share one subject word, their statement overlap is below the comparator's bar, and the correcting sentence
restates the old number - plus two values memory has no fact for at all.

Implementation status: done, with the measurement and the deferred items named at the end.

- **The live-state pass (`reconcile-ai.mjs`, `reconcile-config.mjs`).** `mnema reconcile` now ends with a
  bounded pass that asks a model one narrow question per fact: do the documents still state this value as
  current, or do they now state a different value for the same thing? It runs through the reviewer provider
  chain (`ai-resolve.mjs`: a configured OpenAI-compatible endpoint, else the Claude Code CLI, else the Codex
  CLI, else none) with the reviewer's safety properties - a strict JSON schema in and out, the answer treated
  as untrusted data, every line shown redaction-checked and size-capped, one verdict per item, and an
  escalation for anything malformed. `reconcile.ai: off` or `--ai off` skips it and the report says so; no
  provider is a no-op that says so.
- **Selection is bounded and ordered by risk.** A fact qualifies when it is a current-state type, carries a
  value (a number, a number in words, a version, a configuration key, a flag), and either says it is current
  (the briefing's own `claimsToBeCurrent`) or states a labelled quantity - the pilot's stale floor is the
  second shape, and a test that asked for the word "now" would have left it in place. On the pilot's store
  that is 525 of 2,231 current accepted facts. Each run spends `reconcile.max_checks_per_run` (25) calls on
  them, highest risk first: facts that claim to be current, then facts whose document carries dated material
  newer than the fact. What covers the rest is rotation, not ranking: a confirmed fact is fingerprinted
  against the exact text it was judged on and costs nothing again until that text changes, so successive runs
  advance. `--fact <id>` checks named records and nothing else.
- **What the model is shown.** The lines the fact cites with their context, then the passages that best match
  it, ranked with the Phase 28 lexical scorer over the DOCUMENTS' own text rather than over memory - the
  superseding sentence is in the document whether or not memory has read it. The unit is a passage of at most
  20 content lines, not a section, because the section that states what is live is often one long table: the
  first live run on the pilot showed the model everything except the row that had moved, and answered "still
  current" for two facts that were not. A passage under a heading that promises today's state scores higher,
  which is what put the live table above a runbook section that used the fact's words more densely. The whole
  request is capped at `max_doc_chars` (6,000) over `max_docs_per_check` (3) documents, and the cited lines
  are placed first, because the first version filled the budget in line order and left the citation out.
- **Nothing is retired on the model's word.** A `superseded` verdict is acted on only when the model returns
  a verbatim quote that `evidence-verify.mjs` finds at the lines it cites in the current file (the extraction
  gate), those lines carry every number and date of the replacement statement (`value-claims.mjs`), and three
  arithmetic checks agree that the value moved: the replacement states a NUMBER the record does not (a date
  alone means the document restated the measurement with the window it covered), that number is written in a
  unit the record uses (2,074,080 lamports and 0.00204 SOL are one quantity, twice), and - where the record
  states numbers at all - the lexical comparator finds some labelled quantity the two give differently (so a
  record of nine measurements is not replaced by a fragment quoting one number that matches none of its
  labels). The model decides whether two statements are about the same thing, which is what arithmetic cannot
  do; arithmetic decides whether the value moved. All three rules come from wrong supersessions measured on
  the pilot copy, and each has a hermetic test built from the shape that produced it. Then the replacement is the document's own current fact
  where memory has one, and otherwise is extracted from the quoted lines in the same run as an ordinary
  doc-fact candidate; the supersession itself is the deterministic pass's auditable path (a `retired`
  tombstone, reviewer `auto`, citing both sides), and a record a human or an agent reviewed is labelled
  instead. A claim without a verifiable quote, an unclear answer, and a malformed reply all escalate: named
  in the run report, kept in `reconcile-state.json`, nothing written. A call that never arrived (a timeout, a
  status, no provider) is reported as a failure and retried next run, and says nothing about the fact.
- **Coverage gaps (`reconcile-state.mjs`).** The other way memory is wrong about what is live is holding no
  fact at all, which is what the pilot's roster and "what is staged" questions hit. The pass records every run
  of lines in a "current state" section that no accepted fact cites - a table row, a list item, a paragraph,
  because a whole section is too coarse when memory holds facts from the rows beside the missing one - and
  extracts from up to `max_gap_extractions` (5) of them through the ordinary doc-extract path. Session start
  and search then carry a one-line note when the topic matches a gap, ranked from the headings and topics
  memory recorded, so it costs one small JSON read and no document access.
- **Measured on a copy of the pilot's store**, read-only, with the pilot's own provider (`claude-cli`,
  `claude-haiku-4-5` at low risk). Read-only, with the pilot's own
  provider (`claude-cli`, `claude-haiku-4-5` at low risk), on copies of its 4,382-record store and 14
  documents; 76 model calls in all, about 33 s each.

  Of the five live values the verification named, **two are corrected**: the startup floor is superseded
  (the tombstone cites the old line and `live-runs.md` line 30, and the replacement is the 4.45 candidate
  that was already sitting unreviewed in the inbox), and the landing arms are superseded by a replacement
  extracted from `live-runs.md` line 72 in the same run. The third, a compound fact whose stop and
  follow-out clauses the document still states and whose version clause it does not, is **confirmed** - a
  recall miss, not a wrong write. The last two are coverage gaps: the pass records 55 uncited parts of
  "current state" sections and extracted 17 verified facts from five of them, but the roster is not among
  them, because the document gives each wallet its own line and memory holds a fact for each, so nothing is
  uncited and an aggregate "the roster is these four" is not there to extract.

  **False positives: 0 of 28.** A sample of 28 live-value facts spread over ten documents and untouched by
  the five, checked on a fresh copy: 20 confirmed, 5 escalated, 3 left alone, 0 superseded, 0 disputed, 0
  failed calls, in 15.4 minutes. The first version of this pass, measured on the same 28, superseded three
  of them (10.7%): a document that restated a measurement with the window it covered, the same rent written
  as 2,074,080 lamports and 0.00204 SOL, and a nine-number record "replaced" by a fragment quoting one
  number that matched none of its labels. The three arithmetic rules above come from those three, each has a
  hermetic test built from its shape, and with them the pass supersedes the two known-stale values and
  nothing else. The 5 escalations are a reviewer's minute each and label nothing. The deterministic pass
  alongside it reports 2 contradictions over 2,008 citing facts in 14 s, unchanged from Phase 30.
- **Not done.** The roster question needs a fact memory does not have and the gap pass cannot invent: the
  document states each wallet on its own line and memory holds a fact for each, so nothing is uncited and an
  aggregate "the roster is these four" is not extracted. An era marker on facts taken from dated change rows
  (Phase 30's other idea) is still not implemented, so a fact written from an old changelog row still reads
  as current until a pass asks about it. The pass never looks at code, only documents. `tool find` on landing
  cost (D5), the guard's credit-cost binding (D6), and escalation noise (D7) are untouched.

## Appended Phase: Phase 33: Rejecting A Correction, Era Markers, And Change-Log Precedence

**Why.** The pilot's owner verified their live memory against the box config and found four things. `review reject` failed on every reconciliation candidate with `ledger.supersession_link`, so a false correction could not be cleared and a record that was right stayed labelled `PENDING CORRECTION`. All nine filed candidates were false: each paired two statements that are both true, about different subjects or different days — two dated reads of one wallet, a crash-loop rule against a table of bucket values, the two halves of one ticket rule, a dated drop diagnosis. The dispute detector needed the same subject or configuration key rather than shared number words. And a fact lifted out of an era-specific analysis section was served as current: memory answered "0.02" for a ticket whose live value was 0.30, because the documents mark eras and memory did not. They also asked for the rule their project records to be built in: a DEPLOY or APPLIED row in the dated change log outranks a PENDING or staged line anywhere else — their live-config table read PENDING DEPLOY for a change the change log had recorded DEPLOYED nine days earlier, and memory copied the stale line.

**The reject bug.** A reconciliation dispute is an unreviewed `supersession` candidate that names the accepted record in `supersedes`; that link is what carries the `PENDING CORRECTION` label into every read path. Rejecting it appended the rejected record to the ledger with the link still on it, and the ledger contract requires both directions, so validation refused a backlink the target must never have. A rejection now drops the candidate's supersession links: nothing was replaced, so nothing claims to have been. The sibling paths had the same flaw and are fixed with it — `review accept` on a candidate that carries `supersedes` now writes the backlinks instead of being refused (only `review supersede` worked before), `review merge` gives the kept record every claim the merged candidates made and clears theirs, and the automatic reviewer's merge-into-a-record drops the candidate's own claims rather than superseding a third record as a side effect of "this is a duplicate". Escalation and re-anchoring touch only the inbox and were never affected; `review auto --retry-escalated` decides through the same three actions and is fixed with them.

**Era markers (`era.mjs`).** A fact taken from a dated change-log row, a dated section heading, or an "as of" / "written" / "measured" / "recorded" note carries that day as `as_of` (a date, not a timestamp; `valid_from` cannot carry it, being the instant the importer read the file). The vocabulary is deliberately retrospective: "verified", "current", "live since" and a bare "since &lt;date&gt;" are currency markers, so a live-config section verified this morning is still the present state. From there, every read path prints `AS OF <date>` before the statement; an era fact follows the undated facts in "what is live or configured now", newest era first; a search or task-matched briefing reads a current fact about the same setting before an era fact about an older day; and two statements about different days never contradict each other, in the dispute detector or in reconciliation. Records written earlier carry no `as_of` and nothing about them changes on disk — where a record's own subject or quoted row names its day, the read paths and reconciliation use that, so an existing store is protected without waiting for a re-import.

**Disputes need the same subject (`value-claims.mjs`).** Before two records may be called disputed, one of these must hold: they write the same configuration key as code (a dotted key or an underscored environment name; a bare flag such as `--apply` is not one, and a key beside its value is not a key), or the words their subjects share cover at least 60% of the shorter subject. A subject term that is only a number no longer counts at all, which is what let two dated reads share "2026". Two `script` records that each cite a file the other does not are two tools, not two claims about one.

**Change-log precedence (`change-log.mjs`).** A dated entry that records a change as applied, deployed, landed, shipped, or released outranks a line elsewhere marked pending, staged, planned, or scheduled, whichever line is newer; between two applied entries the newer date wins; negated wording ("is NOT deployed") reads as pending. It decides which side reconciliation treats as current, what it supersedes — a shared configuration key plus an applied-over-pending pair is as good as the same subject line, which two such rows never share — and which of the two a reader is shown first. Both vocabularies are policy (`reconcile.applied_words`, `reconcile.pending_words`) with the defaults above.

**Measured on a copy of the pilot's store**, read-only, deterministic pass only (no model call), against the same two documents its nine candidates came from:

- **Reconciliation findings: 10 → 4.** The baseline files 7 disputes over 651 citing facts; with these rules it files 1. None of the seven's targets — including all nine of the owner's filed candidates — is flagged again: four were dated rows of the project's own era table, and three paired two dated readings taken two days apart. The one that remains is the class the check exists for: an undated present-tense live-config line about `senderExperiment.landing` with a later dated change about the same key. The three `quote gone` retirements are identical before and after, so the pass still removes what the documents no longer say.
- **Disputed pairs: 3 → 0**, and no pair is newly disputed. The three were two timeout readings of one socket differing in a decimal place, a verdict rule at 600 closed positions against the checkpoint rule at 300, and the deploy scripts of two different wallets.
- **The true case still fires.** The shape the detector exists for — two current accepted records giving one named quantity two values — is found when injected into the real store of 3,002 current accepted records.
- **Nothing good was lost.** A sample of 30 current accepted facts renders byte-identical before and after; pending corrections stay at 37, with none newly added. Across the whole store 55 of 3,002 facts (1.8%) gain an `AS OF` day from their own subject or quoted row, and they are the right ones: dated qualification reads, "written 2026-09-16", era-table rows.
- **The pilot must re-import to store the day.** Facts already accepted keep no `as_of`; they are protected by the day their own text names, and `mnema import docs` stores it for facts extracted from then on.

**Deferred.** The 60% subject-coverage threshold is a tuned constant: the pilot's false pairs score 0.5 and its true pair 0.75, and a pair between the two would still be judged by wording rather than meaning. A dispute with no numbers in it still needs a person. Phase 30's `document moved on` check now fires only for a fact that claims the present with no era of its own, which is narrower than it was; the era label is what covers the rest, and that trade is recorded in the Phase 30 test it replaces.

## Pilot Readiness

Phase 19 is a real pilot. Everything below was deferred by an earlier phase because tests could only use fakes, stubs, or fixtures; the pilot has to verify each one on real projects and machines.

- Scheduling (Phase 16): the launchd agent loads and fires nightly on a real Mac, including one reached only over SSH; the systemd timer or crontab line on Linux; the session-start catch-up after a laptop slept; the first-session full upkeep right after scaffolding; whether the time budget holds on a large project (local steps are not time-boxed); the review note lagging after a human clears the digest.
- Real embeddings and thresholds (Phase 15): Ollama and Voyage instead of the stub and `local` provider; calibrate the dedupe, conflict, guard, and question-closing thresholds; embedding latency for full-mode CLI and MCP guard calls; the pre-tool-use semantic guard with a warm cache.
- Real AI reviewers (Phases 13 to 15 and 18): a signed-in `claude -p` reviewer (the one live attempt found the desktop-bundled CLI signed out), the Codex CLI (never run), live OpenAI-compatible APIs and the native Messages API, cost, latency, and subscription use per candidate and recheck against `max_reviews_per_run`, `min_confidence` and the escalation model on real candidates, and timeout and failure handling.
- Owner's-AI plumbing (Phase 18): Keychain keys and the desktop-bundled CLI inside a real launchd run, the Stop-hook in-session review in a live Claude Code session (and whether Codex honours it), and embedding thresholds recalibrated for Qwen3-Embedding through LM Studio.
- Claude Code hooks in a live session (Phase 12): session-start injection after `compact` and `clear`, pre-tool-use guard latency, stop and session-end capture quality against the real transcript format (undocumented and liable to change), Codex automation, and POSIX-shell assumptions.
- Commit volume and digest noise (Phases 12 and 13): one `artifact` candidate per commit escalating without an AI reviewer; whether `low_risk_types`, `low_risk_commit_artifacts`, or turning off the git trigger is needed; digest length over a working week; paraphrased duplicates reaching the reviewer.
- Concurrency on real disks (Phase 17): hook latency while a nightly upkeep holds the lock, spool volume and drain timing, `recovery.jsonl` and quarantine contents after real crashes and sleeps, and behaviour in synced or network folders.
- Freshness in practice (Phase 14): post-commit incremental checks and nightly full checks on a busy repository, and how often records are escalated versus reconfirmed.
- CI upkeep (Phase 16): the opt-in workflow in a real GitHub repository, including the token a private workspace repository needs.
- The pilot acceptance runs in [Validation Strategy](#validation-strategy) and rollout steps 2 to 8 in [Rollout Strategy](#rollout-strategy), none of which has been recorded yet.
