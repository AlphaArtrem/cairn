// Phase 30: stale-value reconciliation, complete dispute detection, briefing
// recency that does not saturate, and an extraction gate for statements that
// claim more than they cite.
//
// Four defects from the third independent verification of the pilot:
//
//   D1 a document edited so a value moved to a DIFFERENT line left the old
//      accepted fact's own citation verbatim, so freshness called it fresh and
//      memory served a superseded number as current with nothing marking it;
//   D2 the accepted-vs-accepted dispute detector skipped every subject term
//      that named more than 1% of accepted memory, so the pair it was built
//      for disappeared from `doctor` as the project accumulated records about
//      that subject;
//   D3 the briefing's recency signal took the importer's `observed_at`, which
//      is the same day for every fact of one run, so 140 candidates tied and
//      the order fell through to a 0-5 integer;
//   D4 extraction kept facts whose quote was genuine and whose statement added
//      a number, a date, or a scope the cited lines do not carry.
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject, readMemoryCorpus } from '../lib/memory/store.mjs';
import { checkFreshness } from '../lib/memory/freshness.mjs';
import { searchMemory } from '../lib/memory/operations.mjs';
import {
  bootRecencyDay,
  explainBootSelection,
  findDisputedFacts,
  findDocContradictions,
  isConcludedWork,
  memoryDoctorReport,
  rankBootRecords,
  recordLine,
  renderBootExplain,
} from '../lib/memory/projections.mjs';
import { runReconcile } from '../lib/memory/reconcile.mjs';
import { claimTerms, codeTerms, unsupportedClaimTerms } from '../lib/memory/value-claims.mjs';
import { UNSUPPORTED_STATEMENT, verifyExtractedFact } from '../lib/memory/doc-extract-ai.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const T0 = '2026-09-01T10:00:00Z';
const DAY = (day) => `2026-09-${String(day).padStart(2, '0')}T10:00:00Z`;

