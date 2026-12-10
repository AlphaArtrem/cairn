# Mnema

**Git-native, evidence-verified project memory, active tool guard, and compaction-proof context ledger for AI coding agents.**

Works out of the box with **Claude Code**, **Codex CLI**, **Cursor**, **Antigravity**, **Git hooks**, and any **MCP** client — with **zero runtime dependencies** (pure Node.js `>=22.5` + built-in SQLite FTS5).

👉 **[Interactive Visual Walkthrough](https://alphaartrem.github.io/mnema/walkthrough.html)** — open it in your browser to step through the memory lifecycle, active guard playground, and context compaction simulator.

---

## Why Mnema Exists

Every AI coding agent works well for the first 30 minutes of a repository. After a few weeks — multiple sessions, compacted context windows, renamed files, retired scripts, and teammates using different editors — five failure modes consistently break agent reliability:

1. **Compaction amnesia.** Long debugging or optimization sessions force the model harness to summarize conversation history. Exact thresholds, failed branches, and test numbers are blurred or dropped, so the agent re-runs ruled-out experiments and contradicts earlier measurements.
2. **Doc & memory rot.** Hand-maintained `MEMORY.md`, `HANDOFF.md`, and docs quietly go stale as files move and refactor. Without line-level anchoring or verification, stale notes sit beside live facts and get surfaced with equal confidence.
3. **Passive memory isn't consulted before irreversible actions.** Vector stores and markdown dumps wait passively for an agent to ask `search`. An agent rarely pauses on its own right before running `rsync`, hitting a rate-limited endpoint, or invoking a deprecated script.
4. **Vendor silos.** Claude Auto Memory (`~/.claude`), Codex memory, Cursor rules, and Antigravity knowledge live in separate harness-specific formats and stay local to one machine. Switching tools—or onboarding a teammate—starts from zero.
5. **Merge conflicts on shared team knowledge.** Checking plain Markdown or monolithic JSON memory files into Git causes constant merge conflicts whenever two branches add decisions or pitfalls at the same time.

**Mnema solves all five as a deterministic engineering subsystem:**

- Every long-term record cites exact **`file:lines` + verbatim quote** and is hash-verified against the codebase on `post-commit`.
- **`PreCompact` + `SessionStart` hooks** preserve live stage, handoff, invariants, and ruled-out experiment branches across forced context compactions.
- **`PreToolUse` / `beforeShellExecution` guards** intercept shell commands and file edits *before execution* (~115 ms p50), warning on traps or hard-blocking retired scripts and human-only operations.
- **One `.mnema/` JSONL ledger** travels in Git across **Claude Code, Codex CLI, Cursor, Antigravity, and MCP**, with a custom **`mnema-ledger` Git merge driver** that merges concurrent branch edits by record ID.

---

## How Mnema Compares

| Capability | Mnema | Native Harness Memory *(Claude / Codex / Cursor / Antigravity)* | Markdown Files *(`MEMORY.md` / `HANDOFF.md`)* | Passive RAG / Vector & Graph Memory *(Mem0, Graphiti, claude-mem, Engram)* |
| :--- | :--- | :--- | :--- | :--- |
| **Evidence & Staleness Verification** | Every fact cites `file:lines` + quote; SHA-256 `post-commit` freshness re-anchors moves or retires contradictions | None — unverified prose snippets | Manual updates only; silently rots | Usually no source-code hash tracking; stale facts rank equally |
| **Zero-Harm Stale Suppression** | Superseded & disproved facts are filtered from primary rank (**0 harmful stale-first answers** in pilot runs) | Old notes persist until manually deleted | Conflicting paragraphs confuse the model | Similarity retrieval often surfaces outdated chunks alongside live ones |
| **Active Pre-Execution Guard** | **Yes** — `PreToolUse` / `beforeShellExecution` blocks dangerous commands & retired tools before they run | No | No (advisory instructions only) | No — passive lookup; fails if agent forgets to query |
| **Compaction Survival** | `PreCompact` captures session outcomes + injects structured `SessionStart` replay ledger (**92.5% vs 36.2%** recall) | Summarizer drops exact numbers & ruled-out ideas | Re-read manually if remembered | Rarely wired cleanly into native compaction lifecycles |
| **Multi-Harness Portability** | Native hooks + MCP + rules across **Claude Code, Codex CLI, Cursor, Antigravity** | Locked to a single tool | Readable manually, no lifecycle hooks per tool | Partial (varies by integration) |
| **Team Sharing & Git Merges** | Git-tracked JSONL ledger + **`mnema-ledger` merge driver** merges branches without conflicts | Local user home directory only | Frequent Git merge conflicts | External server/DB or binary artifacts outside Git |
| **Runtime Footprint** | **Zero npm dependencies** (Node.js built-in SQLite FTS5) | Built into vendor SaaS/app | None | Python/Docker services, Redis/Neo4j/vector DB, API keys |
| **Security & Untrusted Repos** | Symlink/hardlink/journal refusal, secret redaction before disk write, prompt-injection data framing | Varies by harness | None | Prompt-injection risk if raw retrieved text is treated as instructions |

---

## Verified Benchmarks

Every number below comes directly from repeatable harness probes, transcript replays, and a production pilot repository (~60 human docs, 133 dated reports, ~3,900 ledger records).

| Metric | Baseline / Without Mnema | With Mnema | Impact & Scope |
| :--- | :--- | :--- | :--- |
| **Post-Compaction Fact Recall** | **36.2%** | **92.5%** | **+56.3 pp (2.55×)** across 10 paired Sonnet trials forced through 5 compactions each (`A > B` in **10/10** pairs, `p = 0.002`, blind Opus judge; identical 5% false-memory rate) |
| **Live Switch-Test Retrieval** | 12/35 (rules-only) | **31/35 (88.6%) top-5** / **25/35 top-3**, **0 harmful** | Strict regex grading with zero AI calls on the 35-question live switch test (20 default docs, 133 archived reports, multi-thousand-record production pilot) |
| **Cold CLI Search & Boot Budget** | 2.39 s / 3,311 chars | **455 ms** mean search / **1,829 chars** boot card | End-to-end across 35 cold Node CLI queries (`~450` tokens for `boot --lite`) via binary snapshots + half-precision vector cache |
| **Active Guard Precision & Latency** | 165 ms p50 + false blocks | **115 ms p50**, false blocks eliminated | Evaluated across **2,081 real tool inputs** from 5 production session transcripts; zero false-positive blocks while retaining real live-action blocks |
| **Harmful (Stale-First) Answers** | 3 harmful answers (naive unreviewed import) | **0 harmful answers** | Across every measured benchmark gate on the 35-question switch test |
| **Freshness Check Throughput** | Manual audit | **61 ms** (fresh) / **128 ms** (all moved) / **41 ms** (`post-commit`) | Measured on a 300-record ledger across 30 source files (400 lines each) with SHA-256 block & quote re-anchoring |
| **Incremental `Stop` Capture** | 2.30 s full scan | **0.11 s** incremental | **20.9× faster** scanning a real **35.6 MB** agent session transcript |
| **Ledger Compaction Size** | 41.0 MB | **23.5 MB** | **42.7% reduction** on a 3,900-record production repository with **byte-identical** boot & search output |
| **Duplicate Detection Speed** | 166 s (timeout) | **30 s** | **5.5× faster** with **35/35 identical** search rankings |
| **Adoption Noise Reduction** | 6,610 noisy candidates / 25-per-run cap | **1,603 candidates + 1,569 archive chunks**, **70 batched AI calls** | Deterministic rules & trusted sections decided **638+ items with 0 AI calls** |

> *Notes:* All benchmark probes above ran offline without AI search reranking; when `retrieval.rerank.provider: "ai"` is enabled, it defaults to scanning `top_n: 40` candidates. See the [adoption benchmark report](docs/design/adoption-benchmark-report.md) for methodology details.

---

## Real-World Long-Running Project Examples

### 1. Surviving 5+ Context Compactions During Iterative Optimization
- **Without Mnema:** Across a multi-hour tuning loop, context compaction hits repeatedly. After the third summary, exact latency percentiles, parameter grids already ruled out, and why a fallback failed get compressed into vague prose—causing the agent to re-test dead approaches and burn hours and tokens.
- **With Mnema:** Every experiment is logged via `mnema attempt "<idea>" --thread tuning --verdict disproved --result "165ms -> timeout"` (`mnema` also auto-captures recurring shell failures on `Stop`). On `PreCompact`, Mnema saves uncaptured session state; immediately after compaction, `SessionStart` replays the compact boot card naming current invariants, live stage, and ruled-out attempts verbatim.

### 2. Blocking Destructive Commands & Retired Scripts Before Execution
- **Without Mnema:** A week into a deployment project, `scripts/old-export.sh` is deprecated in favor of `scripts/export.mjs`, or syncing `dist/`/`config/` directly to a live server is forbidden in a hazard note deep inside `docs/runbook.md`. Under pressure in a fresh session, the agent forgets to search and invokes the dangerous command anyway.
- **With Mnema:** On every shell command or edit, `PreToolUse` / `beforeShellExecution` evaluates the action in **~115 ms p50**. Retired script calls and human-only operations return exit code `2` (hard `block` or `ask`), citing the exact replacement script and `file:line` record before the shell ever forks.

### 3. Stopping Doc Rot on a 60-Doc, ~3,900-Record Codebase
- **Without Mnema:** A pilot repository accumulated ~60 human docs (including a 3,265-line doc) and 133 dated reports. Accepting everything indiscriminately into RAG caused stale benchmark numbers to outrank live state, producing 3 dangerous outdated answers in top results.
- **With Mnema:** Policy classes route dated reports to rebuildable `archive` chunks (`AS OF <date>`) rather than current-truth memory, transient handoffs are excluded from long-term ingestion, and `post-commit` hooks automatically verify SHA-256 line fingerprints (**41 ms incremental**), re-anchoring moved line ranges, retiring contradicted auto-reviewed records, and keeping **harmful stale-first answers at 0**.

### 4. Multi-Tool & Multi-Developer Continuity Without Merge Conflicts
- **Without Mnema:** Starting a feature in Claude Code, finishing a refactor in Cursor or Codex CLI, and handing off to a teammate means each tool loses context—or checking shared markdown memory into Git produces constant merge conflicts on every PR.
- **With Mnema:** One `.mnema/` directory sits in the repository. Every tool reads the same boot card and MCP tools (`mnema-mcp`), teammates can append `events.jsonl` decisions in parallel branches, and the configured **`mnema-ledger` Git merge driver** reconciles additions cleanly by record ID.

---

## Production-Ready & Hardened

Mnema is engineered as a standalone reliability layer, not a weekend script:

- **1,182 automated tests across 87 test suites** covering hook lifecycles across all harnesses, crash recovery, concurrency, untrusted-repo security, staleness re-anchoring, retrieval ranking parity, and compaction replay.
- **Crash-safe & concurrent storage:** Atomic temp-write-and-rename persistence, exclusive lockfiles with dead-owner takeover, transactional recovery journals, and spooled Stop capture tested under **12 concurrent workers**.
- **Untrusted-repository security boundaries:** User-level hooks inspect `lstat` before any write and refuse symlinks, hard-linked writable files, pending recovery journals, forged worktree pointers, and untrusted working-tree scripts.
- **Prompt-injection & secret hygiene:** Every retrieved block is wrapped in explicit *data, not instructions* framing; API keys, tokens, and private credentials are redacted *before* touching ledgers, logs, hook output, or caches (and AI endpoints use OS Keychain + loopback-only local discovery unless explicitly pinned).
- **Fail-open & resilient execution:** Hooks enforce strict timeouts, handle oversized `>1 MiB` / `>64 MiB` tool-call payloads safely, skip exhausted AI/embedding providers gracefully with cooldown tracking, and work **100% offline** with built-in SQLite FTS5 lexical search.
- **Zero runtime dependencies:** Pure Node.js (`>=22.5.0`) using built-in `node:sqlite`, `node:crypto`, and `node:test` — zero `node_modules` supply-chain bloat.

---

## 60-Second Quick Start

```bash
# 1. Initialize .mnema/ in your git repo
npx mnema init

# 2. Wire your AI coding tool(s)
npx mnema setup claude       # Claude Code (.claude/settings.json)
npx mnema setup codex        # Codex CLI (.codex/hooks.json)
npx mnema setup cursor       # Cursor (.cursor/hooks.json + mcp.json + rule)
npx mnema setup antigravity  # Antigravity (.agents/hooks.json)
npx mnema setup all          # All of the above + Git post-commit hook
```

Add `--user` to install globally in `~/.claude/`, `~/.codex/`, `~/.cursor/`, or `~/.gemini/config/` instead of per-repo.

---

## The 6 Core Commands

| Command | What it does |
| :--- | :--- |
| `mnema init` | Initialize `.mnema/` ledger, policy file, and `mnema-ledger` Git merge driver |
| `mnema setup <tool\|all>` | Wire lifecycle hooks (plus Cursor MCP & `alwaysApply` rule) |
| `mnema boot [--lite \| --task "..."]` | Print the budgeted ~20-line session card (stage, handoff, traps, decisions, attempts) |
| `mnema search "<query>"` | Hybrid lexical + FTS5 (+ optional embeddings/rerank) search over accepted memory |
| `mnema attempt "<idea>" --thread <t> --verdict <v> --result "<n>"` | Log an experiment (`running \| disproved \| confirmed \| inconclusive`) so it survives compaction |
| `mnema stage "..."` / `mnema handoff` | Record live 1-line project stage and next-session handoff |

Need full control (`record`, `review`, `guard`, `freshness`, `reconcile`, `import`, `share`, `compact`, `retention`, `upkeep`)? Run `mnema --help --all` or `mnema <command> --help`.

---

## Harness Matrix

| Harness | Hooks Wired | MCP Server | Rules |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `Stop`, `SessionEnd`, `PreCompact`, `SubagentStart` | `mnema-mcp` | `CLAUDE.md` |
| **Codex CLI** | `SessionStart` (incl. `fork`/`compact`), `UserPromptSubmit`, `PreToolUse` (`Bash`/`apply_patch`/`exec_command`), `Stop`, `PreCompact`, `SubagentStart` | `mnema-mcp` | `AGENTS.md` |
| **Cursor** | `sessionStart`, `beforeShellExecution` (`allow`/`ask`/`deny`), `preCompact`, `stop` | `.cursor/mcp.json` | `.cursor/rules/mnema.mdc` |
| **Antigravity** | `SessionStart`, `PreInvocation`, `PreToolUse`, `PostInvocation`, `Stop` | `mnema-mcp` | `GEMINI.md` / `.agents/rules` |
| **Git** | `pre-commit`, `post-commit`, custom `mnema-ledger` merge driver | — | — |

---

## Running Tests

```bash
npm test          # Full suite (1,182 tests across 87 test files)
npm run test:quick
```

---

## License

Free to view, install, and use as-is for personal or internal use. Modifying, repackaging, redistributing, or selling requires explicit written permission from the author — see [LICENSE](./LICENSE).
