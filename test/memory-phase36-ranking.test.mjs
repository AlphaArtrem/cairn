// Phase 36.1: search applies eras, trust and supersede chains before the limit.
//
// A pilot's accepted fact for the current strategy (v15) was not in the top 5
// of "strategy v15 exit B": fourteen records about v9 to v14 shared more of the
// query's words and filled the limit before any currency rule ran. Search now
// fuses a pool of limit x 5, reorders it by query intent (present, past,
// neutral), trust, era and supersede chains, and only then cuts.
// See website/docs/project-memory/design/adoption-and-ranking.md, Ranking.
//
// Hermetic: discovery off, temp projects only, lexical ranking only, no
// network, no model.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { rankLexical, statementParts } from '../lib/memory/lexical.mjs';
import { bootMemory, searchMemory } from '../lib/memory/operations.mjs';
import { queryIntent } from '../lib/memory/query-intent.mjs';
import { applyCurrency, chainHeadsFirst, poolSize, recordMultipliers } from '../lib/memory/currency-rank.mjs';
import { defaultRetrievalConfig, normalizeRetrievalConfig, validateRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { searchFilter } from '../lib/memory/search.mjs';
import { recordEra } from '../lib/memory/era.mjs';
import { supersededSince } from '../lib/memory/since-currency.mjs';
import { currencyPrecedence } from '../lib/memory/projections.mjs';
import { importGitCandidates } from '../lib/memory/importers/git.mjs';
import { validateMemoryRecords } from '../lib/memory/validate.mjs';

const execFileAsync = promisify(execFile);

process.env.MNEMA_DISCOVERY = 'off';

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

const TRUSTED = { doc: 'docs/state.md', heading: 'Service limits', stamp: 'verified 2026-10-01 against cfg a1b2c3d', verified_at: '2026-10-01' };

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

async function fixtureProject(records, policy = { version: 1 }) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p36-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), '', 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(policy), 'utf8');
  return root;
}

