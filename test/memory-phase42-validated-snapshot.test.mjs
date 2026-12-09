// Phase 42: a validated snapshot lets an unchanged store skip schema validation,
// freshness-event validation, the redaction scan, and the dispute search, and
// the pre-tool-use guard keeps its action vector per exact command.
//
// Hermetic: temp projects, a mocked embeddings endpoint, no network.
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendMemoryRecords, initMemoryProject } from '../lib/memory/store.mjs';
import { loadValidatedCorpus, loadValidatedLedger } from '../lib/memory/operations.mjs';
import { disputedRecords } from '../lib/memory/projections.mjs';
import { ledgerFingerprint, openSnapshot, readSnapshot, snapshotStats, SNAPSHOT_FILENAME } from '../lib/memory/validated-snapshot.mjs';
import { HOOK_QUERY_VECTOR_LIMIT, QUERY_VECTOR_FILENAME, readQueryVector, rememberQueryVector } from '../lib/memory/hook-state.mjs';
import { semanticGuardFindings, warmSemanticCache } from '../lib/memory/semantic.mjs';
import { clearProbeCache } from '../lib/memory/retrieval-adapters/embedding-providers.mjs';

process.env.MNEMA_DISCOVERY = 'off';
// These tests count the validated snapshot's hits; the records snapshot (42.9) would skip the loads they count.
process.env.MNEMA_RECORDS_SNAPSHOT = 'off';

const T0 = '2026-09-01T10:00:00Z';

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'script',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: 'placeholder statement',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/build.md:3', quote: 'npm run build', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

const jsonl = (records) => records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');

// A disputed pair (one quantity, two values) and an unrelated record.
const DISPUTED_NEW = record('mem_alloc_new', {
  subject: 'collector alpha allocation configuration',
  statement: 'Collector alpha runs with a 0.30 batch size, a 0.90 host cap, and follow-on reads only.',
  valid_from: '2026-09-20T10:00:00Z',
  created_at: '2026-09-20T10:00:00Z',
});
const DISPUTED_OLD = record('mem_alloc_old', {
  type: 'decision',
  subject: 'collector alpha configuration',
  statement: 'Collector alpha is live with follow-on reads only and a 0.02 batch size.',
  valid_from: '2026-09-06T10:00:00Z',
  created_at: '2026-09-06T10:00:00Z',
});
const PLAIN = record('mem_plain_build', { statement: 'Run npm run build before every release.' });
const CANDIDATE = record('mem_candidate_note', { status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, statement: 'An unreviewed note.' });

async function project(events = [DISPUTED_NEW, DISPUTED_OLD, PLAIN], inbox = [CANDIDATE]) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-snapshot-'));
  await initMemoryProject(root, { now: new Date(T0) });
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(events), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(inbox), 'utf8');
  return root;
}

const snapshotFile = (root) => join(root, '.mnema', 'cache', SNAPSHOT_FILENAME);

// Runs `task` and returns how many snapshot hits and misses it caused.
async function measured(task) {
  const before = snapshotStats();
  const value = await task();
  const after = snapshotStats();
  return { value, hits: after.hits - before.hits, misses: after.misses - before.misses };
}

test('the first load validates and writes the snapshot; an unchanged second load skips validation', async () => {
  const root = await project();
  const first = await measured(() => loadValidatedCorpus(root));
  assert.equal(first.value.ok, true);
  assert.equal(first.hits, 0);
  assert.ok(first.misses > 0);
  const stored = await readSnapshot(root);
  assert.ok(stored, 'a clean first load writes the snapshot');
  assert.deepEqual(stored.fingerprint, await ledgerFingerprint(root));

  const second = await measured(() => loadValidatedCorpus(root));
  assert.equal(second.misses, 0, 'nothing was validated again');
  assert.ok(second.hits > 0);
  assert.deepEqual(second.value.records, first.value.records, 'a hit returns what the full computation returned');

  // The ledger load keeps its own sections in the same snapshot.
  const ledgerFirst = await measured(() => loadValidatedLedger(root));
  assert.ok(ledgerFirst.misses > 0);
  const ledgerSecond = await measured(() => loadValidatedLedger(root));
  assert.equal(ledgerSecond.misses, 0);
  assert.deepEqual(ledgerSecond.value.records, ledgerFirst.value.records);
  assert.equal((await measured(() => loadValidatedCorpus(root))).misses, 0, 'the corpus sections survive the ledger write');
});

