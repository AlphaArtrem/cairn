// Phase 42: the embeddings cache is a binary vector store (append-only rows plus
// a small JSON index) instead of one JSON file that every write rewrote.
//
// Hermetic: temp projects, the local hashed provider and a stub provider object,
// no network.
import { mkdtemp, mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import {
  cacheEntryKey,
  createLocalProvider,
  embedWithCache,
  STALE_PROVIDER_CACHE_MS,
  syncArchiveCache,
} from '../lib/memory/retrieval-adapters/embeddings.mjs';
import { embeddingStoreWriteStats, HEADER_BYTES } from '../lib/memory/retrieval-adapters/embeddings-store.mjs';
import { openSemantic, warmSemanticCache } from '../lib/memory/semantic.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const DIM = 8;
const DAY = 24 * 60 * 60 * 1000;

// A deterministic stub provider: one pseudo-vector of DIM floats per text.
function stubProvider({ name = 'stub', key = 'stub-v1', dim = DIM } = {}) {
  const provider = {
    name,
    key,
    inputTypes: false,
    calls: 0,
    async embed(texts) {
      provider.calls += texts.length;
      return texts.map((text) => Array.from({ length: dim }, (_, index) => Math.sin(text.length * 7 + index * 1.3 + [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0) * 0.01)));
    },
  };
  return provider;
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-embeddings-store-'));
  await initMemoryProject(root, { now: new Date('2026-09-01T10:00:00Z') });
  return root;
}

// Half precision keeps about 3 significant digits.
const assertHalfClose = (actual, expected) => assert.ok(Math.abs(actual - expected) <= Math.abs(expected) * 1e-3 + 1e-7, `${actual} is not within half precision of ${expected}`);
const dirOf = (root) => join(root, '.mnema', 'cache', 'embeddings');
const filesOf = (root, name) => ({ vec: join(dirOf(root), `${name}.vec`), idx: join(dirOf(root), `${name}.idx.json`), json: join(dirOf(root), `${name}.json`) });
const readIndex = async (root, name) => JSON.parse(await readFile(filesOf(root, name).idx, 'utf8'));
const texts = (count, prefix = 'text') => Array.from({ length: count }, (_, index) => `${prefix} number ${index}`);
const exists = (path) => stat(path).then(() => true, () => false);

test('vectors round trip through the binary store with half precision, and keys are the same entry keys', async () => {
  const root = await project();
  const provider = stubProvider();
  const input = texts(5);
  const written = await embedWithCache(provider, input, null, { root });
  assert.equal(written.computed, 5);
  const raw = await provider.embed(input);

  const back = await embedWithCache(provider, input, null, { root, cacheOnly: true });
  assert.equal(back.missing, 0);
  back.vectors.forEach((vector, row) => {
    assert.equal(vector.length, DIM);
    raw[row].forEach((value, index) => assertHalfClose(vector[index], value));
  });
  const index = await readIndex(root, 'stub');
  assert.deepEqual(Object.keys(index.slots).sort(), input.map((text) => cacheEntryKey(provider, text)).sort());
  assert.equal(index.dim, DIM);
  assert.equal(index.provider, 'stub-v1');
  assert.equal(provider.calls, 5 + 5, 'the read-back embedded nothing (the extra 5 were the comparison call)');
});

test('the archive map round-trips and pruning it marks rows dead', async () => {
  const root = await project();
  const provider = stubProvider();
  const chunks = [{ id: 'chunk_a', subject: 'a', statement: 'first', tags: [] }, { id: 'chunk_b', subject: 'b', statement: 'second', tags: [] }];
  const chunkTexts = chunks.map((chunk) => [chunk.subject, chunk.statement, '', ].join('\n'));
  await embedWithCache(provider, chunkTexts, null, { root });
  assert.equal(await syncArchiveCache(provider, chunks, { root }), 0);
  let index = await readIndex(root, 'stub');
  assert.deepEqual(Object.keys(index.archive).sort(), ['chunk_a', 'chunk_b']);

  assert.equal(await syncArchiveCache(provider, [chunks[0]], { root }), 1, 'one archive vector pruned');
  index = await readIndex(root, 'stub');
  assert.deepEqual(Object.keys(index.archive), ['chunk_a']);
  assert.equal(Object.keys(index.slots).length, 1);
  assert.equal(index.garbage, 1);
  assert.equal(index.rows, 2, 'the dead row is still in the file until a compaction');
});

test('an append adds exactly rows x dim x 4 bytes and leaves earlier bytes unchanged', async () => {
  const root = await project();
  const provider = stubProvider();
  await embedWithCache(provider, texts(3), null, { root });
  const { vec } = filesOf(root, 'stub');
  const before = await readFile(vec);
  assert.equal(before.length, HEADER_BYTES + 3 * DIM * 2);

  await embedWithCache(provider, [...texts(3), ...texts(4, 'more')], null, { root });
  const after = await readFile(vec);
  assert.equal(after.length, before.length + 4 * DIM * 2);
  assert.ok(after.subarray(0, before.length).equals(before), 'the existing prefix is byte-identical');
});

test('compaction shrinks the file once over half the rows are dead and keeps the live vectors', async () => {
  const root = await project();
  const provider = stubProvider();
  const chunks = Array.from({ length: 6 }, (_, index) => ({ id: `chunk_${index}`, subject: `s${index}`, statement: `st${index}`, tags: [] }));
  const chunkTexts = chunks.map((chunk) => [chunk.subject, chunk.statement, ''].join('\n'));
  await embedWithCache(provider, chunkTexts, null, { root });
  await syncArchiveCache(provider, chunks, { root });
  const { vec } = filesOf(root, 'stub');
  const full = (await stat(vec)).size;

  await syncArchiveCache(provider, chunks.slice(0, 4), { root });
  assert.equal((await readIndex(root, 'stub')).garbage, 2);
  assert.equal((await stat(vec)).size, full, 'two dead of six: no compaction yet');

  await syncArchiveCache(provider, chunks.slice(0, 1), { root });
  const index = await readIndex(root, 'stub');
  assert.equal(index.garbage, 0);
  assert.equal(index.rows, 1);
  assert.equal((await stat(vec)).size, HEADER_BYTES + DIM * 2);
  const kept = await embedWithCache(provider, [chunkTexts[0]], null, { root, cacheOnly: true });
  assert.equal(kept.missing, 0);
  const [expected] = await provider.embed([chunkTexts[0]]);
  expected.forEach((value, at) => assertHalfClose(kept.vectors[0][at], value));
});

test('a torn append (bytes past the index row count) is ignored and truncated by the next write', async () => {
  const root = await project();
  const provider = stubProvider();
  await embedWithCache(provider, texts(2), null, { root });
  const { vec } = filesOf(root, 'stub');
  const clean = (await stat(vec)).size;
  await writeFile(vec, Buffer.concat([await readFile(vec), Buffer.from([1, 2, 3, 4, 5, 6, 7])]));

  const read = await embedWithCache(provider, texts(2), null, { root, cacheOnly: true });
  assert.equal(read.missing, 0, 'the torn bytes do not disturb a read');
  await embedWithCache(provider, [...texts(2), 'one more'], null, { root });
  assert.equal((await stat(vec)).size, clean + DIM * 2, 'the torn bytes were truncated before the append');
  const all = await embedWithCache(provider, [...texts(2), 'one more'], null, { root, cacheOnly: true });
  assert.equal(all.missing, 0);
});

test('a different provider key or a corrupt header reads as empty with a note', async () => {
  const root = await project();
  const provider = stubProvider();
  await embedWithCache(provider, texts(2), null, { root });

  const notes = [];
  const other = stubProvider({ key: 'stub-v2' });
  assert.equal((await embedWithCache(other, texts(2), null, { root, notes, cacheOnly: true })).missing, 2);
  assert.match(notes.join(' '), /different format, provider, or model/);

  const { vec } = filesOf(root, 'stub');
  const bytes = await readFile(vec);
  bytes.write('XXXX', 0, 'latin1');
  await writeFile(vec, bytes);
  const corrupt = [];
  assert.equal((await embedWithCache(provider, texts(2), null, { root, notes: corrupt, cacheOnly: true })).missing, 2);
  assert.match(corrupt.join(' '), /embedding cache is corrupt \(bad vector file header\)/);

  // The next write replaces the corrupt store.
  assert.equal((await embedWithCache(provider, texts(2), null, { root })).computed, 2);
  assert.equal((await embedWithCache(provider, texts(2), null, { root, cacheOnly: true })).missing, 0);
});

test('a JSON cache is converted once to the binary store and deleted, with the same vectors', async () => {
  const root = await project();
  const provider = stubProvider();
  const input = texts(3);
  const raw = await provider.embed(input);
  const files = filesOf(root, 'stub');
  await mkdir(dirOf(root), { recursive: true });
  const vectors = Object.fromEntries(input.map((text, row) => [cacheEntryKey(provider, text), raw[row]]));
  await writeFile(files.json, JSON.stringify({ schema: 'project-memory.embeddings.v2', provider: 'stub-v1', vectors, archive: { chunk_x: Object.keys(vectors)[0] } }), 'utf8');

  const notes = [];
  const read = await embedWithCache(provider, input, null, { root, notes, cacheOnly: true });
  assert.equal(read.missing, 0);
  assert.equal(await exists(files.json), false, 'the JSON file is gone');
  assert.ok(await exists(files.vec));
  assert.equal(notes.filter((note) => /converted to the binary format \(3 vector/.test(note)).length, 1);
  read.vectors.forEach((vector, row) => raw[row].forEach((value, index) => assertHalfClose(vector[index], value)));
  assert.deepEqual(Object.keys((await readIndex(root, 'stub')).archive), ['chunk_x']);
});

test('a conversion that fails keeps the JSON cache and uses it as before', async () => {
  const root = await project();
  const provider = stubProvider();
  const files = filesOf(root, 'stub');
  await mkdir(dirOf(root), { recursive: true });
  const [first, second] = texts(2).map((text) => cacheEntryKey(provider, text));
  // Ragged vectors cannot share one binary file.
  await writeFile(files.json, JSON.stringify({ schema: 'project-memory.embeddings.v2', provider: 'stub-v1', vectors: { [first]: [1, 2, 3], [second]: [1, 2] } }), 'utf8');

  const notes = [];
  const read = await embedWithCache(provider, texts(2), null, { root, notes, cacheOnly: true });
  assert.equal(read.missing, 0, 'the JSON is read as before');
  assert.match(notes.join(' '), /conversion failed .*using the JSON cache/);
  assert.ok(await exists(files.json));
  assert.equal(await exists(files.vec), false);

  // A write keeps working through the JSON path and loses nothing.
  await embedWithCache(provider, [...texts(2), 'third'], null, { root, notes });
  const json = JSON.parse(await readFile(files.json, 'utf8'));
  assert.equal(Object.keys(json.vectors).length, 3);
});

async function warmWith(root, providerSettings, env = {}) {
  const policy = { version: 1, retrieval: { adapters: { embeddings: { enabled: true, ...providerSettings } } } };
  return warmSemanticCache(root, policy, { env, ledger: [] });
}

async function plantOtherProviderCache(root, name, ageDays) {
  await mkdir(dirOf(root), { recursive: true });
  const files = filesOf(root, name);
  await writeFile(files.vec, 'stale');
  await writeFile(files.idx, '{}');
  const when = new Date(Date.now() - ageDays * DAY);
  await utimes(files.vec, when, when);
  await utimes(files.idx, when, when);
  return files;
}

test('warm deletes another provider\'s cache after 14 days, keeps a recent one, and says so in one line', async () => {
  assert.equal(STALE_PROVIDER_CACHE_MS, 14 * DAY);
  const root = await project();
  const old = await plantOtherProviderCache(root, 'ollama', 15);
  const recent = await plantOtherProviderCache(root, 'voyage', 3);

  const warm = await warmWith(root, { provider: 'local' });
  assert.equal(warm.status, 'used', warm.detail);
  assert.deepEqual(warm.stale_removed, ['ollama']);
  assert.match(warm.detail, /removed stale cache of ollama \(unused for 14\+ days\)/);
  assert.equal(await exists(old.vec), false);
  assert.equal(await exists(old.idx), false);
  assert.ok(await exists(recent.vec));
  assert.ok(await exists(recent.idx));
});

test('nothing is deleted when the current provider is unavailable', async () => {
  const root = await project();
  const old = await plantOtherProviderCache(root, 'ollama', 30);
  // `openai` with no configured endpoint cannot be resolved.
  const warm = await warmWith(root, { provider: 'openai' }, { HOME: root, MNEMA_EMBEDDINGS_BASE_URL: undefined });
  assert.equal(warm.ok, false);
  assert.ok(await exists(old.vec));
  assert.ok(await exists(old.idx));
});

test('a batched run appends its new vectors in a few writes, and reads inside the run see them', async () => {
  const root = await project();
  const policy = { version: 1, retrieval: { adapters: { embeddings: { enabled: true, provider: 'local' } } } };
  const context = await openSemantic(root, policy, { batch: true });
  assert.equal(context.off, undefined);

  const candidates = 250;
  const before = embeddingStoreWriteStats();
  for (let index = 0; index < candidates; index += 1) {
    const text = `candidate record number ${index}`;
    const first = await context.documents([text]);
    assert.equal(first.vectors[0].length > 0, true);
    // A second look in the same run is a cache hit: nothing is computed again.
    assert.equal((await context.documents([text])).computed, 0);
  }
  await context.flush();
  const after = embeddingStoreWriteStats();
  const writes = (after.appends - before.appends) + (after.rewrites - before.rewrites);
  assert.ok(writes <= Math.ceil(candidates / 100) + 1, `wrote ${writes} times for ${candidates} new vectors`);

  const index = await readIndex(root, 'local');
  assert.equal(Object.keys(index.slots).length, candidates);
  const provider = createLocalProvider();
  const stored = await embedWithCache(provider, ['candidate record number 7'], null, { root, cacheOnly: true });
  assert.equal(stored.missing, 0);
  assert.equal((await readdir(dirOf(root))).includes('local.json'), false);
});

test('a write past the cache cap only adds, unless the caller passes its full set (warm)', async () => {
  // Regression: a batched review run flushed with "keep what this run used",
  // and once the total passed the cap every other vector, the whole search
  // cache included, was pruned.
  const root = await project();
  const provider = stubProvider();
  const full = texts(20000, 'stored');
  await embedWithCache(provider, full, null, { root });
  assert.equal(Object.keys((await readIndex(root, 'stub')).slots).length, 20000);

  // An ordinary call (search, a review run) adds one vector past the cap.
  await embedWithCache(provider, ['one new text'], null, { root });
  assert.equal(Object.keys((await readIndex(root, 'stub')).slots).length, 20001, 'nothing was evicted');

  // A batched run's flush adds without evicting too.
  const opened = { buffer: null };
  const { createVectorBuffer } = await import('../lib/memory/retrieval-adapters/embeddings.mjs');
  opened.buffer = createVectorBuffer({ root });
  await embedWithCache(provider, ['two new text'], null, { root, buffer: opened.buffer });
  await opened.buffer.flush();
  assert.equal(Object.keys((await readIndex(root, 'stub')).slots).length, 20002);

  // Only a caller that passes every needed text may prune to it.
  await embedWithCache(provider, [...full.slice(0, 10), 'three new text'], null, { root, pruneToUsed: true });
  assert.equal(Object.keys((await readIndex(root, 'stub')).slots).length, 11);
});
