// Search orders answers by what is true now, before the limit.
//
// Reciprocal-rank fusion knows how well a record matches the words of a
// query; it has no idea which of two matching records describes today. On a
// pilot the accepted fact for the current strategy (v15) was not in the top 5
// for "strategy v15 exit B": fourteen records about v9 to v14 shared more of
// its words, and the limit cut the answer before any currency rule ran.
//
// So the retrieval session fuses a bounded POOL (limit x 5, 25 to 200), and
// this module reorders the pool, and only then is the limit applied:
//
//   1. a superseded record never ranks above its head (a record superseded by
//      one in the pool is simply gone unless --historical asks for it, and
//      then the head leads);
//   2. score multipliers by what kind of statement a record is, scaled by the
//      query's intent (query-intent.mjs): a trusted live value up, an era fact
//      down, a record whose only evidence is a dated row down, an archive
//      chunk down, and imported inventory (a script record from the scripts
//      importer, a commit record from the git importer) down unless the
//      question names a file or asks about commits (query-intent.mjs).
//      Present: full strength. Neutral: half. Past: none, so a question about
//      2025-11 still finds the 2025-11 record. Inventory is the exception to
//      "half": it is a standing handicap on a kind of record, not a judgement
//      about time, so it applies in full to present and neutral questions. A commit-only
//      record is an era fact on its commit day, and a "since <date>" record
//      is one too once another record about the same thing states a newer day
//      (since-currency.mjs);
//      A plan doc (doc-role.mjs) is also stepped back when a result doc on the
//      same topic is in the pool, unless the question asks for the plan;
//   3. the caller's last step (projections.mjs preferCurrentAnswers) swaps
//      pairs about one setting where the older era still leads.
//
// The multipliers are policy (`retrieval.currency`), and they stack: an era
// fact whose only evidence is a dated row is 0.6 x 0.7 at full strength.
import { datedRowDate, isCommitOnly, recordEra, storedAsOf } from './era.mjs';
import { supersededSince } from './since-currency.mjs';
import { isImportedCommitArtifact, isImportedScriptInventory } from './auto-review-config.mjs';
import { asksForOpenQuestions, asksForPlan, inventoryExemptions } from './query-intent.mjs';
import { docRole, docTitleOf, sameTopic } from './doc-role.mjs';
import { basename, extname } from 'node:path';

export const POOL_FACTOR = 5;
export const POOL_MIN = 25;
export const POOL_MAX = 200;

export function poolSize(limit) {
  return Math.min(POOL_MAX, Math.max(POOL_MIN, limit * POOL_FACTOR));
}

// Share of each multiplier's distance from 1 that an intent applies.
const STRENGTH = Object.freeze({ present: 1, neutral: 0.5, past: 0 });

export function intentStrength(intent) {
  return STRENGTH[intent] ?? 0;
}

// True when the record cites evidence and every quote opens with a date: a
// change-log or era-table row rather than a statement of the present. A record
// that carries its own `as_of` is a deliberate era fact (the era multiplier
// covers it) and is not counted twice.
function evidenceIsDatedRowsOnly(record) {
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  return evidence.length > 0
    && storedAsOf(record) === ''
    && evidence.every((entry) => datedRowDate(entry?.quote) !== '');
}

// Extensions that make an archived doc a code dump rather than prose.
export const CODE_EXTENSIONS = Object.freeze(['.py', '.sh', '.bash', '.mjs', '.js', '.cjs', '.ts', '.tsx', '.sql', '.rb', '.go', '.rs', '.java', '.ps1']);

// True for an archive chunk of a code file kept as text: `run.sh.txt` and
// `eval.py` alike (one trailing `.txt` is a storage suffix, not the language).
function isArchivedCode(record) {
  if (record.kind !== 'archive' || typeof record.doc !== 'string') return false;
  const path = record.doc.toLowerCase();
  return CODE_EXTENSIONS.includes(extname(path.endsWith('.txt') ? path.slice(0, -4) : path));
}