async function search(root, query, options = {}) {
  const result = await searchMemory(root, query, { adapters: 'none', ...options });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

const ids = (records) => records.map((record) => record.id);

// The order lexical relevance alone gives, to prove a fixture is a real trap.
function lexicalOrder(records, query) {
  return ids(rankLexical(records.filter(searchFilter()), query).map((match) => match.record));
}

// ---------------------------------------------------------------------------
// Query intent

test('queryIntent reads present, past and neutral questions', () => {
  const cases = [
    ['current limit', 'present'],
    ['what is the current worker pool size', 'present'],
    ['worker pool size right now', 'present'],
    ['is the cache still enabled', 'present'],
    ['what is the timeout at the moment', 'present'],
    ['latest release strategy', 'present'],
    ['What are the retry limits?', 'present'],
    ['does the importer skip transient docs', 'present'],
    ['what\'s the queue depth', 'present'],
    ['what was the limit before the change', 'past'],
    ['limit 2025-11', 'past'],
    ['worker pool size in 2025-11-03', 'past'],
    ['pool size in March 2025', 'past'],
    ['the timeout used to be 30 seconds', 'past'],
    ['history of the retry limit', 'past'],
    ['originally planned queue depth', 'past'],
    // A version is past only beside a past word.
    ['what was the exit rule in v12', 'past'],
    ['what is the exit rule in v12', 'neutral'],
    ['release strategy version 15 exit rule', 'neutral'],
    ['release strategy v15 exit rule', 'neutral'],
    ['worker pool size', 'neutral'],
    ['how many workers', 'neutral'],
    // Present beats past without a date; a date beats present.
    ['is the pool still 12 or was it 8', 'present'],
    ['what is the limit now, it was 4 in 2025-11', 'past'],
    // A word inside a name is not a cue.
    ['scripts/old-migrate.sh', 'neutral'],
    ['live-data guard', 'neutral'],
    ['', 'neutral'],
  ];
  for (const [query, expected] of cases) assert.equal(queryIntent(query), expected, `"${query}"`);
});

// ---------------------------------------------------------------------------
// Multipliers

test('multipliers: trusted, era, dated-row-only and archive stack at full strength and halve for neutral', () => {
  const currency = defaultRetrievalConfig().currency;
  assert.deepEqual(currency, { trusted: 1.3, era: 0.6, dated_row_only: 0.7, archive: 0.5, inventory: 0.6, open_question: 0.5, plan: 0.5 });
  const plain = accepted('mem_plain');
  const trusted = accepted('mem_trusted', { trusted: TRUSTED });
  const era = accepted('mem_era', { as_of: '2026-01-05' });
  const dated = accepted('mem_dated', { evidence: [{ kind: 'file', ref: 'docs/state.md:9', quote: '| 2026-01-05 | APPLIED | pool 8 -> 12 |', observed_at: T0 }] });
  const archive = accepted('mem_archive', { kind: 'archive', as_of: '2025-12-01' });
  const names = (record) => recordMultipliers(record, currency).map((item) => item.name);
  assert.deepEqual(names(plain), []);
  assert.deepEqual(names(trusted), ['trusted']);
  assert.deepEqual(names(era), ['era']);
  // A dated quote gives the record an era and marks its only evidence a row.
  assert.deepEqual(names(dated), ['era', 'dated_row_only']);
  // An as_of is deliberate: it is an era fact, not a "row only" one.
  assert.deepEqual(names(accepted('mem_both', { as_of: '2026-01-05', evidence: dated.evidence })), ['era']);
  assert.deepEqual(names(archive), ['era', 'archive']);

  const entries = [plain, trusted, era, dated].map((record) => ({ record, fused: 1, contributions: [] }));
  const multiplier = (intent) => Object.fromEntries(applyCurrency(entries, intent, currency).map((entry) => [entry.record.id, entry.currency.multiplier]));
  assert.deepEqual(multiplier('present'), { mem_plain: 1, mem_trusted: 1.3, mem_era: 0.6, mem_dated: 0.42 });
  assert.deepEqual(multiplier('neutral'), { mem_plain: 1, mem_trusted: 1.15, mem_era: 0.8, mem_dated: 0.68 });
  assert.deepEqual(multiplier('past'), { mem_plain: 1, mem_trusted: 1, mem_era: 1, mem_dated: 1 });
});

test('the pool is limit x 5, at least 25 and at most 200', () => {
  assert.deepEqual([1, 5, 10, 40, 50, 100].map(poolSize), [25, 25, 50, 200, 200, 200]);
});

// ---------------------------------------------------------------------------
// Version chain: the pilot's finding

function releaseStrategyRecords() {
  // Fourteen records about v9 to v14, each dated, each repeating the words of
  // the query; two short, undated records about the current strategy, v15.
  const old = Array.from({ length: 14 }, (_, index) => {
    const version = 9 + (index % 6);
    const day = `2026-0${1 + Math.floor(index / 4)}-${String(1 + (index % 4) * 7).padStart(2, '0')}`;
    return accepted(`mem_strategy_v${version}_${index}`, {
      subject: `release strategy v${version} exit rule`,
      statement: `Release strategy v${version} exit rule: the release strategy exits a canary when the exit rule trips on errors. Release strategy exit rule tuned for v${version}. Later strategy versions up to v15 revise this release strategy.`,
      as_of: day,
      evidence: [{ kind: 'file', ref: 'docs/strategies.md:20', quote: `| ${day} | APPLIED | release strategy v${version} exit rule |`, observed_at: T0 }],
    });
  });
  const current = [
    accepted('mem_strategy_v15_exit', {
      subject: 'rollout plan',
      statement: 'v15 exits a canary at a 2% error rate, checked every five minutes, and rolls back without asking anyone.',
      evidence: [{ kind: 'file', ref: 'docs/rollout.md:4', quote: 'v15 rolls back at 2% errors', observed_at: T0 }],
    }),
    accepted('mem_strategy_v15_ramp', {
      subject: 'rollout plan',
      statement: 'v15 ramps traffic in 10% steps; the current release strategy holds each step for ten minutes.',
      evidence: [{ kind: 'file', ref: 'docs/rollout.md:9', quote: 'v15 ramps in 10% steps', observed_at: T0 }],
    }),
  ];
  return [...old, ...current];
}

test('a version chain: the current strategy leads although fourteen older ones match more words', async () => {
  const records = releaseStrategyRecords();
  const root = await fixtureProject(records);
  const exit = 'release strategy v15 exit rule';
  const lexical = lexicalOrder(records, exit);
  assert.ok(!lexical.slice(0, 5).some((id) => id.startsWith('mem_strategy_v15')), `the fixture is a trap: lexical order is ${lexical.slice(0, 6).join(', ')}`);

  for (const query of [exit, 'current release strategy']) {
    const result = await search(root, query, { limit: 5 });
    assert.ok(result.records[0].id.startsWith('mem_strategy_v15'), `${query}: ${ids(result.records).join(', ')}`);
  }
});

test('a question about a past version still finds the dated record', async () => {
  const root = await fixtureProject(releaseStrategyRecords());
  const result = await search(root, 'what was the release strategy v12 exit rule in 2026-01', { limit: 3 });
  assert.match(result.records[0].id, /^mem_strategy_v12_/);
  assert.equal(result.records[0].as_of.slice(0, 7), '2026-01');
});

// ---------------------------------------------------------------------------
// Trusted state against era history

function poolRecords() {
  return [
    // Lexically stronger, no era and no trust: plain statements of "current".
    accepted('mem_pool_old_4', { subject: 'current worker pool size', statement: 'The current worker pool size is 4 workers (worker pool size 4).' }),
    accepted('mem_pool_old_8', { subject: 'current worker pool size', statement: 'Current worker pool size: 8 after the change (worker pool size 8).' }),
    accepted('mem_pool_trusted_12', { subject: 'worker pool', statement: 'Worker pool size: 12', trusted: TRUSTED, evidence: [{ kind: 'file', ref: 'docs/state.md:3', quote: 'Worker pool size: 12', observed_at: T0 }] }),
  ];
}

test('a trusted value beats undated records that match the words better', async () => {
  const records = poolRecords();
  const query = 'current worker pool size';
  assert.equal(lexicalOrder(records, query)[0], 'mem_pool_old_4', 'the fixture is a trap');
  const result = await search(await fixtureProject(records), query);
  assert.equal(result.records[0].id, 'mem_pool_trusted_12');
});

test('a question about a past month returns the dated record first, with no multipliers', async () => {
  const era = accepted('mem_pool_2025_11', {
    subject: 'worker pool size snapshot 2025-11',
    statement: 'Worker pool size was 4 in the 2025-11 snapshot.',
    as_of: '2025-11-15',
  });
  const records = [...poolRecords(), era];
  const root = await fixtureProject(records);
  const past = await search(root, 'worker pool size in 2025-11');
  assert.equal(past.records[0].id, 'mem_pool_2025_11');
  const now = await search(root, 'current worker pool size');
  assert.equal(now.records[0].id, 'mem_pool_trusted_12');
  assert.notEqual(now.records.at(-1).id, 'mem_pool_trusted_12');
});

test('the policy multipliers change the order: trusted at 1 gives no boost', async () => {
  const records = poolRecords();
  const root = await fixtureProject(records, { version: 1, retrieval: { currency: { trusted: 1, era: 1, dated_row_only: 1, archive: 1 } } });
  const result = await search(root, 'current worker pool size');
  assert.equal(result.records[0].id, 'mem_pool_old_4');
});

// ---------------------------------------------------------------------------
// A deeper pool

test('the right answer at fused rank 12 is found with limit 3', async () => {
  const stronger = Array.from({ length: 11 }, (_, index) => accepted(`mem_deep_${String(index).padStart(2, '0')}`, {
    subject: 'queue depth alert',
    statement: 'The queue depth alert threshold is set per environment; the alert threshold for queue depth is reviewed monthly.',
  }));
  const target = accepted('mem_deep_target', {
    subject: 'queue settings',
    statement: 'Queue depth alert fires at 500 queued jobs, a limit chosen by the on-call team after an incident last quarter, and reviewed alongside the pager rotation.',
    trusted: TRUSTED,
  });
  const records = [...stronger, target];
  const query = 'current queue depth alert';
  const lexical = lexicalOrder(records, query);
  assert.ok(lexical.indexOf('mem_deep_target') >= 11, `the target is at lexical rank ${lexical.indexOf('mem_deep_target') + 1}`);
  const result = await search(await fixtureProject(records), query, { limit: 3 });
  assert.equal(result.records.length, 3);
  assert.equal(result.records[0].id, 'mem_deep_target');
});

// ---------------------------------------------------------------------------
// Supersede chains

function supersededPair() {
  return [
    accepted('mem_chain_old', {
      status: 'superseded',
      valid_until: '2026-09-10T10:00:00Z',
      superseded_by: ['mem_chain_head'],
      subject: 'cache invalidation strategy',
      statement: 'Cache invalidation strategy: cache invalidation uses a fixed TTL; the cache invalidation strategy has no events.',
    }),
    accepted('mem_chain_head', {
      supersedes: ['mem_chain_old'],
      subject: 'cache events',
      statement: 'Writers emit a change event for every key they touch, and a subscriber drops the key from the store before the next read, falling back to a fixed lifetime only when the bus is down.',
    }),
  ];
}

test('a superseded record never outranks its head; historical search shows both, head first', async () => {
  const records = supersededPair();
  const root = await fixtureProject(records);
  const query = 'cache invalidation strategy';
  assert.equal(lexicalOrder([{ ...records[0], status: 'accepted', valid_until: null, superseded_by: [] }, records[1]], query)[0], 'mem_chain_old', 'the old version is lexically stronger');

  assert.deepEqual(ids((await search(root, query)).records), ['mem_chain_head']);
  assert.deepEqual(ids((await search(root, query, { historical: true })).records), ['mem_chain_head', 'mem_chain_old']);
});

test('chainHeadsFirst drops a superseded record whose head is present and orders heads first for history', () => {
  const entry = (record) => ({ record, fused: 1, contributions: [] });
  const [old, head] = supersededPair().map(entry);
  const other = entry(accepted('mem_other'));
  assert.deepEqual(ids(chainHeadsFirst([old, other, head]).map((item) => item.record)), ['mem_other', 'mem_chain_head']);
  assert.deepEqual(ids(chainHeadsFirst([old, other, head], { keepSuperseded: true }).map((item) => item.record)), ['mem_chain_head', 'mem_chain_old', 'mem_other']);
  // A head with no entry in the list leaves the superseded record in place.
  assert.deepEqual(ids(chainHeadsFirst([old, other], { keepSuperseded: true }).map((item) => item.record)), ['mem_chain_old', 'mem_other']);
  // A cycle terminates.
  const a = entry(accepted('mem_a', { superseded_by: ['mem_b'] }));
  const b = entry(accepted('mem_b', { superseded_by: ['mem_a'] }));
  assert.equal(chainHeadsFirst([a, b], { keepSuperseded: true }).length, 2);
});

test('a historical search pulls in a head ranked outside the pool', async () => {
  const noise = Array.from({ length: 30 }, (_, index) => accepted(`mem_noise_${String(index).padStart(2, '0')}`, {
    subject: 'cache invalidation strategy',
    statement: 'Cache invalidation strategy notes: cache invalidation strategy strategy invalidation.',
  }));
  const root = await fixtureProject([...supersededPair(), ...noise]);
  const result = await search(root, 'cache invalidation strategy', { historical: true, limit: 40 });
  const order = ids(result.records);
  assert.ok(order.indexOf('mem_chain_head') < order.indexOf('mem_chain_old'), order.join(', '));
});

// ---------------------------------------------------------------------------
// Explain, boot, config

test('--explain adds the intent and rank_reasons; the default result shape is unchanged', async () => {
  const root = await fixtureProject(poolRecords());
  const plain = await search(root, 'current worker pool size');
  assert.equal(plain.records.some((record) => 'rank_reasons' in record), false);
  assert.equal(plain.retrieval.intent, 'present');

  const explained = await search(root, 'current worker pool size', { explain: true });
  const top = explained.records[0];
  assert.equal(top.id, 'mem_pool_trusted_12');
  assert.deepEqual(top.rank_reasons, ['intent present', 'currency x1.3 (trusted)']);
  assert.match(explained.text, /Query intent: present/);
  assert.match(explained.text, /x1\.3 for trusted/);
  const result = explained.retrieval.results.find((item) => item.id === 'mem_pool_trusted_12');
  assert.equal(result.multiplier, 1.3);
  assert.deepEqual(result.applied, ['trusted']);
});

test('boot with a task orders its matches the same way', async () => {
  const root = await fixtureProject(poolRecords());
  const booted = await bootMemory(root, { task: 'current worker pool size', adapters: 'none' });
  assert.equal(booted.ok, true);
  assert.equal(booted.retrieval.intent, 'present');
  assert.equal(booted.retrieval.results[0].id, 'mem_pool_trusted_12');
});

test('retrieval.currency is validated and normalized', () => {
  assert.deepEqual(validateRetrievalConfig({ currency: { trusted: 2, era: 0.1, dated_row_only: 3, archive: 1 } }, '$.retrieval'), []);
  assert.deepEqual(normalizeRetrievalConfig({ currency: { trusted: 2 } }).currency, { trusted: 2, era: 0.6, dated_row_only: 0.7, archive: 0.5, inventory: 0.6, open_question: 0.5, plan: 0.5 });
  const codes = (raw) => validateRetrievalConfig(raw, '$.retrieval').map((item) => `${item.code} ${item.path}`);
  assert.deepEqual(codes({ currency: { trusted: 3.1 } }), ['policy.type $.retrieval.currency.trusted']);
  assert.deepEqual(codes({ currency: { era: 0.05 } }), ['policy.type $.retrieval.currency.era']);
  assert.deepEqual(codes({ currency: { archive: '0.5' } }), ['policy.type $.retrieval.currency.archive']);
  assert.deepEqual(codes({ currency: { stale: 0.5 } }), ['policy.unknown_field $.retrieval.currency.stale']);
  assert.deepEqual(codes({ currency: [] }), ['policy.type $.retrieval.currency']);
});

// ---------------------------------------------------------------------------
// Phase 36.2: a long record that bundles many facts does not lose a short query.
//
// BM25 divides a term's frequency by the field's length, so a whole table
// rendered as one statement, or a long multi-sentence summary, lost short
// queries to short records that merely mentioned one of the words. The
// statement now scores as the better of the whole field and its best part (a
// sentence, "; " clause or table-row segment), so a clause that answers the
// question is not diluted by the clauses around it.

const FILLER_TOPICS = ['queue depth', 'log rotation', 'release checklist', 'backup window', 'index rebuild', 'worker restart', 'alert routing', 'schema review'];

// "ttl" and "seconds" are ordinary words in this project, so only "cache" is rare.
const COMMON_SETTINGS = ['retry timeout seconds is 30', 'lock ttl is short', 'token ttl seconds is 900', 'poll interval seconds is 5', 'lease ttl is renewed', 'drain wait seconds is 20', 'grace period seconds is 10', 'job ttl is one day'];

function fillerRecords(count = 12) {
  const topics = Array.from({ length: count }, (_, index) => accepted(`mem_filler_${String(index).padStart(2, '0')}`, {
    subject: FILLER_TOPICS[index % FILLER_TOPICS.length],
    statement: `${FILLER_TOPICS[index % FILLER_TOPICS.length]} is reviewed every week by the platform team.`,
  }));
  const settings = COMMON_SETTINGS.map((text, index) => accepted(`mem_common_${index}`, {
    subject: `${text.split(' ')[0]} setting`,
    statement: `The ${text} for the worker pool.`,
  }));
  return [...topics, ...settings];
}

// Thirty clauses of unrelated settings with the answer in the middle.
function bundledStatement(answer, clauses = 30) {
  const rows = Array.from({ length: clauses }, (_, index) => `the ${FILLER_TOPICS[index % FILLER_TOPICS.length]} setting in slot ${index} holds value ${index * 7} and is reviewed by the platform team`);
  rows[Math.floor(clauses / 2)] = answer;
  return rows.join('; ');
}

const rankedIds = (records, query) => rankLexical(records, query).map((match) => match.record.id);

test('a clause that answers the question lifts a long multi-fact record above a tangential short one', () => {
  const long = accepted('mem_bundle_limits', {
    subject: 'service limits',
    statement: bundledStatement('cache ttl seconds is 300 for the session store'),
  });
  const tangent = accepted('mem_tangent_cache', {
    subject: 'nightly warmup',
    statement: 'Nightly warmup fills the cache before the traffic peak.',
  });
  const records = [tangent, long, ...fillerRecords()];
  const order = rankedIds(records, 'cache ttl seconds');
  assert.ok(order.indexOf('mem_bundle_limits') < order.indexOf('mem_tangent_cache'), order.join(', '));
});

test('a short record that fully matches still beats a long record that matches one term weakly', () => {
  const short = accepted('mem_short_ttl', { subject: 'cache ttl', statement: 'Cache ttl seconds is 300.' });
  const long = accepted('mem_bundle_weak', {
    subject: 'service limits',
    statement: bundledStatement('the cache is warmed before the traffic peak each morning'),
  });
  const records = [long, short, ...fillerRecords()];
  const order = rankedIds(records, 'cache ttl seconds');
  assert.equal(order[0], 'mem_short_ttl', order.join(', '));
  assert.ok(order.indexOf('mem_short_ttl') < order.indexOf('mem_bundle_weak'), order.join(', '));
});

test('table-row and pipe segments are parts too', () => {
  const table = accepted('mem_bundle_table', {
    subject: 'service limits',
    statement: `Limits: ${bundledStatement('session store cache ttl seconds 300').replaceAll('; ', ' | ')}`,
  });
  const tangent = accepted('mem_tangent_cache', { subject: 'nightly warmup', statement: 'Nightly warmup fills the cache before the traffic peak.' });
  const order = rankedIds([tangent, table, ...fillerRecords()], 'cache ttl seconds');
  assert.ok(order.indexOf('mem_bundle_table') < order.indexOf('mem_tangent_cache'), order.join(', '));
});

test('a 500-clause statement keeps at most 40 parts and scoring stays fast', () => {
  const clauses = (index) => Array.from({ length: 500 }, (_, clause) => `cache ttl ${clause}`).join('; ') + ` of bundle ${index}`;
  assert.equal(statementParts(clauses(0)).length, 40);
  // Fragments under three words are not parts, and one part is just the field.
  assert.deepEqual(statementParts('Yes; 300 | ok.'), []);
  assert.deepEqual(statementParts('A single sentence with no breaks.'), []);
  assert.deepEqual(statementParts('Cache ttl is 300 seconds. Restart workers after a deploy; wait for the drain.'), [
    'Cache ttl is 300 seconds.', 'Restart workers after a deploy', 'wait for the drain.',
  ]);

  const huge = Array.from({ length: 200 }, (_, index) => accepted(`mem_huge_${String(index).padStart(3, '0')}`, {
    subject: `bundle ${index}`,
    statement: clauses(index),
  }));
  const started = performance.now();
  const ranked = rankLexical(huge, 'cache ttl seconds');
  const elapsed = performance.now() - started;
  assert.equal(ranked.length, 200);
  // A guard against runaway work, not a benchmark: about 170 ms alone, but the
  // full suite runs test files in parallel and has taken 1.5 s here. Parts add
  // at most 40 short ones per record; the 40-part cap is asserted above.
  assert.ok(elapsed < 5000, `ranking 200 records of 500 clauses took ${Math.round(elapsed)} ms`);
});

// ---------------------------------------------------------------------------
// Phase 36.3: currency comes from a stamp or from being the newest statement.
//
// A pilot served "roster - 29 wallets ... since 2026-09-23" as current after
// the doc had moved on to "11 wallets since 2026-10-02": "since <date>" reads
// as a currency marker, and nothing compared it with the newer statement. And
// imported commit records ("commit af6322cc: Cohort LIVE 2026-09-23: the
// first pooled book (24 wallets ...)") ranked first for present-tense
// questions: a commit message is history, true about the day of the commit.
//
// So a commit-only record is an era fact on its commit day, and a "since"
// record is current only while no other record about the same thing states a
// newer date. The second judgement is made on the ranked pool, never stored.

function commitRecord(id, overrides = {}) {
  return accepted(id, {
    type: 'artifact',
    scope: 'repo',
    subject: 'commit abc123def456',
    statement: 'Commit abc123def456: pool LIVE 2026-01-05: how many workers are on the pool now? The first pooled run (24 workers on the pool).',
    created_by: 'importer',
    tags: ['imported', 'git'],
    evidence: [{ kind: 'commit', ref: 'abc123def456', quote: 'pool LIVE 2026-01-05: the first pooled run (24 workers on the pool)', observed_at: '2026-01-06T08:00:00Z' }],
    ...overrides,
  });
}

const CURRENT_POOL = () => accepted('mem_pool_now', {
  subject: 'worker pool',
  statement: 'Worker pool: 11 workers since 2026-02-02.',
});

test('a commit record no longer outranks the accepted current answer to a present question', async () => {
  const query = 'how many workers are on the pool now';
  // Both the legacy shape (no as_of: the era is read from the evidence) and the
  // shape the importer now writes.
  for (const commit of [commitRecord('mem_commit_pool'), commitRecord('mem_commit_pool', { as_of: '2026-01-05' })]) {
    const records = [commit, CURRENT_POOL()];
    assert.equal(lexicalOrder(records, query)[0], 'mem_commit_pool', 'the fixture is a trap');
    const result = await search(await fixtureProject(records), query, { explain: true });
    assert.equal(result.records[0].id, 'mem_pool_now', ids(result.records).join(', '));
    const demoted = result.records.find((record) => record.id === 'mem_commit_pool');
    assert.ok(demoted.rank_reasons.includes(`commit-era ${commit.as_of ?? '2026-01-06'}`), demoted.rank_reasons.join(' | '));
    assert.match(demoted.rank_reasons.join(' | '), /currency x0\.6 \(era\)/);
  }
});

test('a commit record is still the answer to a question about its day', async () => {
  const records = [commitRecord('mem_commit_pool', { as_of: '2026-01-05' }), CURRENT_POOL()];
  const result = await search(await fixtureProject(records), 'how many workers were on the pool in 2026-01');
  assert.equal(result.records[0].id, 'mem_commit_pool');
});

test('git import dates a new commit candidate by the commit, not by the import', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p36-git-'));
  const git = (...args) => execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-05T23:30:00-05:00', GIT_COMMITTER_DATE: '2026-01-06T09:00:00+00:00' },
  });
  await git('init', '-q');
  await writeFile(join(root, 'notes.txt'), 'x\n', 'utf8');
  await git('add', 'notes.txt');
  await git('commit', '-q', '-m', 'pool LIVE: the first pooled run');

  const [candidate] = await importGitCandidates(root, { limit: 1, now: new Date('2026-03-01T12:00:00Z') });
  // The author's own day; the evidence keeps the import time it always had.
  assert.equal(candidate.as_of, '2026-01-05');
  assert.equal(candidate.evidence[0].observed_at, '2026-03-01T12:00:00Z');
  assert.equal(recordEra(candidate), '2026-01-05');
  assert.deepEqual(validateMemoryRecords([candidate]).map((item) => item.code), []);
});