function accepted(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'invariant',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:1', quote: 'cited text', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

function candidate(id, overrides = {}) {
  const record = accepted(id, overrides);
  return {
    ...record,
    status: 'candidate',
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    created_by: 'importer',
  };
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

async function fixtureProject({ records = [], inbox = [], coverage = null, files = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p30-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify({ version: 1 }), 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  if (coverage) {
    await writeFile(join(root, '.mnema', 'doc-coverage.json'),
      `${JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: coverage }, null, 2)}\n`, 'utf8');
  }
  return root;
}

function coverageEntry(factIds, { sha = 'sha256:current' } = {}) {
  return {
    sha256: sha,
    lines: 40,
    rules: { facts: factIds.length },
    ai: { state: 'complete', sections_total: 1, sections_done: [], facts: factIds.length, dropped: 0, malformed: 0, calls: 1 },
    fact_ids: factIds,
    complete: true,
    updated_at: DAY(22),
  };
}

// ---------------------------------------------------------------------------
// D1: the reproduction — a value that moved to a different line
//
// The pilot's shape, in eight lines of document. `docs/runbook.md` states the
// startup floor in a settings table at the top and repeats the old number in a
// dated change note further down. The change note is what the accepted fact
// quotes, and it is still there word for word: the number moved in the TABLE.

const RUNBOOK_BEFORE = [
  '# Runbook',
  '',
  '| setting | value |',
  '| --- | --- |',
  '| startup floor | The launcher refuses to start below `sum(seeds) + reserve` = **4.75 SOL**. |',
  '',
  '## Change log',
  '',
  '- 2026-09-10: after the change the startup floor = **4.75 SOL** of seeds plus reserve.',
  '',
].join('\n');

// One edit, on line 5 only: the floor is now 4.45. Line 9 is untouched, so the
// accepted fact's quote still verifies exactly where it always did.
const RUNBOOK_AFTER = RUNBOOK_BEFORE.replace(
  '| startup floor | The launcher refuses to start below `sum(seeds) + reserve` = **4.75 SOL**. |',
  '| startup floor | The launcher refuses to start below `sum(seeds) + reserve` = **4.45 SOL**. |',
);

const STALE_FLOOR = accepted('mem_floor_old', {
  subject: 'startup floor',
  statement: 'The launcher refuses to start below sum(seeds) + reserve = 4.75 SOL.',
  valid_from: DAY(10),
  created_at: DAY(10),
  evidence: [{
    kind: 'file',
    ref: 'docs/runbook.md:9',
    quote: 'after the change the startup floor = **4.75 SOL** of seeds plus reserve',
    observed_at: DAY(10),
  }],
});

// What the re-import of the edited document produces, in the same run.
const FRESH_FLOOR = candidate('mem_floor_new', {
  subject: 'startup floor',
  statement: 'The launcher refuses to start below sum(seeds) + reserve = 4.45 SOL.',
  valid_from: DAY(22),
  created_at: DAY(22),
  evidence: [{
    kind: 'file',
    ref: 'docs/runbook.md:5',
    quote: 'The launcher refuses to start below `sum(seeds) + reserve` = **4.45 SOL**.',
    observed_at: DAY(22),
  }],
});

test('D1: the record freshness calls fresh is the one its document contradicts', async () => {
  const root = await fixtureProject({
    records: [STALE_FLOOR],
    inbox: [FRESH_FLOOR],
    files: { 'docs/runbook.md': RUNBOOK_AFTER },
    coverage: { 'docs/runbook.md': coverageEntry(['mem_floor_new']) },
  });

  // Freshness is right and useless here: the cited lines did not move and say
  // exactly what they said. This is the assertion that makes the defect real
  // rather than a story about one project.
  const fresh = await checkFreshness(root, { dryRun: true });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.counts.changed + fresh.counts.gone, 0, 'the citation still verifies');

  const dry = await runReconcile(root, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.totals.findings, 1);
  const finding = dry.docs.find((doc) => doc.path === 'docs/runbook.md').findings[0];
  assert.equal(finding.record_id, 'mem_floor_old');
  assert.equal(finding.kind, 'value_contradicted');
  assert.match(finding.reason, /4\.75.*mem_floor_old.*4\.45.*mem_floor_new|4\.45.*4\.75/s);

  // A dry run writes nothing at all.
  const beforeLedger = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');

  const run = await runReconcile(root);
  assert.equal(run.ok, true);
  assert.equal(run.totals.superseded, 1, 'the old value is superseded, not left beside the new one');

  const afterLedger = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  assert.notEqual(afterLedger, beforeLedger);

  const corpus = await readMemoryCorpus(root);
  const target = corpus.records.find((record) => record.id === 'mem_floor_old');
  assert.equal(target.status, 'superseded');
  assert.ok(target.superseded_by.length === 1);

  // The tombstone is auditable: reviewer auto, and it cites the old evidence
  // and the new line both.
  const tombstone = corpus.records.find((record) => record.id === target.superseded_by[0]);
  assert.equal(tombstone.status, 'retired');
  assert.equal(tombstone.review.reviewed_by, 'auto');
  assert.deepEqual(tombstone.supersedes, ['mem_floor_old']);
  const refs = tombstone.evidence.map((entry) => entry.ref);
  assert.ok(refs.includes('docs/runbook.md:9'), 'the old evidence');
  assert.ok(refs.includes('docs/runbook.md:5'), 'the new evidence');
  assert.match(tombstone.statement, /mem_floor_new/);

  // And the superseded value is gone from what an agent is served.
  const search = await searchMemory(root, 'startup floor', {});
  assert.equal(search.records.some((record) => record.id === 'mem_floor_old'), false);

  // Running it again finds nothing new and writes nothing.
  const again = await runReconcile(root);
  assert.equal(again.totals.findings, 0);
});

test('D1: a record a human reviewed is labelled, never retired by a machine', async () => {
  const humanReviewed = {
    ...STALE_FLOOR,
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: DAY(10) },
  };
  const root = await fixtureProject({
    records: [humanReviewed],
    inbox: [FRESH_FLOOR],
    files: { 'docs/runbook.md': RUNBOOK_AFTER },
    coverage: { 'docs/runbook.md': coverageEntry(['mem_floor_new']) },
  });

  const run = await runReconcile(root);
  assert.equal(run.ok, true);
  assert.equal(run.totals.superseded, 0);
  assert.equal(run.totals.retired, 0);
  assert.equal(run.totals.disputed, 1);

  const corpus = await readMemoryCorpus(root);
  assert.equal(corpus.records.find((record) => record.id === 'mem_floor_old').status, 'accepted');

  // The label reaches every read path, through the Phase 24 pending
  // correction: the record is still there, and nobody reads it as settled.
  const doctor = memoryDoctorReport(corpus.records);
  assert.equal(doctor.contradicted_by_doc.length, 1);
  assert.equal(doctor.contradicted_by_doc[0].record.id, 'mem_floor_old');

  const search = await searchMemory(root, 'startup floor', {});
  const line = search.records.filter((record) => record.id === 'mem_floor_old').map(recordLine).join('\n');
  assert.match(line, /PENDING CORRECTION/);
  assert.match(line, /supersedes it|states something else about the same subject/);
});

test('D1: a quote the document no longer holds anywhere retires the record', async () => {
  const removed = accepted('mem_removed', {
    subject: 'old procedure',
    statement: 'The nightly job is started by hand after the export finishes.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:9', quote: 'started by hand after the export finishes', observed_at: T0 }],
  });
  const root = await fixtureProject({
    records: [removed],
    files: { 'docs/runbook.md': RUNBOOK_AFTER },
    coverage: { 'docs/runbook.md': coverageEntry([]) },
  });

  const run = await runReconcile(root);
  assert.equal(run.totals.retired, 1);
  const corpus = await readMemoryCorpus(root);
  assert.equal(corpus.records.find((record) => record.id === 'mem_removed').status, 'superseded');
});

