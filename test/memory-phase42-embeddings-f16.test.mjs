// Phase 42.5: the embeddings vector file stores half precision (version 2);
// Float32 files (version 1) stay readable and are converted by a compaction or
// `embeddings warm`. Hermetic: temp projects, stub providers, no network.
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { cacheEntryKey, cosineSimilarity, createLocalProvider, embedWithCache, upgradeEmbeddingCache } from '../lib/memory/retrieval-adapters/embeddings.mjs';
import { floatToHalf, halfToFloat, HEADER_BYTES, STORE_SCHEMA } from '../lib/memory/retrieval-adapters/embeddings-store.mjs';
import { warmSemanticCache } from '../lib/memory/semantic.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const DIM = 8;

// Deterministic pseudo-random numbers (mulberry32), so failures reproduce.
function rng(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function unitVector(random, dim) {
  const values = Array.from({ length: dim }, () => random() * 2 - 1);
  const norm = Math.hypot(...values);
  return values.map((value) => value / norm);
}

const roundTrip = (value) => halfToFloat(floatToHalf(value));

test('half precision encode/decode handles zeros, subnormals, extremes, inf, NaN, and typical values', () => {
  assert.equal(floatToHalf(0), 0x0000);
  assert.equal(floatToHalf(-0), 0x8000);
  assert.ok(Object.is(roundTrip(-0), -0));
  assert.equal(floatToHalf(65504), 0x7bff, 'max half');
  assert.equal(roundTrip(65504), 65504);
  assert.equal(floatToHalf(65520), 0x7c00, 'rounds up to infinity');
  assert.equal(floatToHalf(1e9), 0x7c00);
  assert.equal(floatToHalf(-Infinity), 0xfc00);
  assert.equal(roundTrip(Infinity), Infinity);
  assert.ok(Number.isNaN(roundTrip(NaN)));
  assert.equal(roundTrip(2 ** -24), 2 ** -24, 'smallest subnormal');
  assert.equal(roundTrip(2 ** -14), 2 ** -14, 'smallest normal');
  assert.equal(roundTrip(2 ** -25), 0, 'a tie rounds to even (zero)');
  assert.equal(roundTrip(2 ** -26), 0);
  assert.equal(roundTrip(1.5 * 2 ** -24 * 1.0001), 2 ** -23, 'above the tie rounds up');
  assert.equal(floatToHalf(1 + 2 ** -11), 0x3c00, 'a tie rounds to even (down)');
  assert.equal(floatToHalf(1 + 3 * 2 ** -11), 0x3c02, 'a tie rounds to even (up)');
  // Every half value survives decode then encode.
  for (let bits = 0; bits < 0x10000; bits += 1) {
    const value = halfToFloat(bits);
    if (Number.isNaN(value)) assert.ok(Number.isNaN(halfToFloat(floatToHalf(value))));
    else assert.equal(floatToHalf(value), bits);
  }
  const random = rng(7);
  for (let count = 0; count < 5000; count += 1) {
    const value = (random() * 2 - 1) * 10 ** (random() * 8 - 4);
    if (Math.abs(value) >= 2 ** -14 && Math.abs(value) <= 65504) {
      assert.ok(Math.abs(roundTrip(value) - value) <= Math.abs(value) * 1e-3, `${value} -> ${roundTrip(value)}`);
    }
  }
});

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-embeddings-f16-'));
  await initMemoryProject(root, { now: new Date('2026-09-01T10:00:00Z') });
  return root;
}

const filesOf = (root, name) => {
  const base = join(root, '.mnema', 'cache', 'embeddings', name);
  return { vec: `${base}.vec`, idx: `${base}.idx.json` };
};

function stubProvider(vectors, { name = 'local', key = 'stub-f16' } = {}) {
  return { name, key, inputTypes: false, async embed(texts) { return texts.map((text) => vectors.get(text)); } };
}

// Plants a Float32 (version 1) store the way the previous release wrote it.
async function plantV1(root, provider, byText, dim) {
  const files = filesOf(root, provider.name);
  await mkdir(join(files.vec, '..'), { recursive: true });
  const entries = [...byText].map(([text, vector], row) => ({ key: cacheEntryKey(provider, text), vector, row }));
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('AWEV', 0, 'latin1');
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(dim, 8);
  header.writeUInt32LE(99, 12);
  const rows = Buffer.alloc(entries.length * dim * 4);
  entries.forEach(({ vector, row }) => vector.forEach((value, index) => rows.writeFloatLE(value, (row * dim + index) * 4)));
  await writeFile(files.vec, Buffer.concat([header, rows]));
  const slots = Object.fromEntries(entries.map(({ key, row }) => [key, row]));
  await writeFile(files.idx, `${JSON.stringify({ schema: STORE_SCHEMA, provider: provider.key, dim, generation: 99, rows: entries.length, garbage: 0, slots })}\n`);
  return files;
}

const versionOf = async (vec) => (await readFile(vec)).readUInt32LE(4);

test('a v2 file is a header plus two bytes per value', async () => {
  const root = await project();
  const random = rng(1);
  const vectors = new Map(['a', 'b', 'c'].map((text) => [text, unitVector(random, DIM)]));
  const provider = stubProvider(vectors);
  await embedWithCache(provider, ['a', 'b', 'c'], null, { root });
  const { vec } = filesOf(root, 'local');
  assert.equal((await stat(vec)).size, HEADER_BYTES + 3 * DIM * 2);
  assert.equal(await versionOf(vec), 2);
});