// "Roster - 29 workers since 2026-01-23" against "Roster - 11 workers since 2026-02-02".
const ROSTER_29 = () => accepted('mem_roster_29', {
  subject: 'worker roster',
  statement: 'Roster — 29 workers since 2026-01-23: the worker roster lists every worker on the current roster.',
});
const ROSTER_11 = () => accepted('mem_roster_now', {
  subject: 'worker roster',
  statement: 'Roster — 11 workers since 2026-02-02.',
});

test('supersededSince: a "since" record is current only while it is the newest statement', () => {
  const trusted = (day) => accepted('mem_roster_trusted', {
    subject: 'worker roster size',
    statement: 'Roster size: 11',
    trusted: { ...TRUSTED, verified_at: day },
  });
  const verdict = (records) => Object.fromEntries([...supersededSince(records)].map(([id, item]) => [id, `${item.date} by ${item.by} (${item.by_date})`]));

  assert.deepEqual(verdict([ROSTER_29(), ROSTER_11()]), { mem_roster_29: '2026-01-23 by mem_roster_now (2026-02-02)' });
  assert.deepEqual(verdict([ROSTER_11(), ROSTER_29()]), { mem_roster_29: '2026-01-23 by mem_roster_now (2026-02-02)' });
  // Alone, or beside an older or equal date, it is current.
  assert.deepEqual(verdict([ROSTER_29()]), {});
  assert.deepEqual(verdict([ROSTER_11(), ROSTER_11()].map((record, index) => ({ ...record, id: `mem_same_${index}` }))), {});
  // Three in a row: only the newest survives.
  const middle = accepted('mem_roster_20', { subject: 'worker roster', statement: 'Roster — 20 workers since 2026-01-30.' });
  assert.deepEqual(Object.keys(verdict([ROSTER_29(), middle, ROSTER_11()])).sort(), ['mem_roster_20', 'mem_roster_29']);
  // A newer trusted stamp supersedes it; an older one does not.
  assert.deepEqual(Object.keys(verdict([ROSTER_29(), trusted('2026-02-03')])), ['mem_roster_29']);
  assert.deepEqual(verdict([ROSTER_29(), trusted('2026-01-10')]), {});
  // A newer era (stored as_of or a dated row) and "as of <date>" count too.
  assert.deepEqual(Object.keys(verdict([ROSTER_29(), accepted('mem_roster_era', { subject: 'worker roster', as_of: '2026-02-05' })])), ['mem_roster_29']);
  const row = accepted('mem_roster_row', { subject: 'worker roster', evidence: [{ kind: 'file', ref: 'docs/log.md:4', quote: '| 2026-02-06 | APPLIED | roster 29 -> 11 |', observed_at: T0 }] });
  assert.deepEqual(Object.keys(verdict([ROSTER_29(), row])), ['mem_roster_29']);
  const asOf = accepted('mem_roster_as_of', { subject: 'worker roster', statement: 'As of 2026-02-07 the roster is 11 workers.' });
  assert.deepEqual(Object.keys(verdict([ROSTER_29(), asOf])), ['mem_roster_29']);
  // About another thing, a newer date says nothing.
  assert.deepEqual(verdict([ROSTER_29(), accepted('mem_other', { subject: 'queue depth alert', statement: 'Alert at 500 since 2026-03-01.' })]), {});
  // A superseded record is no longer a statement of anything current.
  assert.deepEqual(verdict([ROSTER_29(), { ...ROSTER_11(), superseded_by: ['mem_elsewhere'] }]), {});
  // A commit read from its import time is not a newer statement; one the
  // ledger dated is.
  assert.deepEqual(verdict([ROSTER_29(), commitRecord('mem_commit_roster', { subject: 'worker roster' })]), {});
  assert.deepEqual(Object.keys(verdict([ROSTER_29(), commitRecord('mem_commit_roster', { subject: 'worker roster', as_of: '2026-02-09' })])), ['mem_roster_29']);
});