test('D1: a quote that only MOVED is not a quote that is gone', async () => {
  const moved = accepted('mem_moved', {
    subject: 'startup floor note',
    statement: 'The change note records the old floor.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:3', quote: 'after the change the startup floor', observed_at: T0 }],
  });
  const root = await fixtureProject({
    records: [moved],
    files: { 'docs/runbook.md': RUNBOOK_AFTER },
    coverage: { 'docs/runbook.md': coverageEntry([]) },
  });
  const run = await runReconcile(root, { dryRun: true });
  assert.equal(run.totals.findings, 0);
});

test('D1: reconciliation only reads the documents whose content changed since the last run', async () => {
  const root = await fixtureProject({
    records: [STALE_FLOOR],
    inbox: [FRESH_FLOOR],
    files: { 'docs/runbook.md': RUNBOOK_AFTER },
    coverage: { 'docs/runbook.md': coverageEntry(['mem_floor_new']) },
  });
  await runReconcile(root);
  const coverage = JSON.parse(await readFile(join(root, '.mnema', 'doc-coverage.json'), 'utf8'));
  assert.equal(coverage.docs['docs/runbook.md'].reconciled.sha256, 'sha256:current');

  // Unchanged content, so the next run has nothing to do; naming the doc
  // explicitly checks it anyway.
  const skipped = await runReconcile(root, { dryRun: true });
  assert.equal(skipped.totals.docs, 0);
  const forced = await runReconcile(root, { paths: ['docs/runbook.md'], dryRun: true });
  assert.equal(forced.totals.docs, 1);
});

