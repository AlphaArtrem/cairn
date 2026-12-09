// Loads what the session card needs: current stage and handoff plus the
// accepted traps and decisions in the boot's own priority order
// (projections.mjs rankBootRecords: traps by severity, decisions by recency).
import { coverageFragment, coverageNote } from './human-docs.mjs';
import { countPossiblyStale, loadValidatedLedger, memoryCoverage } from './operations.mjs';
import { projectionEligibleRecords } from './search.mjs';
import { rankBootRecords } from './projections.mjs';
import { summarizeCurrent } from './stage-handoff.mjs';

function items(groups, titlePrefix, type) {
  const group = groups.find((entry) => entry.title.startsWith(titlePrefix));
  return (group?.records ?? []).filter((record) => record.type === type).map((record) => ({
    title: record.subject && record.statement ? `${record.subject}: ${record.statement}` : (record.statement || record.subject || record.id),
    decisionTitle: record.subject || record.statement || record.id,
    created_at: record.created_at,
  }));
}

// One line per trusted section that is stale because of change rows, derived
// from the accepted change-row records (`trusted.row_day`), so the boot reads
// no doc. The identity is the heading without its "verified ..." stamp.
export function staleLiveStateNotes(records) {
  const sections = new Map();
  for (const { trusted } of records) {
    if (!trusted?.row_day) continue;
    const key = JSON.stringify([trusted.doc, trusted.heading, trusted.stamp]);
    const seen = sections.get(key);
    if (!seen) sections.set(key, { trusted, newest: trusted.row_day });
    else if (trusted.row_day > seen.newest) seen.newest = trusted.row_day;
  }
  return [...sections.values()].map(({ trusted, newest }) => {
    const identity = trusted.heading.replace(/[\s—–:|,(-]*verified\b.*$/i, '').trim() || trusted.heading;
    return `Live-state section "${identity}" in ${trusted.doc} is stale since ${newest} (stamp ${trusted.verified_at.slice(0, 10)}): change rows after the stamp are served as current; re-verify.`;
  });
}

// Accepted traps in boot priority order, as { title, created_at }.
function rankedTraps(records) {
  const { groups } = rankBootRecords(projectionEligibleRecords(records, { includeCandidates: false }));
  return items(groups, 'Traps', 'trap');
}

// What a subagent card needs and nothing else: stage, traps and the loaded
// records (for its attempts part). No doc coverage, decisions, live-state
// notes or staleness count: the card never shows them and they cost ~0.5 s.
export async function loadSubagentInputs(root) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;
  return {
    ok: true,
    records: ledger.records,
    stage: summarizeCurrent(ledger.records, 'state'),
    traps: rankedTraps(ledger.records).map(({ title, created_at }) => ({ title, created_at })),
  };
}

export async function loadBootCardInputs(root, { includeCoverage = true } = {}) {
  const ledger = await loadValidatedLedger(root);
  if (!ledger.ok) return ledger;
  const eligible = projectionEligibleRecords(ledger.records, { includeCandidates: false });
  const { groups } = rankBootRecords(eligible);
  const traps = items(groups, 'Traps', 'trap');
  const decisions = items(groups, 'Recent Decisions', 'decision')
    .map((item) => ({ title: item.decisionTitle, created_at: item.created_at }))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const coverage = includeCoverage ? await memoryCoverage(root) : null;
  return {
    ok: true,
    // The validated ledger, so the hook's attempts card does not load it again.
    records: ledger.records,
    stage: summarizeCurrent(ledger.records, 'state'),
    handoff: summarizeCurrent(ledger.records, 'handoff'),
    traps: traps.map(({ title, created_at }) => ({ title, created_at })),
    decisions,
    coverage,
    coverageNote: coverage ? coverageNote(coverage) : null,
    coverageFragment: coverage ? coverageFragment(coverage) : null,
    coverageIncomplete: Boolean(coverage && (coverage.missing.length + coverage.changed.length + coverage.incomplete.length > 0)),
    liveStateNotes: staleLiveStateNotes(eligible),
    possiblyStale: countPossiblyStale(ledger.records),
    counts: { traps: traps.length, decisions: decisions.length },
  };
}
