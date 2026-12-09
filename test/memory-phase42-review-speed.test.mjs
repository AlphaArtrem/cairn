// Phase 42.1: auto-review no longer re-prepares the whole corpus per candidate.
//
// The duplicate check asks for related records once per candidate over the
// same ledger list. These tests pin the contracts that make that cheap without
// changing answers: postings scoring is exact, the top-k selection orders like
// a full sort, the rarest-terms query keeps the terms that decide, and the
// caches notice a changed list or record.
//
// Pure: in-memory records only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCorpus, rankLexical } from '../lib/memory/lexical.mjs';
import { currentAcceptedRecords, searchMemoryRecords } from '../lib/memory/search.mjs';

let clock = 0;
function record(id, subject, statement, extra = {}) {
  clock += 1;
  return { id, type: 'decision', scope: 'project', status: 'accepted', subject, statement, tags: [], evidence: [], created_at: `2026-01-01T00:00:${String(clock).padStart(2, '0')}Z`, superseded_by: [], valid_until: null, ...extra };
}

const corpus = () => [
  record('a', 'cache ttl', 'The cache ttl is 300 seconds for the edge tier.'),
  record('b', 'worker pool', 'The worker pool holds 12 workers.'),
  record('c', 'cache warmup', 'Cache warmup runs before the edge tier starts.'),
  record('d', 'retry budget', 'The retry budget is 5 attempts per request.'),
  record('e', 'edge tier', 'The edge tier serves cached pages.'),
];

// The old full scan: every record scored, every match sorted.
function fullScan(records, query) {
  const prepared = prepareCorpus(records);
  return rankLexical(records, query, prepared).map((match) => match.record.id);
}

test('postings scoring returns the same ranking as scoring every record', () => {
  const records = corpus();
  for (const query of ['cache ttl edge', 'worker', 'retry budget attempts', 'nothing matches here']) {
    const ranked = rankLexical(records, query).map((match) => match.record.id);
    assert.deepEqual(ranked, fullScan(records, query), query);
  }
  // An empty query still matches every record.
  assert.equal(rankLexical(records, '').length, records.length);
});

test('limit selects the same top matches, in the same order, as a full sort', () => {
  const records = Array.from({ length: 60 }, (_, index) => record(`r${index}`, `topic ${index % 7}`, `alpha beta ${index % 3 === 0 ? 'gamma' : ''} delta ${index}`));
  const full = rankLexical(records, 'alpha gamma delta').map((match) => match.record.id);
  const top = rankLexical(records, 'alpha gamma delta', prepareCorpus(records), { limit: 5 }).map((match) => match.record.id);
  assert.deepEqual(top, full.slice(0, 5));
});

test('maxTerms keeps the rarest query terms', () => {
  const records = corpus();
  // "edge" and "tier" are common here; "warmup" is rare and decides.
  const ranked = rankLexical(records, 'edge tier warmup', prepareCorpus(records), { maxTerms: 1 }).map((match) => match.record.id);
  assert.deepEqual(ranked, ['c']);
});

test('searchMemoryRecords prepares once per list, and again when the list grows or a record changes', () => {
  const records = corpus();
  assert.deepEqual(searchMemoryRecords(records, 'retry budget', { limit: 1 }).map((item) => item.id), ['d']);
  records.push(record('f', 'retry budget', 'The retry budget is now 8 attempts, raised for retry storms on the retry path.'));
  assert.equal(searchMemoryRecords(records, 'retry budget', { limit: 1 })[0].id, 'f', 'a list grown in place is prepared again');
  const changed = corpus();
  searchMemoryRecords(changed, 'queue', { limit: 1 });
  changed[1].statement = 'The queue depth limit is 500.';
  changed[1].subject = 'queue depth';
  assert.equal(searchMemoryRecords([...changed], 'queue depth', { limit: 1 })[0].id, 'b', 'a record changed in place is tokenized again');
});

test('currentAcceptedRecords is cached per list and recomputed when the list grows', () => {
  const records = corpus();
  const first = currentAcceptedRecords(records);
  assert.equal(currentAcceptedRecords(records), first);
  records.push(record('g', 'new', 'A new accepted record.'));
  assert.equal(currentAcceptedRecords(records).length, first.length + 1);
});
