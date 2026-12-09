// Phase 42.7: the persistent lexical document store (cache/lexical-store.bin).
// Hermetic: temp projects, no network.
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { withCacheLock } from '../lib/memory/write-layer.mjs';
import { lexicalStoreKey, lexicalStorePath, lexicalStoreStats, openLexicalStore } from '../lib/memory/lexical-store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const OPTIONS = { version: 'v1', fields: 5 };

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-lexstore-'));
  await initMemoryProject(root, { now: new Date('2026-09-01T10:00:00Z') });
  return root;
}

const DOCS = {
  a: { sequences: [['alpha', 'beta', 'alpha'], [], ['gamma'], ['beta', 'beta'], ['delta', 'alpha']], ranges: [0, 5, 7, 9] },
  b: { sequences: [[], [], [], [], []], ranges: [] },
  c: { sequences: [['epsilon'], ['alpha'], [], ['zeta', 'eta', 'zeta'], []], ranges: [1, 2] },
};

async function seed(root, docs = DOCS, options = OPTIONS) {
  const store = await openLexicalStore(root, options);
  for (const [key, doc] of Object.entries(docs)) store.add(key, doc.sequences, doc.ranges);
  return { store, result: await store.persist() };
}

const decode = (store, found) => ({ sequences: found.sequences.map((ids) => [...ids].map((id) => store.token(id))), ranges: [...found.ranges] });

test('round trip returns the same sequences and ranges', async () => {
  const root = await project();
  const { result } = await seed(root);
  assert.deepEqual(result, { written: true, rows: 3 });
  const notes = [];
  const store = await openLexicalStore(root, { ...OPTIONS, notes });
  assert.equal(store.size, 3);
  assert.equal(store.dirty, false);
  assert.deepEqual(notes, []);
  for (const [key, doc] of Object.entries(DOCS)) {
    const found = store.lookup(key);
    assert.equal(found.sequences.length, 5);
    assert.deepEqual(decode(store, found), doc);
  }
  assert.equal(store.lookup('missing'), undefined);
  assert.equal(store.tokenId('alpha') !== undefined, true);
  assert.equal(store.tokenId('nope'), undefined);
  assert.equal(store.vocabSize, 7);
});

test('keys are deterministic and distinct', () => {
  assert.equal(lexicalStoreKey('hello'), lexicalStoreKey('hello'));
  assert.notEqual(lexicalStoreKey('hello'), lexicalStoreKey('hellp'));
  assert.match(lexicalStoreKey('hello'), /^[A-Za-z0-9_-]+$/);
});

test('a session in memory returns added docs before any persist', async () => {
  const root = await project();
  const store = await openLexicalStore(root, OPTIONS);
  store.add('a', DOCS.a.sequences, DOCS.a.ranges);
  assert.equal(store.size, 1);
  assert.equal(store.dirty, true);
  assert.deepEqual(decode(store, store.lookup('a')), DOCS.a);
  store.add('a', DOCS.c.sequences, DOCS.c.ranges);
  assert.deepEqual(decode(store, store.lookup('a')), DOCS.a, 'adding an existing key is a no-op');
});

test('a clean store persists nothing', async () => {
  const root = await project();
  const store = await openLexicalStore(root, OPTIONS);
  assert.deepEqual(await store.persist(), { written: false, rows: 0, reason: 'clean' });
  await assert.rejects(stat(lexicalStorePath(root)), { code: 'ENOENT' });
});

test('a version or fields mismatch is an empty store with one note, and persist rewrites it', async () => {
  const root = await project();
  await seed(root);
  for (const options of [{ version: 'v2', fields: 5 }, { version: 'v1', fields: 4 }]) {
    const notes = [];
    const store = await openLexicalStore(root, { ...options, notes });
    assert.equal(store.size, 0);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /another version; rebuilding/);
  }
  const store = await openLexicalStore(root, { version: 'v2', fields: 5, notes: [] });
  store.add('x', [['a'], [], [], [], []], []);
  assert.equal((await store.persist()).written, true);
  const notes = [];
  const again = await openLexicalStore(root, { version: 'v2', fields: 5, notes });
  assert.equal(again.size, 1);
  assert.deepEqual(notes, []);
});

test('corrupt files read as empty with a note and never throw', async () => {
  const root = await project();
  await seed(root);
  const good = await readFile(lexicalStorePath(root));
  const jsonLength = good.readUInt32LE(8);
  const withBytes = (mutate) => {
    const copy = Buffer.from(good);
    mutate(copy);
    return copy;
  };
  const rowOffsetPastData = () => {
    const header = JSON.parse(good.toString('utf8', 12, 12 + jsonLength));
    header.rows.a[0] = 1_000_000;
    const json = Buffer.from(JSON.stringify(header));
    const pad = (4 - ((12 + json.length) % 4)) % 4;
    const prefix = Buffer.alloc(12 + json.length + pad);
    good.copy(prefix, 0, 0, 8);
    prefix.writeUInt32LE(json.length, 8);
    json.copy(prefix, 12);
    const dataStart = 12 + jsonLength + ((4 - ((12 + jsonLength) % 4)) % 4);
    return Buffer.concat([prefix, good.subarray(dataStart)]);
  };
  const badJson = withBytes((buffer) => buffer.write('{{{{', 12, 'utf8'));
  const cases = {
    'bad magic': withBytes((buffer) => buffer.write('XXXX', 0, 'latin1')),
    'bad format version': withBytes((buffer) => buffer.writeUInt32LE(99, 4)),
    truncated: good.subarray(0, 10),
    'truncated data': good.subarray(0, good.length - 8),
    'json length past end': withBytes((buffer) => buffer.writeUInt32LE(good.length + 100, 8)),
    'invalid json': badJson,
    'row offset past data': rowOffsetPastData(),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    await writeFile(lexicalStorePath(root), bytes);
    const notes = [];
    const store = await openLexicalStore(root, { ...OPTIONS, notes });
    assert.equal(store.size, 0, name);
    assert.equal(notes.length, 1, name);
  }
});