const FILES_SECTION = /(?:^| > )(?:files|artifacts|outputs|commands)$/i;
const SHELL_SNIPPET = /^(?:cd\s+|bash\s+|sh\s+|node\s+|python\d*(?:\.\d+)?\s+|curl\s+|ssh\s+|```\s*(?:bash|sh|zsh|shell)\b)/i;

function isArchivedFileList(record) {
  if (record?.kind !== 'archive') return false;
  const section = String(record.section ?? '').trim();
  const subject = String(record.subject ?? '').trim();
  return FILES_SECTION.test(section) || /^(?:files|artifacts):/i.test(subject);
}

function isArchivedCommand(record) {
  if (record?.kind !== 'archive') return false;
  return SHELL_SNIPPET.test(String(record.statement ?? '').trim());
}

// The kind of imported inventory a record is, or null. Only what an importer
// wrote qualifies: a script or commit recorded by hand is knowledge. `code` is
// an archived code dump or command snippet, which answers "where does check C4 stand"
// with shell steps instead of the prose results doc.
export function inventoryKind(record) {
  if (isArchivedCode(record) || isArchivedCommand(record)) return 'code';
  if (isArchivedFileList(record)) return 'files';
  if (isImportedScriptInventory(record)) return 'script';
  if (isImportedCommitArtifact(record)) return 'commit';
  return null;
}

function inventoryReason(kind, record) {
  if (kind === 'code') return `archived code (${basename(record.doc ?? 'snippet')})`;
  if (kind === 'files') return `archived file list (${basename(record.doc ?? 'files')})`;
  return `imported ${kind === 'script' ? 'script inventory' : 'commit'}`;
}

// The multipliers that apply to a record, as [{ name, factor, reason?,
// fullStrength? }], before scaling by intent (`fullStrength`: not halved for a
// neutral question). `query` is the raw question, for the inventory exemptions. `outdated` is the record's verdict from
// supersededSince, when the pool has one: a "since" statement a newer record
// outdates takes the era multiplier. `reason` is the --explain text for an era
// that comes from a commit or from a "since" verdict rather than a stored date.
export function recordMultipliers(record, currency, outdated = null, query = '') {
  const applied = [];
  if (record.trusted) applied.push({ name: 'trusted', factor: currency.trusted });
  else if (recordEra(record) !== '') {
    applied.push({ name: 'era', factor: currency.era, ...(isCommitOnly(record) ? { reason: `commit-era ${recordEra(record)}` } : {}) });
  } else if (outdated) {
    applied.push({ name: 'era', factor: currency.era, reason: `since-superseded by ${outdated.by} (${outdated.by_date})` });
  }
  // A change row after a stale stamp (trusted.row_day, Phase 41) is cited by
  // its dated row on purpose: it is the newest word, not history.
  if (!record.trusted?.row_day && !record.trusted?.carried && evidenceIsDatedRowsOnly(record)) applied.push({ name: 'dated_row_only', factor: currency.dated_row_only });
  if (record.kind === 'archive') applied.push({ name: 'archive', factor: currency.archive });
  if (record.type === 'open_question' && currency.open_question !== undefined && !asksForOpenQuestions(query)) {
    applied.push({ name: 'open_question', factor: currency.open_question, fullStrength: true, reason: 'open question' });
  }
  const inventory = inventoryKind(record);
  if (inventory && !inventoryExemptions(query)[inventory]) {
    applied.push({ name: 'inventory', factor: currency.inventory, fullStrength: true, reason: inventoryReason(inventory, record) });
  }
  return applied;
}

// Plan records that have a result on the same topic in the pool, as a Map of
// record id to the result doc's title. A plan and a result from one doc never
// pair (a doc is not superseded by itself). The first result in pool order names
// the reason.
function plansWithResults(entries) {
  const titled = entries.map((entry) => ({ id: entry.record.id, title: docTitleOf(entry.record) }))
    .map((item) => ({ ...item, role: docRole(item.title) }));
  const results = titled.filter((item) => item.role === 'result');
  const superseded = new Map();
  if (results.length === 0) return superseded;
  for (const plan of titled.filter((item) => item.role === 'plan')) {
    const result = results.find((item) => item.title !== plan.title && sameTopic(plan.title, item.title));
    if (result) superseded.set(plan.id, result.title);
  }
  return superseded;
}

function scaled(factor, strength) {
  return 1 + (factor - 1) * strength;
}

// Applies the multipliers to fused entries ({ record, fused, contributions })
// and returns new entries, best first, each with `currency: { multiplier,
// applied, reasons }`. Ties keep the incoming (fusion) order. `query` is the
// raw question (inventory exemptions).
export function applyCurrency(entries, intent, currency, { query = '' } = {}) {
  const strength = intentStrength(intent);
  // The "since" judgement compares records with each other, so it is made on
  // the whole pool; a past question applies no multiplier and skips it.
  const outdated = strength === 0 ? new Map() : supersededSince(entries.map((entry) => entry.record));
  // A plan yields to its results unless the question asks for the plan. That is
  // not a judgement about time (a past question about what a check found still
  // wants its results), so it applies at full strength whatever the intent.
  const planned = asksForPlan(query) ? new Map() : plansWithResults(entries);
  return entries
    .map((entry, index) => {
      const resultTitle = planned.get(entry.record.id);
      const planMultiplier = resultTitle === undefined ? [] : [{ name: 'plan_superseded_by_result', factor: currency.plan, fullStrength: true, reason: `plan; results in ${resultTitle.slice(0, 60)}` }];
      const applied = [...(strength === 0 ? [] : recordMultipliers(entry.record, currency, outdated.get(entry.record.id) ?? null, query)), ...planMultiplier]
        .map(({ name, factor, reason, fullStrength }) => ({ name, factor: Number(scaled(factor, fullStrength ? 1 : strength).toFixed(4)), ...(reason ? { reason } : {}) }));
      const multiplier = applied.reduce((product, item) => product * item.factor, 1);
      const reasons = applied.filter((item) => item.reason).map((item) => item.reason);
      return { ...entry, index, base: entry.fused, fused: entry.fused * multiplier, currency: { multiplier: Number(multiplier.toFixed(4)), applied, reasons } };
    })
    .sort((left, right) => (right.fused - left.fused) || (left.index - right.index));
}

// The pool plus the heads of its superseded records. Fusion may have ranked a
// head below the pool's edge; with --historical a superseded record is only
// useful beside the record that replaced it. `byId` maps every fused record id
// to its entry. Walks chains, bounded by the number of fused records.
export function poolWithHeads(pool, byId) {
  const seen = new Set(pool.map((entry) => entry.record.id));
  const extended = [...pool];
  for (let at = 0; at < extended.length; at += 1) {
    for (const headId of Array.isArray(extended[at].record.superseded_by) ? extended[at].record.superseded_by : []) {
      if (seen.has(headId) || !byId.has(headId)) continue;
      seen.add(headId);
      extended.push(byId.get(headId));
    }
  }
  return extended;
}

// Chain heads first. A superseded record is dropped when its head is also in
// `entries` unless `keepSuperseded` is true (--historical), in which case both
// stay and the head is placed ahead of the record it replaced. A record is
// placed once, so a cyclic chain cannot loop.
export function chainHeadsFirst(entries, { keepSuperseded = false } = {}) {
  const byId = new Map(entries.map((entry) => [entry.record.id, entry]));
  const placed = new Set();
  const ordered = [];

  function place(entry, visiting) {
    const id = entry.record.id;
    if (placed.has(id) || visiting.has(id)) return;
    visiting.add(id);
    const heads = (Array.isArray(entry.record.superseded_by) ? entry.record.superseded_by : []).filter((headId) => byId.has(headId));
    if (!keepSuperseded && heads.length > 0) {
      placed.add(id);
      return;
    }
    for (const headId of heads) place(byId.get(headId), visiting);
    placed.add(id);
    ordered.push(entry);
  }

  for (const entry of entries) place(entry, new Set());
  return ordered;
}