test('a v1 store reads, appends stay v1, and a conversion makes it v2 with the same vectors', async () => {
  const root = await project();
  const random = rng(2);
  const vectors = new Map(['one', 'two', 'three', 'four'].map((text) => [text, unitVector(random, DIM)]));
  const provider = stubProvider(vectors);
  const files = await plantV1(root, provider, new Map([['one', vectors.get('one')], ['two', vectors.get('two')]]), DIM);

  const read = await embedWithCache(provider, ['one', 'two'], null, { root, cacheOnly: true });
  assert.equal(read.missing, 0);
  assert.deepEqual([...read.vectors[0]], [...Float32Array.from(vectors.get('one'))], 'v1 reads exactly');

  await embedWithCache(provider, ['three'], null, { root });
  assert.equal(await versionOf(files.vec), 1, 'an append never mixes formats');
  assert.equal((await stat(files.vec)).size, HEADER_BYTES + 3 * DIM * 4);

  const notes = [];
  await upgradeEmbeddingCache(provider, { root, notes });
  assert.deepEqual(notes, ['embedding cache converted to half precision (3 vectors)']);
  assert.equal(await versionOf(files.vec), 2);
  assert.equal((await stat(files.vec)).size, HEADER_BYTES + 3 * DIM * 2);
  const converted = await embedWithCache(provider, ['one', 'two', 'three'], null, { root, cacheOnly: true });
  assert.equal(converted.missing, 0);
  ['one', 'two', 'three'].forEach((text, row) => vectors.get(text).forEach((value, index) => {
    assert.ok(Math.abs(converted.vectors[row][index] - value) <= Math.abs(value) * 1e-3 + 1e-7);
  }));

  await embedWithCache(provider, ['four'], null, { root });
  assert.equal(await versionOf(files.vec), 2, 'appends after conversion are v2');
  assert.equal((await stat(files.vec)).size, HEADER_BYTES + 4 * DIM * 2);

  const again = [];
  await upgradeEmbeddingCache(provider, { root, notes: again });
  assert.deepEqual(again, [], 'a v2 store is left alone');
});

test('embeddings warm converts a v1 store of the local provider', async () => {
  const root = await project();
  const random = rng(3);
  const local = createLocalProvider();
  const texts = ['x', 'y'];
  const dim = 512;
  const files = await plantV1(root, local, new Map(texts.map((text) => [text, unitVector(random, dim)])), dim);
  const policy = { version: 1, retrieval: { adapters: { embeddings: { enabled: true, provider: 'local' } } } };
  const warm = await warmSemanticCache(root, policy, { env: {}, ledger: [] });
  assert.equal(warm.ok, true);
  assert.match(warm.detail, /embedding cache converted to half precision \(2 vectors\)/);
  assert.equal(await versionOf(files.vec), 2);
});

test('an unknown version reads as an empty cache with a note', async () => {
  const root = await project();
  const provider = stubProvider(new Map([['a', unitVector(rng(4), DIM)]]));
  const files = await plantV1(root, provider, new Map([['a', unitVector(rng(4), DIM)]]), DIM);
  const bytes = await readFile(files.vec);
  bytes.writeUInt32LE(7, 4);
  await writeFile(files.vec, bytes);
  const notes = [];
  const read = await embedWithCache(provider, ['a'], null, { root, cacheOnly: true, notes });
  assert.equal(read.missing, 1);
  assert.match(notes.join(' '), /unknown vector file version/);
});

test('half precision keeps cosine scores within 1e-3 and the ranking of 50 unit vectors in 1,024 dims', async () => {
  const root = await project();
  const random = rng(5);
  const dim = 1024;
  const names = Array.from({ length: 50 }, (_, index) => `doc-${index}`);
  const vectors = new Map(names.map((name) => [name, unitVector(random, dim)]));
  const query = unitVector(random, dim);
  const provider = stubProvider(vectors);
  await embedWithCache(provider, names, null, { root });
  const back = await embedWithCache(provider, names, null, { root, cacheOnly: true });
  const original = names.map((name) => cosineSimilarity(query, vectors.get(name)));
  const stored = back.vectors.map((vector) => cosineSimilarity(query, vector));
  stored.forEach((score, index) => assert.ok(Math.abs(score - original[index]) < 1e-3, `${names[index]}: ${score} vs ${original[index]}`));
  const rank = (scores) => scores.map((score, index) => [score, index]).sort((left, right) => right[0] - left[0]);
  const before = rank(original);
  const after = rank(stored);
  before.forEach(([score, index], place) => {
    if (after[place][1] !== index) assert.ok(Math.abs(score - original[after[place][1]]) < 1e-3, `rank ${place} swapped two scores more than 1e-3 apart`);
  });
  const self = back.vectors.map((vector, index) => cosineSimilarity(vector, vectors.get(names[index])));
  self.forEach((score) => assert.ok(Math.abs(score - 1) < 1e-3));
  console.log(`# fixture: 50 x 1024 dims, vec file ${(await stat(filesOf(root, 'local').vec)).size} bytes (Float32 would be ${HEADER_BYTES + 50 * dim * 4})`);
});