// Phase 33 narrowed this check: a fact the document itself DATES (a change-log
// row, a dated section) is no longer disputed by a later dated line, because it
// now carries that day as its `as_of` and is served with it (era.mjs). What
// remains, and is what this asserts, is the case the check was built for: a
// fact that claims the present with no era of its own, and a later dated line
// about the same configuration key. The dated-row half of the old fixture is
// asserted the other way round in memory-phase33-eras.test.mjs.
test('D1: the document dating a later line about the same setting labels a present-tense fact', async () => {
  const eraDoc = [
    '# Live settings',
    '',
    '| key | value |',
    '| --- | --- |',
    '| routes | `route.shares` a/b/c/d **1/0/0/0 since 2026-09-22T21:51:04Z** |',
    '',
    '## Notes',
    '',
    'Traffic is split a third each across a/b/c (`route.shares`), unchanged since 2026-09-13.',
    '',
  ].join('\n');
  const oldShares = accepted('mem_shares_old', {
    type: 'decision',
    subject: 'route share split',
    statement: 'Traffic is now split a/b/c a third each (`route.shares`), unchanged since 2026-09-13.',
    evidence: [{
      kind: 'file',
      ref: 'docs/live.md:9',
      quote: 'Traffic is split a third each across a/b/c (`route.shares`), unchanged since 2026-09-13.',
      observed_at: DAY(20),
    }],
  });
  const root = await fixtureProject({
    records: [oldShares],
    files: { 'docs/live.md': eraDoc },
    coverage: { 'docs/live.md': coverageEntry([]) },
  });
  const run = await runReconcile(root, { dryRun: true });
  assert.equal(run.totals.findings, 1);
  const finding = run.docs[0].findings[0];
  assert.equal(finding.kind, 'doc_moved_on');
  assert.equal(finding.action, 'dispute', 'a later dated line is a reason to look, not to retire');
  assert.match(finding.reason, /route\.shares/);
  assert.match(finding.reason, /2026-09-22/);

  // Only what the record writes as code counts as a key. A venue name in
  // prose, or a neighbouring document, is not a setting, and a document
  // mentions those on every other line.
  const prose = accepted('mem_venue_old', {
    type: 'decision',
    subject: 'venue choice',
    statement: 'Entries now go to route.shares style venues at broker.example only, per traps.md, unchanged since 2026-09-13.',
    evidence: [{ kind: 'file', ref: 'docs/live.md:9', quote: 'Traffic is split a third each across a/b/c', observed_at: DAY(20) }],
  });
  const quiet = await fixtureProject({
    records: [prose],
    files: { 'docs/live.md': eraDoc },
    coverage: { 'docs/live.md': coverageEntry([]) },
  });
  assert.equal((await runReconcile(quiet, { dryRun: true })).totals.findings, 0);
});

// ---------------------------------------------------------------------------
// D2: every qualifying pair, however much memory the project has

// The pilot's pair, in this workspace's vocabulary: one accepted record says
// the batch size is 0.02, another says 0.30, and both are current.
const TICKET_OLD = accepted('mem_batch_old', {
  type: 'decision',
  subject: 'collector alpha live configuration',
  statement: 'Collector alpha is live with follow-on reads only and a 0.02 batch size since 2026-09-06.',
  valid_from: DAY(6),
});
const TICKET_NEW = accepted('mem_batch_new', {
  subject: 'collector alpha strategy configuration',
  statement: 'Collector alpha v5 configuration: 0.30 batch size, 0.30 per-host, 0.90 host cap, follow-on reads only.',
  valid_from: DAY(20),
});

