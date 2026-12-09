// Phase 42.9: the final annotated records of a validated load are cached
// between processes and used only while the store files and the code are
// unchanged. Hermetic: temp projects, no network.
import { appendFile, chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { loadValidatedCorpus, loadValidatedLedger } from '../lib/memory/operations.mjs';
import { RECORDS_SNAPSHOT_FILES, codeVersionOf, recordsSnapshotStats, setCodeVersionForTest } from '../lib/memory/records-snapshot.mjs';

process.env.MNEMA_DISCOVERY = 'off';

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
const PLAIN = record('mem_plain_build', { statement: 'Run npm run build before every release.' });
const OTHER = record('mem_other_note', { statement: 'Another reviewed note.' });
const CANDIDATE = record('mem_candidate_note', { status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null }, statement: 'An unreviewed note.' });

async function project(events = [PLAIN, OTHER], inbox = [CANDIDATE]) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-records-'));
  await initMemoryProject(root, { now: new Date(T0) });
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(events), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(inbox), 'utf8');
  return root;
}

const cacheFile = (root, kind) => join(root, '.mnema', 'cache', RECORDS_SNAPSHOT_FILES[kind]);
const exists = (path) => stat(path).then(() => true, () => false);
const LOADERS = { corpus: loadValidatedCorpus, ledger: loadValidatedLedger };

async function counted(task) {
  const before = recordsSnapshotStats();
  const value = await task();
  const after = recordsSnapshotStats();
  return { value, hits: after.hits - before.hits, misses: after.misses - before.misses, writes: after.writes - before.writes };
}

async function fullLoad(load, root) {
  process.env.MNEMA_RECORDS_SNAPSHOT = 'off';
  try {
    return await load(root);
  } finally {
    delete process.env.MNEMA_RECORDS_SNAPSHOT;
  }
}

