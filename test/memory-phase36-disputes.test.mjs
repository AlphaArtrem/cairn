// Phase 36.4: a dispute needs the same focus, and history never disputes.
//
// A pilot's nine detected disputes between accepted records were all false:
// two dated reads of one metric on different days, a crash-loop rule against a
// table of bucket values, and the two halves of one rule split across adjacent
// lines. Phase 33 skipped pairs from different stored eras and required a
// shared focus, but a record with no stored era, a record whose only date is
// in a quote, and records from adjacent lines still produced false disputes.
// See website/docs/project-memory/design/adoption-and-ranking.md, Ranking.
//
// Hermetic: pure functions over in-memory records, no files, no network, no
// model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findDisputedFacts, memoryDoctorReport } from '../lib/memory/projections.mjs';
import { adjacentCitations, citedRanges, disputeFocus } from '../lib/memory/dispute-gate.mjs';
import { isDatedRead } from '../lib/memory/era.mjs';
import { subjectTerms } from '../lib/memory/value-claims.mjs';

const T0 = '2026-09-01T10:00:00Z';

function accepted(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'result',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/notes.md:1', quote: 'cited text', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

const file = (ref) => [{ kind: 'file', ref, quote: 'cited text', observed_at: T0 }];

// Run the detector and keep the counters it reports.
function scan(records) {
  const stats = {};
  const disputes = findDisputedFacts(records, stats);
  return { disputes, skipped: stats.skipped };
}

const pairIds = (disputes) => disputes.map((dispute) => dispute.records.map((record) => record.id).sort());

// (a) Two dated reads of one metric. Both name the same setting key, so only
// the dates stand between them and a dispute; neither stores an `as_of`.
const DEPTH_EARLY = accepted('mem_depth_early', {
  subject: 'queue depth',
  statement: 'Queue depth read 2026-01-05: 120 (`queue.depth`).',
  evidence: file('docs/reads.md:3'),
});
const DEPTH_LATE = accepted('mem_depth_late', {
  subject: 'queue depth',
  statement: 'Queue depth read 2026-01-09: 340 (`queue.depth`).',
  evidence: file('docs/reads.md:40'),
});

test('a: two dated reads of one metric are not a dispute, with or without an as_of', () => {
  assert.equal(DEPTH_EARLY.as_of, undefined);
  const { disputes, skipped } = scan([DEPTH_EARLY, DEPTH_LATE]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.dated_reads, 1);

  // A read that only the quote dates counts too.
  const quoted = accepted('mem_depth_quoted', {
    subject: 'queue depth',
    statement: 'The queue depth is 340 (`queue.depth`).',
    evidence: [{ kind: 'file', ref: 'docs/reads.md:50', quote: 'sampled 2026-01-09: depth 340', observed_at: T0 }],
  });
  assert.equal(isDatedRead(quoted), true);
  assert.deepEqual(scan([DEPTH_EARLY, quoted]).disputes, []);

  // One dated read beside a current undated value is a different question
  // (the era rules above answer it), not "two reads".
  assert.equal(isDatedRead(accepted('mem_undated', { statement: 'The queue depth is 340.' })), false);
});

// (b) A rule about a failure mode against a table of values: they share number
// words and two subject words, and nothing else.
const RESTART_RULE = accepted('mem_restart_rule', {
  subject: 'worker restart policy',
  statement: 'Restart loop rule: a worker that restarts 3 times in 10 minutes is parked.',
  evidence: file('docs/ops.md:8'),
});
const BUCKET_SIZES = accepted('mem_bucket_sizes', {
  subject: 'worker restart sizes',
  statement: 'Restart loop buckets: worker sizes are 3 small, 10 large.',
  evidence: file('docs/ops.md:30'),
});

test('b: a rule and a table of values that share number words are not a dispute', () => {
  const { disputes, skipped } = scan([RESTART_RULE, BUCKET_SIZES]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.no_focus, 1, 'two shared subject words are not enough without a section');
});

// (c) Two halves of one rule, from adjacent lines of one section.
const DRAIN_WAIT = accepted('mem_drain_wait', {
  subject: 'drain queue wait before restart',
  section: 'Restart procedure',
  statement: 'Drain the queue before restart; wait 30 s.',
  evidence: file('docs/ops.md:12'),
});
const DRAIN_WITHIN = accepted('mem_drain_within', {
  subject: 'drain queue restart window',
  section: 'Restart procedure',
  statement: 'Drain the queue, then restart within 60 s.',
  evidence: file('docs/ops.md:13'),
});

test('c: two records from adjacent lines of one section are one statement, not a dispute', () => {
  const { disputes, skipped } = scan([DRAIN_WAIT, DRAIN_WITHIN]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.adjacent, 1);

  // The same pair far apart in the same section is two statements: the control
  // that shows adjacency, not the wording, silenced it.
  const far = { ...DRAIN_WITHIN, evidence: file('docs/ops.md:40') };
  assert.equal(scan([DRAIN_WAIT, far]).disputes.length, 1);
  // Two lines apart still reads as one statement; three does not.
  assert.deepEqual(scan([DRAIN_WAIT, { ...DRAIN_WITHIN, evidence: file('docs/ops.md:14') }]).disputes, []);
  assert.equal(scan([DRAIN_WAIT, { ...DRAIN_WITHIN, evidence: file('docs/ops.md:15') }]).disputes.length, 1);
  // Overlapping ranges and another document.
  assert.deepEqual(scan([DRAIN_WAIT, { ...DRAIN_WITHIN, evidence: file('docs/ops.md:10-12') }]).disputes, []);
  assert.equal(scan([DRAIN_WAIT, { ...DRAIN_WITHIN, evidence: file('docs/other.md:13') }]).disputes.length, 1);
});

test('adjacency is read from the cited ranges and the section, never guessed', () => {
  assert.deepEqual(citedRanges(accepted('mem_r', { evidence: [...file('docs/a.md:4-6'), { kind: 'commit', ref: 'abc123def456', quote: 'x', observed_at: T0 }, ...file('scripts/run.sh')] })),
    [{ path: 'docs/a.md', start: 4, end: 6 }]);
  const one = accepted('mem_one', { section: 'Limits', evidence: file('docs/a.md:4') });
  const two = accepted('mem_two', { section: 'Limits', evidence: file('docs/a.md:5') });
  assert.equal(adjacentCitations(one, two), true);
  assert.equal(adjacentCitations(one, { ...two, section: 'Other' }), false);
  // No section: nothing says where the section ends, so lines alone never decide.
  assert.equal(adjacentCitations({ ...one, section: undefined }, { ...two, section: undefined }), false);
});

test('a commit-only record is history and never disputes a current record', () => {
  const commit = accepted('mem_cap_commit', {
    subject: 'cap on open jobs',
    statement: 'The `max_open_jobs` limit is 40',
    evidence: [{ kind: 'commit', ref: 'abc123def456', quote: 'raise max_open_jobs to 40', observed_at: '2026-02-01T08:00:00Z' }],
  });
  const current = accepted('mem_cap_now', {
    subject: 'cap for open jobs',
    statement: 'The `max_open_jobs` limit is 48',
    evidence: file('docs/limits.md:9'),
  });
  const { disputes, skipped } = scan([commit, current]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.era, 1);
});

test('a dated quoted row is an era fact and never disputes a current record', () => {
  const row = accepted('mem_pool_row', {
    subject: 'worker pool sizing',
    statement: 'Worker pool size went from 8 to 12 (`pool.size`)',
    evidence: [{ kind: 'file', ref: 'docs/log.md:4', quote: '| 2026-01-05 | APPLIED | pool 8 -> 12 |', observed_at: T0 }],
  });
  const current = accepted('mem_pool_now', {
    subject: 'worker pool size',
    statement: 'Worker pool size is 16 (`pool.size`)',
    evidence: file('docs/state.md:7'),
  });
  assert.equal(row.as_of, undefined);
  const { disputes, skipped } = scan([row, current]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.era, 1);
});

test('an archive chunk is never a side of a dispute', () => {
  const chunk = accepted('mem_archive_aaaaaaaaaaaa', {
    kind: 'archive',
    subject: 'cap on open jobs',
    statement: 'The `max_open_jobs` limit was 40 in the old report.',
  });
  const current = accepted('mem_cap_now', {
    subject: 'cap for open jobs',
    statement: 'The `max_open_jobs` limit is 48',
    evidence: file('docs/limits.md:9'),
  });
  const { disputes, skipped } = scan([chunk, current]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.archive, 1);
  // Without the marker the same two records dispute: the marker is the reason.
  assert.equal(scan([{ ...chunk, kind: undefined }, current]).disputes.length, 1);
});

test('a trusted fact beside an outdated one is precedence, not a dispute', () => {
  const trusted = accepted('mem_cap_trusted', {
    subject: 'cap on open jobs',
    statement: 'The `max_open_jobs` limit is 48',
    trusted: { doc: 'docs/state.md', heading: 'Service limits', stamp: 'verified 2026-10-01 against cfg a1b2c3d', verified_at: '2026-10-01' },
    evidence: file('docs/state.md:3'),
  });
  const outdated = accepted('mem_cap_old', {
    subject: 'cap for open jobs',
    as_of: '2026-01-05',
    statement: 'The `max_open_jobs` limit is 40',
    evidence: file('docs/old.md:3'),
  });
  const { disputes, skipped } = scan([trusted, outdated]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.trusted, 1);

  // Beside a current, undated record the trusted fact IS disputed: precedence
  // only covers a side that is no longer current.
  const rival = accepted('mem_cap_rival', {
    subject: 'cap for open jobs',
    statement: 'The `max_open_jobs` limit is 40',
    evidence: file('docs/other.md:3'),
  });
  assert.equal(scan([trusted, rival]).disputes.length, 1);
});

test('a "since" statement a newer one replaced is outdated, not a dispute', () => {
  const old = accepted('mem_roster_old', {
    subject: 'worker roster size',
    statement: 'Roster size: 29 workers since 2026-01-01 (`roster.size`).',
    evidence: file('docs/state.md:5'),
  });
  const next = accepted('mem_roster_new', {
    subject: 'worker roster count',
    statement: 'Roster size: 11 workers since 2026-02-01 (`roster.size`).',
    evidence: file('docs/state.md:20'),
  });
  const { disputes, skipped } = scan([old, next]);
  assert.deepEqual(disputes, []);
  assert.equal(skipped.since, 1);
});

test('real disputes are kept: a shared setting key, or one section and subject', () => {
  const forty = accepted('mem_jobs_40', {
    subject: 'cap on open jobs',
    statement: 'The `max_open_jobs` limit is 40',
    evidence: file('docs/limits.md:9'),
  });
  const fortyEight = accepted('mem_jobs_48', {
    subject: 'cap for open jobs',
    statement: 'The `max_open_jobs` limit is 48',
    evidence: file('docs/other.md:2'),
  });
  assert.deepEqual(pairIds(scan([forty, fortyEight]).disputes), [['mem_jobs_40', 'mem_jobs_48']]);

  const eight = accepted('mem_pool_8', {
    subject: 'worker pool size',
    section: 'Capacity',
    statement: 'Worker pool size is 8',
    evidence: file('docs/cap.md:5'),
  });
  const twelve = accepted('mem_pool_12', {
    subject: 'worker pool sizing',
    section: 'Capacity',
    statement: 'Worker pool size is 12',
    evidence: file('docs/cap.md:40'),
  });
  assert.deepEqual(pairIds(scan([eight, twelve]).disputes), [['mem_pool_12', 'mem_pool_8']]);

  // The same subject under two different sections, or with a section on one
  // side only, is not enough without a shared setting key.
  assert.deepEqual(scan([eight, { ...twelve, section: 'History' }]).disputes, []);
  assert.deepEqual(scan([eight, { ...twelve, section: undefined }]).disputes, []);
});

test('focus: three subject words without a section, never shared number words', () => {
  const entry = (record) => ({ record, terms: subjectTerms(record) });
  const make = (subject, section) => accepted('mem_f', { subject, ...(section ? { section } : {}) });
  assert.equal(disputeFocus(entry(make('collector alpha live configuration')), entry(make('collector alpha strategy configuration'))), true);
  assert.equal(disputeFocus(entry(make('collector alpha allocation')), entry(make('collector alpha configuration'))), false);
  // Numbers in a subject are not subject words.
  assert.equal(disputeFocus(entry(make('pool 12 size 3')), entry(make('queue 12 depth 3'))), false);
});

test('doctor counts only the real dispute among all of these records', () => {
  const real = [
    accepted('mem_jobs_40', { subject: 'cap on open jobs', statement: 'The `max_open_jobs` limit is 40', evidence: file('docs/limits.md:9') }),
    accepted('mem_jobs_48', { subject: 'cap for open jobs', statement: 'The `max_open_jobs` limit is 48', evidence: file('docs/other.md:2') }),
  ];
  const false_ = [DEPTH_EARLY, DEPTH_LATE, RESTART_RULE, BUCKET_SIZES, DRAIN_WAIT, DRAIN_WITHIN];
  assert.equal(memoryDoctorReport(false_).disputed.length, 0);
  const report = memoryDoctorReport([...false_, ...real]);
  assert.deepEqual(pairIds(report.disputed), [['mem_jobs_40', 'mem_jobs_48']]);
});

test('the counters are optional and never change the result', () => {
  const all = [DEPTH_EARLY, DEPTH_LATE, RESTART_RULE, BUCKET_SIZES, DRAIN_WAIT, DRAIN_WITHIN];
  const stats = {};
  assert.deepEqual(findDisputedFacts(all, stats), findDisputedFacts(all));
  assert.deepEqual(Object.keys(stats.skipped).sort(), ['adjacent', 'archive', 'dated_reads', 'era', 'no_focus', 'since', 'trusted']);
  assert.deepEqual(findDisputedFacts([]), []);
});