test('D2: the pair survives a project accumulating records about that subject', () => {
  const pairOnly = findDisputedFacts([TICKET_OLD, TICKET_NEW]);
  assert.equal(pairOnly.length, 1, 'the pair on its own');

  // Twenty-five more accepted records name "collector alpha" in their
  // subjects - the shape a doc re-import produces - and nothing else about
  // them is disputed. Under the Phase 28 ceiling (1% of accepted memory) the
  // term stopped being distinctive and the whole subject went dark.
  const crowd = Array.from({ length: 25 }, (_, index) => accepted(`mem_alpha_note_${index}`, {
    subject: `collector alpha note ${index}`,
    statement: `Collector alpha note ${index}: the run finished in ${index + 3} minutes.`,
  }));
  const withCrowd = findDisputedFacts([TICKET_OLD, TICKET_NEW, ...crowd]);
  assert.ok(withCrowd.some((dispute) => dispute.records.map((record) => record.id).sort().join() === 'mem_batch_new,mem_batch_old'),
    'the money pair is still reported when memory holds 27 records about this subject');

  // And it stays reported as the ledger keeps growing around it.
  const padding = Array.from({ length: 300 }, (_, index) => accepted(`mem_pad_${index}`, {
    subject: `unrelated subject ${index}`,
    statement: `An unrelated measurement of ${index} milliseconds.`,
  }));
  const withPadding = findDisputedFacts([TICKET_OLD, TICKET_NEW, ...crowd, ...padding]);
  assert.ok(withPadding.some((dispute) => dispute.records.map((record) => record.id).sort().join() === 'mem_batch_new,mem_batch_old'));
});

test('D2: the report is complete, ordered by record id, and independent of scan order', () => {
  const second = [
    accepted('mem_zeta_a', { subject: 'zeta queue depth spill', statement: 'The zeta queue holds 40 jobs before it spills.' }),
    accepted('mem_zeta_b', { subject: 'zeta queue limit spill', statement: 'The zeta queue holds 12 jobs before it spills.' }),
  ];
  const all = [TICKET_OLD, TICKET_NEW, ...second];
  const forward = findDisputedFacts(all);
  const reversed = findDisputedFacts([...all].reverse());
  assert.equal(forward.length, 2, 'both pairs, not the first one found');
  assert.deepEqual(forward.map((dispute) => dispute.detail), reversed.map((dispute) => dispute.detail),
    'the same list whichever order the records were scanned in');
  assert.deepEqual(
    forward.map((dispute) => dispute.records.map((record) => record.id)),
    [['mem_batch_new', 'mem_batch_old'], ['mem_zeta_a', 'mem_zeta_b']],
    'ordered by record id, smaller first',
  );
});

test('D2: two subjects that lead with different things are not one subject', () => {
  // Measured on the pilot's real store: without this, one wallet's replay
  // result disputed another wallet's, and one wallet's floor disputed a third
  // wallet's, on four shared subject words apiece.
  // It reads the lead word only, so it catches the naming convention the
  // pilot's documents use - the thing first, then what is said about it.
  const first = accepted('mem_host_a', { subject: 'alpha host wallet strategy', statement: 'Alpha uses a 0.09 batch size, cap 0.68, floor 0.5; follow-on reads only.' });
  const second = accepted('mem_host_b', { subject: 'beta host wallet strategy', statement: 'Beta uses a 0.30 batch size, cap 0.90, floor 0.75; follow-on reads only.' });
  assert.deepEqual(findDisputedFacts([first, second]), []);
  // The same two claims about ONE host are still a dispute.
  const sameHost = accepted('mem_host_a2', { subject: 'alpha host current strategy', statement: 'Alpha uses a 0.30 batch size, cap 0.90, floor 0.75; follow-on reads only.' });
  assert.equal(findDisputedFacts([first, sameHost]).length, 1);
});

test('D2: a quantity in minutes is not the same quantity as one with no unit', () => {
  // The pilot's shape: "rent residue of 0.013625 [units]" against "rent
  // refunds ~70 min after close", one label, two dimensions.
  const residue = accepted('mem_residue_move', { subject: 'rent residue transfer', statement: 'Move the rent residue of 0.013625 from the source accounts at a planned stop.' });
  const sweep = accepted('mem_residue_sweep', { subject: 'rent residue sweep', statement: 'Move the rent refunds (~70 min after close) from the source accounts at the next planned stop.' });
  assert.deepEqual(findDisputedFacts([residue, sweep]), []);
});