test('cached dispute labels equal a full dispute computation', async () => {
  const root = await project();
  await loadValidatedCorpus(root);
  const hit = (await measured(() => loadValidatedCorpus(root)));
  assert.equal(hit.misses, 0);
  const labelled = hit.value.records.filter((item) => item.disputed);
  assert.deepEqual(labelled.map((item) => item.id).sort(), ['mem_alloc_new', 'mem_alloc_old']);
  const expected = disputedRecords([DISPUTED_NEW, DISPUTED_OLD, PLAIN, CANDIDATE]);
  for (const item of labelled) assert.deepEqual(item.disputed, expected.get(item.id));
  assert.equal(hit.value.records.find((item) => item.id === 'mem_plain_build').disputed, undefined);
});

test('appending a record changes the fingerprint: the next load misses and sees it', async () => {
  const root = await project();
  await loadValidatedCorpus(root);
  await loadValidatedLedger(root);
  const before = await ledgerFingerprint(root);

  const appended = await appendMemoryRecords(root, [record('mem_added_later', { statement: 'Added after the snapshot.' })]);
  assert.equal(appended.appended, 1);
  assert.notDeepEqual(await ledgerFingerprint(root), before);

  const after = await measured(() => loadValidatedLedger(root));
  assert.ok(after.misses > 0, 'the snapshot from before the write is not reused');
  assert.equal(after.hits, 0);
  assert.ok(after.value.records.some((item) => item.id === 'mem_added_later'));
  const corpus = await loadValidatedCorpus(root);
  assert.ok(corpus.records.some((item) => item.id === 'mem_added_later'));
});

test('an invalid ledger is reported by every load, never from a stale snapshot', async () => {
  const root = await project();
  await loadValidatedCorpus(root);
  assert.ok(await readSnapshot(root));

  await appendFile(join(root, '.mnema', 'events.jsonl'), '{not json\n', 'utf8');
  for (const load of [loadValidatedCorpus, loadValidatedLedger, loadValidatedCorpus]) {
    const result = await measured(() => load(root));
    assert.equal(result.value.ok, false);
    assert.ok(result.value.diagnostics.length > 0);
    assert.equal(result.hits, 0);
  }
  assert.equal(await readSnapshot(root), null, 'a failed load leaves no snapshot');
});

test('a schema-invalid record is reported again and removes the snapshot', async () => {
  const root = await project();
  await loadValidatedLedger(root);
  await appendFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify({ ...PLAIN, id: 'mem_bad', type: 'not_a_type' })}\n`, 'utf8');
  const first = await loadValidatedLedger(root);
  assert.equal(first.ok, false);
  assert.equal(await readSnapshot(root), null);
  assert.equal((await loadValidatedLedger(root)).ok, false);
});

test('a redaction issue written after a clean snapshot is still reported', async () => {
  const root = await project();
  await loadValidatedCorpus(root);
  assert.ok(await readSnapshot(root));

  const leaky = record('mem_leaky', { statement: 'Fetch it from https://admin:hunter2secret@example.com/data first.' });
  await appendFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify(leaky)}\n`, 'utf8');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await loadValidatedCorpus(root);
    assert.equal(result.ok, false);
    assert.ok(result.diagnostics.some((item) => item.code.startsWith('redaction.')), JSON.stringify(result.diagnostics));
  }
});

test('a snapshot from another validation version, or a corrupt one, is ignored', async () => {
  const root = await project();
  await loadValidatedCorpus(root);
  const stored = JSON.parse(await readFile(snapshotFile(root), 'utf8'));

  stored.fingerprint.validation_version = 'another-version';
  await writeFile(snapshotFile(root), JSON.stringify(stored), 'utf8');
  assert.equal(await readSnapshot(root), null);
  const foreign = await measured(() => loadValidatedCorpus(root));
  assert.equal(foreign.value.ok, true);
  assert.equal(foreign.hits, 0, 'validated in full');
  assert.ok(await readSnapshot(root), 'and rewritten for this version');

  for (const garbage of ['{not json', '[]', '{"format":1,"fingerprint":3,"sections":{}}', '']) {
    await writeFile(snapshotFile(root), garbage, 'utf8');
    assert.equal(await readSnapshot(root), null);
    const result = await measured(() => loadValidatedCorpus(root));
    assert.equal(result.value.ok, true, garbage);
    assert.equal(result.hits, 0);
  }
});