for (const [kind, load] of Object.entries(LOADERS)) {
  test(`${kind}: the first load writes the file; a second is a hit equal to the full load`, async () => {
    const root = await project();
    const first = await counted(() => load(root));
    assert.equal(first.hits, 0);
    assert.equal(first.writes, 1);
    assert.ok(await exists(cacheFile(root, kind)));

    const second = await counted(() => load(root));
    assert.equal(second.hits, 1, 'served from the records snapshot, no JSONL read');
    assert.equal(second.misses, 0);
    assert.equal(second.value.ok, true);
    assert.deepEqual(second.value.records, (await fullLoad(load, root)).records);
  });

  test(`${kind}: appending to any store file is seen by the next load and rewrites the file`, async () => {
    for (const file of ['events.jsonl', 'inbox.jsonl']) {
      const root = await project();
      await load(root);
      const added = record(`mem_added_${file.split('.')[0]}`, file === 'inbox.jsonl'
        ? { status: 'candidate', review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null } } : {});
      await appendFile(join(root, '.mnema', file), jsonl([added]), 'utf8');
      const after = await counted(() => load(root));
      assert.equal(after.hits, 0);
      assert.equal(after.writes, 1);
      const expected = await fullLoad(load, root);
      assert.deepEqual(after.value.records, expected.records);
      assert.equal((await counted(() => load(root))).hits, 1);
    }
  });

  test(`${kind}: a freshness.jsonl change invalidates the file`, async () => {
    const root = await project();
    await load(root);
    await appendFile(join(root, '.mnema', 'freshness.jsonl'), '', 'utf8');
    const after = await counted(() => load(root));
    assert.equal(after.hits, 0, 'a new freshness file changes the fingerprint');
    assert.equal(after.value.ok, true);
  });

  test(`${kind}: a different code version ignores the file`, async () => {
    const root = await project();
    await load(root);
    setCodeVersionForTest('other-code-version');
    try {
      const other = await counted(() => load(root));
      assert.equal(other.hits, 0);
      assert.equal(other.writes, 1);
      assert.equal((await counted(() => load(root))).hits, 1, 'rewritten for the new version');
    } finally {
      setCodeVersionForTest(null);
    }
    assert.equal((await counted(() => load(root))).hits, 0, 'back on the real version the other file is foreign');
  });

  test(`${kind}: a corrupt, truncated or foreign file is ignored and rewritten`, async () => {
    const root = await project();
    const expected = (await fullLoad(load, root)).records;
    await load(root);
    const good = await readFile(cacheFile(root, kind));
    const variants = [Buffer.from('not a snapshot at all'), good.subarray(0, Math.floor(good.length / 2)), good.subarray(0, 6), Buffer.alloc(0),
      Buffer.concat([good.subarray(0, good.length - 20), Buffer.alloc(20, 0xff)])];
    for (const bytes of variants) {
      await writeFile(cacheFile(root, kind), bytes);
      const result = await counted(() => load(root));
      assert.equal(result.value.ok, true);
      assert.deepEqual(result.value.records, expected);
      assert.equal(result.hits, 0);
      assert.equal(result.writes, 1);
      assert.equal((await counted(() => load(root))).hits, 1);
    }
  });

  test(`${kind}: every call returns fresh objects`, async () => {
    const root = await project();
    await load(root);
    const one = (await load(root)).records;
    const expected = structuredClone(one);
    one[0].statement = 'mutated';
    one[0].evidence.push({ kind: 'file', ref: 'x', quote: 'y' });
    one.pop();
    const two = (await load(root)).records;
    assert.deepEqual(two, expected);
    assert.notEqual(two[0], one[0]);
  });

  test(`${kind}: the env switch disables reading and writing`, async () => {
    const root = await project();
    process.env.MNEMA_RECORDS_SNAPSHOT = 'off';
    try {
      const result = await counted(() => load(root));
      assert.equal(result.value.ok, true);
      assert.equal(result.hits + result.misses + result.writes, 0);
      assert.equal(await exists(cacheFile(root, kind)), false);
    } finally {
      delete process.env.MNEMA_RECORDS_SNAPSHOT;
    }
    assert.ok((await load(root)).records.length > 0);
    process.env.MNEMA_RECORDS_SNAPSHOT = 'no';
    try {
      assert.equal((await counted(() => load(root))).hits, 0, 'an existing file is not read while off');
    } finally {
      delete process.env.MNEMA_RECORDS_SNAPSHOT;
    }
  });

  test(`${kind}: a failed load removes the file and reports the same diagnostics`, async () => {
    const root = await project();
    await load(root);
    assert.ok(await exists(cacheFile(root, kind)));
    await appendFile(join(root, '.mnema', 'events.jsonl'), `${JSON.stringify({ id: 'mem_broken' })}\n`, 'utf8');
    const failed = await load(root);
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.diagnostics, (await fullLoad(load, root)).diagnostics);
    assert.equal(await exists(cacheFile(root, kind)), false);
    assert.deepEqual((await load(root)).diagnostics, failed.diagnostics, 'still reported on the next load');
  });
}

test('the code version is a stable sha256 of the memory sources', async () => {
  assert.match(await codeVersionOf(), /^[0-9a-f]{64}$/);
  assert.equal(await codeVersionOf(), await codeVersionOf());
});

test('a failed snapshot write never fails a load and is counted for diagnosis', { skip: process.getuid?.() === 0 ? 'root ignores directory permissions' : false }, async () => {
  const root = await project();
  const cacheDir = join(root, '.mnema', 'cache');
  const expected = await fullLoad(loadValidatedCorpus, root);
  await chmod(cacheDir, 0o500);
  try {
    const before = recordsSnapshotStats();
    const result = await loadValidatedCorpus(root);
    const after = recordsSnapshotStats();
    assert.equal(result.ok, true);
    assert.deepEqual(result.records, expected.records);
    assert.equal(after.writeFailures - before.writeFailures, 1);
    assert.match(after.lastWriteError, /^E[A-Z]+: /);
    assert.equal(await exists(cacheFile(root, 'corpus')), false);
  } finally {
    await chmod(cacheDir, 0o700);
  }
});