test('D2: the Phase 28 false-positive discipline is unchanged', () => {
  // Different units, different subjects, and a record describing the change
  // are all still quiet.
  const minutes = accepted('mem_sweep', { subject: 'collector alpha sweep', statement: 'The collector alpha sweep runs 70 minutes after close.' });
  const litres = accepted('mem_residue', { subject: 'collector alpha residue', statement: 'Collector alpha leaves a residue of 0.013625 units at each stop.' });
  assert.deepEqual(findDisputedFacts([minutes, litres]), []);

  const change = accepted('mem_batch_change', {
    type: 'decision',
    subject: 'collector alpha promotion',
    statement: 'Collector alpha batch size was promoted from 0.02 to 0.30 and the host cap from 0.2 to 0.90.',
  });
  assert.equal(findDisputedFacts([TICKET_OLD, TICKET_NEW, change])
    .some((dispute) => dispute.records.some((record) => record.id === 'mem_batch_change')), false);
});

// ---------------------------------------------------------------------------
// D3: a recency signal that discriminates

test('D3: the day a fact is about is its own, not the day the importer read the file', () => {
  const imported = accepted('mem_imported', {
    statement: 'The ceiling is 2.0 book-wide and resets at 00:00Z.',
    valid_from: DAY(5),
    created_at: DAY(5),
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:4', quote: 'the ceiling is 2.0', observed_at: DAY(22) }],
  });
  assert.equal(bootRecencyDay(imported, new Date(DAY(23))), '2026-09-05',
    'the import timestamp is not what the fact is about');

  const dated = accepted('mem_dated', {
    statement: 'The ceiling was raised to 2.0 on 2026-09-19.',
    valid_from: DAY(5),
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:4', quote: 'raised on 2026-09-19', observed_at: DAY(22) }],
  });
  assert.equal(bootRecencyDay(dated, new Date(DAY(23))), '2026-09-19');
});

test('D3: finished work does not lead "what is live now", and the reason is visible', () => {
  const closed = accepted('mem_study', {
    type: 'decision',
    subject: 'host ranking study',
    statement: 'Ranking has been predicted from the first read since 2026-09-01; verdict: yes (AUC 0.786); the study closed 2026-09-06 in favour of one host.',
    valid_from: DAY(6),
  });
  const live = accepted('mem_ceiling', {
    type: 'invariant',
    subject: 'daily ceiling',
    statement: 'dailyCeiling is currently 2.0, book-wide, and resets at 00:00Z.',
    valid_from: DAY(6),
  });
  assert.equal(isConcludedWork(closed), true);
  assert.equal(isConcludedWork(live), false);

  const { groups } = rankBootRecords([closed, live], { now: new Date(DAY(23)) });
  const current = groups.find((group) => group.title.startsWith('Current State'));
  assert.deepEqual(current.records.map((record) => record.id), ['mem_ceiling', 'mem_study'],
    'the live setting is briefed before the study that closed on the same day');

  const explain = renderBootExplain(explainBootSelection([closed, live], { budget: 4000, now: new Date(DAY(23)) }));
  assert.match(explain, /concluded work/);
  assert.match(explain, /document evidence|newest fact from its document/);
});

test('D3: between two facts of one document, the one the document has moved past ranks lower', () => {
  const older = accepted('mem_route_old', {
    subject: 'route shares',
    statement: 'Traffic is split a/b/c a third each since 2026-09-19.',
    evidence: [{ kind: 'file', ref: 'docs/live.md:40', quote: 'a third each since 2026-09-19', observed_at: DAY(22) }],
  });
  const newer = accepted('mem_route_new', {
    subject: 'route shares',
    statement: 'Traffic is currently all on route a since 2026-09-22.',
    evidence: [{ kind: 'file', ref: 'docs/live.md:5', quote: 'all on route a since 2026-09-22', observed_at: DAY(22) }],
  });
  const { groups } = rankBootRecords([older, newer], { now: new Date(DAY(23)) });
  const current = groups.find((group) => group.title.startsWith('Current State'));
  assert.deepEqual(current.records.map((record) => record.id), ['mem_route_new', 'mem_route_old']);
});

// ---------------------------------------------------------------------------
// D4: a statement may not claim more than the lines it cites