test('the newer "since" record leads and the older one takes the era multiplier', async () => {
  const records = [ROSTER_29(), ROSTER_11()];
  const query = 'current worker roster';
  assert.equal(lexicalOrder(records, query)[0], 'mem_roster_29', 'the fixture is a trap');
  const root = await fixtureProject(records);
  const result = await search(root, query, { explain: true });
  assert.deepEqual(ids(result.records), ['mem_roster_now', 'mem_roster_29']);
  const stale = result.records[1];
  assert.deepEqual(stale.rank_reasons, ['intent present', 'currency x0.6 (era)', 'since-superseded by mem_roster_now (2026-02-02)', 'demoted by diversity: same lines as mem_roster_now']);
  assert.deepEqual(result.records[0].rank_reasons, ['intent present']);
  // The stored record is untouched: the judgement lives in the ranking only.
  assert.equal(stale.as_of, undefined);
  assert.match(result.text, /x0\.6 for era/);

  // The multiplier is policy: with it off, the precedence swap still puts the
  // newer statement first.
  const flat = await fixtureProject(records, { version: 1, retrieval: { currency: { era: 1 } } });
  assert.deepEqual(ids((await search(flat, query)).records), ['mem_roster_now', 'mem_roster_29']);
  // A question about the past keeps both, in relevance order, with no penalty.
  const past = await search(root, 'worker roster in 2026-01', { explain: true });
  assert.ok(!past.records.some((record) => record.rank_reasons.some((reason) => /since-superseded/.test(reason))));
});