test('a file that changes while it is being read is not trusted', async () => {
  const root = await project();
  await loadValidatedCorpus(root);
  const session = await openSnapshot(root);
  assert.equal(await session.trusts('corpus_valid'), true);
  await appendMemoryRecords(root, [record('mem_during_read', { statement: 'Written during a read.' })]);
  assert.equal(await session.trusts('corpus_valid'), false, 'the fingerprint taken after the parse differs');
  session.remember('corpus_valid', true);
  assert.equal(await session.flush(), false, 'and nothing is written for the old files');
});

// ---------------------------------------------------------------------------
// Hook query-vector cache

function jsonResponse(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

const fakeVector = (text) => [String(text).length % 7 + 1, (String(text).match(/e/g) ?? []).length + 1];

function embeddingEndpoint() {
  const embedded = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).endsWith('/api/tags')) return jsonResponse({ models: [{ name: 'nomic-embed-text:latest', model: 'nomic-embed-text:latest' }] });
    if (String(url).endsWith('/api/embed')) {
      embedded.push(...body.input);
      return jsonResponse({ model: body.model, embeddings: body.input.map(fakeVector) });
    }
    throw new TypeError('fetch failed');
  };
  return { fetchImpl, embedded };
}

test('the hook guard embeds a repeated command once', async () => {
  const root = await project([record('mem_restore_operator', {
    type: 'operator_action',
    subject: 'production database restore',
    statement: 'Only the operator may restore the production database with scripts/restore-prod.mjs.',
  })], []);
  const policy = { version: 1, retrieval: { adapters: { embeddings: { enabled: true, provider: 'ollama' } } }, semantic: { guard_threshold: 0.2 } };
  const ledger = (await loadValidatedLedger(root)).records;
  const endpoint = embeddingEndpoint();
  clearProbeCache();
  assert.equal((await warmSemanticCache(root, policy, { ledger, fetchImpl: endpoint.fetchImpl })).status, 'used');
  const command = 'pg_restore --clean --dbname production_database nightly.dump';
  const guard = (text) => semanticGuardFindings(root, policy, ledger, { command: text }, { mode: 'cache-only', fetchImpl: endpoint.fetchImpl });
  const countFor = (text) => endpoint.embedded.filter((item) => item.includes(text)).length;

  const first = await guard(command);
  assert.equal(first.status, 'used', first.detail);
  assert.equal(countFor('pg_restore'), 1);
  const second = await guard(command);
  assert.equal(second.status, 'used');
  assert.equal(countFor('pg_restore'), 1, 'the repeated command made no provider call');
  assert.deepEqual(second.findings, first.findings, 'same behaviour from a cached vector');

  await guard('pg_restore --list nightly.dump');
  assert.equal(countFor('--list'), 1, 'a different command is embedded');
});

test('the query-vector cache is keyed by provider, bounded, and keeps the sessions', async () => {
  const root = await project();
  assert.equal(await readQueryVector(root, 'provider-a', 'ls'), null);
  await rememberQueryVector(root, 'provider-a', 'ls', [1, 2]);
  assert.deepEqual(await readQueryVector(root, 'provider-a', 'ls'), [1, 2]);
  assert.equal(await readQueryVector(root, 'provider-b', 'ls'), null, 'another provider key is a different entry');

  for (let index = 0; index < HOOK_QUERY_VECTOR_LIMIT + 5; index += 1) await rememberQueryVector(root, 'provider-a', `command ${index}`, [index]);
  // Vectors live in their own cache file, not in hook-state.json (review slice S4).
  const cached = JSON.parse(await readFile(join(root, '.mnema', 'cache', QUERY_VECTOR_FILENAME), 'utf8'));
  assert.equal(cached.entries.length, HOOK_QUERY_VECTOR_LIMIT);
  assert.equal(await readQueryVector(root, 'provider-a', 'ls'), null, 'the least recently stored entry was dropped');
  assert.deepEqual(await readQueryVector(root, 'provider-a', `command ${HOOK_QUERY_VECTOR_LIMIT + 4}`), [HOOK_QUERY_VECTOR_LIMIT + 4]);
});