test('D4: claim terms are the numbers and dates of a statement, and code terms are what it writes as code', () => {
  const terms = claimTerms('Set `maxRetries` to 5 with --strict on 2026-09-19, once at 18:41:12Z.');
  assert.deepEqual(terms.numbers, ['5'], 'the clock time is not a quantity');
  assert.deepEqual(terms.dates, ['2026-09-19']);
  // Identifiers are not gated (they name the section as often as they claim
  // anything), but reconciliation needs the ones written as code.
  const code = codeTerms('Set `route.shares` with --strict and DATABASE_URL, not pump at broker.example.');
  assert.ok(code.includes('route.shares'));
  assert.ok(code.includes('--strict'));
  assert.ok(code.includes('database_url'));
  assert.equal(code.includes('broker.example'), false, 'a dotted word in prose is a name, not a setting');
});

test('D4: a number the cited lines do not state is unsupported; equivalent spellings are not', () => {
  const span = 'Setting it again charges the fee twice on curves and invents one outright on the pool.';
  assert.deepEqual(unsupportedClaimTerms('Setting it again charges the fee twice.', span), []);
  // The pilot's own shape: a real quote with an invented count and timestamp.
  assert.deepEqual(unsupportedClaimTerms('All 8 active hosts were zeroed at 2026-08-18T18:41:12Z when the fee is charged twice.', span),
    ['2026-08-18', '8']);

  // The same number written differently is the same claim.
  assert.deepEqual(unsupportedClaimTerms('The batch is 0.30 of the host cap.', 'the batch is 0.3 of the host cap'), []);
  assert.deepEqual(unsupportedClaimTerms('The limit is 170000 rows.', 'the limit is 170,000 rows'), []);
  // A spelled-out quantity in the source covers a small integer in the claim.
  assert.deepEqual(unsupportedClaimTerms('Traffic is split across 3 routes.', 'traffic is split across three routes'), []);
});

test('D4: extraction drops a faithful quote under an unfaithful statement, and counts it', () => {
  const lines = [
    'Fees are charged in the fill price where the venue charges them.',
    'Setting it again charges the fee twice on curves.',
  ];
  const chunk = { start: 1, end: 2 };
  const faithful = verifyExtractedFact({
    type: 'trap',
    subject: 'double fee',
    statement: 'Setting it again charges the fee twice on curves.',
    start: 2,
    end: 2,
    quote: 'Setting it again charges the fee twice on curves.',
    tags: [],
  }, lines, chunk);
  assert.ok(faithful.fact, 'a statement its lines support is kept');

  const overreaching = verifyExtractedFact({
    type: 'trap',
    subject: 'double fee',
    statement: 'Setting it again charges the fee twice on curves (pool 0.0125, curve 0.012337).',
    start: 2,
    end: 2,
    quote: 'Setting it again charges the fee twice on curves.',
    tags: [],
  }, lines, chunk);
  assert.equal(overreaching.fact, undefined);
  assert.equal(overreaching.dropped, UNSUPPORTED_STATEMENT);
  assert.deepEqual(overreaching.terms, ['0.012337', '0.0125']);
});

// ---------------------------------------------------------------------------
// Doctor and the health report count what is outstanding

test('doctor counts accepted facts contradicted by their own source document', async () => {
  const root = await fixtureProject({
    records: [{ ...STALE_FLOOR, review: { state: 'reviewed', reviewed_by: 'agent', reviewed_at: DAY(10) } }],
    inbox: [FRESH_FLOOR],
    files: { 'docs/runbook.md': RUNBOOK_AFTER },
    coverage: { 'docs/runbook.md': coverageEntry(['mem_floor_new']) },
  });
  await runReconcile(root);
  const corpus = await readMemoryCorpus(root);
  const found = findDocContradictions(corpus.records);
  assert.equal(found.length, 1);
  assert.equal(found[0].record.id, 'mem_floor_old');
  assert.match(found[0].candidate.tags.join(','), /doc-reconciled/);
});