test('a standalone "since" record is still current', async () => {
  const root = await fixtureProject([ROSTER_29(), accepted('mem_unrelated', { subject: 'queue depth alert', statement: 'Alert at 500 queued jobs.' })]);
  const result = await search(root, 'current worker roster', { explain: true });
  assert.equal(result.records[0].id, 'mem_roster_29');
  assert.deepEqual(result.records[0].rank_reasons, ['intent present']);
});

test('a trusted stamp newer than a "since" date outranks it', async () => {
  const trusted = accepted('mem_roster_trusted', {
    subject: 'worker roster size',
    statement: 'Roster size: 11',
    trusted: { ...TRUSTED, verified_at: '2026-02-03', stamp: 'verified 2026-02-03 against cfg a1b2c3d' },
    evidence: [{ kind: 'file', ref: 'docs/state.md:5', quote: 'Roster size: 11', observed_at: T0 }],
  });
  const records = [ROSTER_29(), trusted];
  const query = 'current worker roster';
  assert.equal(lexicalOrder(records, query)[0], 'mem_roster_29', 'the fixture is a trap');
  const result = await search(await fixtureProject(records), query, { explain: true });
  assert.equal(result.records[0].id, 'mem_roster_trusted');
  assert.ok(result.records[1].rank_reasons.includes('since-superseded by mem_roster_trusted (2026-02-03)'));

  // Precedence on its own, with every multiplier off.
  const flat = await fixtureProject(records, { version: 1, retrieval: { currency: { trusted: 1, era: 1, dated_row_only: 1, archive: 1 } } });
  assert.equal((await search(flat, query)).records[0].id, 'mem_roster_trusted');
  // The same stamp, older than the "since" date, does not.
  const older = { ...trusted, trusted: { ...trusted.trusted, verified_at: '2026-01-10' } };
  const unchanged = await search(await fixtureProject([ROSTER_29(), older], { version: 1, retrieval: { currency: { trusted: 1, era: 1, dated_row_only: 1, archive: 1 } } }), query);
  assert.equal(unchanged.records[0].id, 'mem_roster_29');
});

test('currencyPrecedence prefers the newer of two "since" records', () => {
  const eras = new Map([['mem_roster_29', '2026-01-23']]);
  assert.equal(currencyPrecedence(ROSTER_29(), ROSTER_11(), undefined, eras), 1);
  assert.equal(currencyPrecedence(ROSTER_11(), ROSTER_29(), undefined, eras), -1);
  // Without the pool's judgement, "since" alone is no era (era.mjs).
  assert.equal(currencyPrecedence(ROSTER_29(), ROSTER_11()), 0);
});