test('an unchanged file parses once per process but sessions stay separate', async () => {
  const root = await project();
  await seed(root);
  const before = lexicalStoreStats();
  const first = await openLexicalStore(root, OPTIONS);
  const second = await openLexicalStore(root, OPTIONS);
  const after = lexicalStoreStats();
  assert.equal(after.parses - before.parses, 1);
  assert.equal(after.reads - before.reads, 1);
  first.add('new', [['q'], [], [], [], []], []);
  assert.equal(first.size, 4);
  assert.equal(second.size, 3);
  assert.equal(second.dirty, false);
  assert.equal(second.lookup('new'), undefined);
});

test('past maxRows only rows used this session are kept, and dead tokens go', async () => {
  const root = await project();
  await seed(root);
  const store = await openLexicalStore(root, OPTIONS);
  store.lookup('c');
  store.add('d', [['theta'], [], [], [], []], []);
  const result = await store.persist({ maxRows: 2 });
  assert.deepEqual(result, { written: true, rows: 2 });
  const bytes = await readFile(lexicalStorePath(root));
  const header = JSON.parse(bytes.toString('utf8', 12, 12 + bytes.readUInt32LE(8)));
  assert.deepEqual(Object.keys(header.rows).sort(), ['c', 'd']);
  assert.deepEqual([...header.vocab].sort(), ['alpha', 'epsilon', 'eta', 'theta', 'zeta']);
  const reopened = await openLexicalStore(root, OPTIONS);
  assert.deepEqual(decode(reopened, reopened.lookup('c')), DOCS.c);
});

test('a file another process wrote is not overwritten', async () => {
  const root = await project();
  await seed(root);
  const sessionA = await openLexicalStore(root, OPTIONS);
  const sessionB = await openLexicalStore(root, OPTIONS);
  sessionB.add('fromB', [['bee'], [], [], [], []], []);
  assert.equal((await sessionB.persist()).written, true);
  sessionA.add('fromA', [['ay'], [], [], [], []], []);
  const result = await sessionA.persist();
  assert.equal(result.written, false);
  assert.equal(result.reason, 'changed');
  const final = await openLexicalStore(root, OPTIONS);
  assert.notEqual(final.lookup('fromB'), undefined);
  assert.equal(final.lookup('fromA'), undefined);
});

test('a busy lock skips the write without throwing', async () => {
  const root = await project();
  const store = await openLexicalStore(root, OPTIONS);
  store.add('a', DOCS.a.sequences, DOCS.a.ranges);
  // The lock is re-entrant within one async call chain, so the holder runs in
  // its own chain and persist is called from outside it, like another process.
  let release;
  let acquired;
  const held = new Promise((resolve) => {
    acquired = resolve;
  });
  const holder = withCacheLock(root, 'lexical-store', () => new Promise((resolve) => {
    release = resolve;
    acquired();
  }));
  await held;
  const result = await store.persist({ lockWaitMs: 50 });
  release();
  await holder;
  assert.equal(result.written, false);
  assert.ok(result.reason);
  await assert.rejects(stat(lexicalStorePath(root)), { code: 'ENOENT' });
});

// Pruning: rows no record has any more are dropped once they outnumber the
// used rows and number at least 1,000.
const rowsOf = (count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, { sequences: [[`tok${index}`], [], [], [], []], ranges: [] }]));

async function reopenAndPersist(root, used, add) {
  const store = await openLexicalStore(root, OPTIONS);
  for (let index = 0; index < used; index += 1) store.lookup(`k${index}`);
  if (add) store.add('fresh', [['freshtok'], [], [], [], []], []);
  return { store, result: await store.persist() };
}

test('stale rows are pruned once they pass the floor and outnumber the used rows', async () => {
  const root = await project();
  await seed(root, rowsOf(1100));
  const { result } = await reopenAndPersist(root, 50, true);
  assert.deepEqual(result, { written: true, rows: 51 });
  const store = await openLexicalStore(root, OPTIONS);
  assert.equal(store.size, 51);
  assert.equal(store.vocabSize, 51);
  assert.equal(store.tokenId('tok60'), undefined);
  assert.notEqual(store.tokenId('freshtok'), undefined);
});

test('stale rows below the 1,000 floor are kept', async () => {
  const root = await project();
  await seed(root, rowsOf(900));
  const { result } = await reopenAndPersist(root, 50, true);
  assert.deepEqual(result, { written: true, rows: 901 });
});

test('nothing is pruned while used rows outnumber unused ones', async () => {
  const root = await project();
  await seed(root, rowsOf(2400));
  const { result } = await reopenAndPersist(root, 1300, true);
  assert.deepEqual(result, { written: true, rows: 2401 });
});
