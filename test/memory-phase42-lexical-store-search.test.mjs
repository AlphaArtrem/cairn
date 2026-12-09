// Phase 42.7b: lexical ranking loads documents from the persistent store
// (cache/lexical-store.bin) and must answer exactly as in-memory tokenizing
// does. Hermetic: temp projects, no network.
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { LEXICAL_FIELD_COUNT, lexicalVersion, prepareCorpus, rankLexical } from '../lib/memory/lexical.mjs';
import { lexicalStorePath, lexicalStoreStats, openLexicalStore } from '../lib/memory/lexical-store.mjs';
import { searchMemory } from '../lib/memory/operations.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const fixtureDir = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures');
const FIXTURES = ['retrieval-eval.events.jsonl', 'retrieval-eval-large.events.jsonl', 'research-heavy.events.jsonl', 'smaller-project.events.jsonl'];

async function loadCorpus(file) {
  const text = await readFile(join(fixtureDir, file), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

const jsonl = (records) => (records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);

async function emptyProject() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-lexstore-search-'));
  await initMemoryProject(root, { now: new Date('2026-09-01T10:00:00Z') });
  return root;
}

async function fixtureProject(records) {
  const root = await emptyProject();
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(records.filter((record) => record.status !== 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(records.filter((record) => record.status === 'candidate')), 'utf8');
  return root;
}

const openStore = async (root, notes = []) => openLexicalStore(root, { version: await lexicalVersion(), fields: LEXICAL_FIELD_COUNT, notes });

const QUERIES = [
  'cache', 'migration', 'migrating the schema', 'dailyTipCeilingSol', 'daily tip ceiling', 'scripts/migrate.mjs',
  'src/format/numbers.ts', 'edit src/format/numbers.ts', 'regenerating the changelog', 'cache invalidation strategy',
  'what is the', '', '300', '2026 11 21', 'retired script warning', 'how do I run the tests before release',
  'which database does the service use for sessions', 'decision about retries and backoff', 'Daily Tip Ceiling Sol value',
  'mem_retrieval_0003', 'candidate warmup', 'rejected caching proposal', 'unknownterm zzzqqq', 'the live value of the ceiling',
  'deploy', 'owner approved', 'research findings summary',
];

function snapshot(records, queries, store, options) {
  const corpus = prepareCorpus(records, store ? { store } : undefined);
  return queries.map((query) => rankLexical(records, query, corpus, options).map((match) => ({ id: match.record.id, score: match.score })));
}

const OPTION_SETS = [undefined, { maxTerms: 3 }, { limit: 5 }];

test('ranking is identical without a store, with a cold store, and with a warm store', async () => {
  for (const file of FIXTURES) {
    const base = await loadCorpus(file);
    const queries = [...QUERIES, base[0].statement ?? '', ...base.slice(0, 4).map((record) => record.subject ?? '')];
    const root = await emptyProject();
    for (const options of OPTION_SETS) {
      const expected = snapshot(structuredClone(base), queries, null, options);

      const coldRoot = await emptyProject();
      const cold = await openStore(coldRoot);
      assert.deepEqual(snapshot(structuredClone(base), queries, cold, options), expected, `${file} cold ${JSON.stringify(options)}`);
      assert.equal(cold.dirty, true);
      assert.equal((await cold.persist()).written, true);

      const warm = await openStore(coldRoot);
      const writes = lexicalStoreStats().writes;
      assert.deepEqual(snapshot(structuredClone(base), queries, warm, options), expected, `${file} warm ${JSON.stringify(options)}`);
      assert.equal(warm.dirty, false, `${file}: every document came from the file`);
      assert.equal(lexicalStoreStats().writes, writes);
    }
    assert.ok(root);
  }
});

test('an edited statement gets a new key and scores like a fresh tokenization', async () => {
  const base = await loadCorpus('retrieval-eval.events.jsonl');
  const root = await emptyProject();
  const seed = await openStore(root);
  snapshot(structuredClone(base), ['cache'], seed);
  await seed.persist();

  const edited = structuredClone(base);
  edited[1].statement = 'Zebra crossing cache cache invalidation happens nightly; the zebra team owns it.';
  const queries = ['zebra', 'cache invalidation', 'zebra crossing cache'];
  const expected = snapshot(structuredClone(edited), queries, null);
  const warm = await openStore(root);
  assert.deepEqual(snapshot(structuredClone(edited), queries, warm), expected);
  assert.equal(warm.dirty, true, 'only the edited record was rebuilt');
  assert.ok(expected[0].some((match) => match.id === edited[1].id));
});

const searchIds = async (root, query) => (await searchMemory(root, query)).records.map((record) => record.id);

test('searchMemory creates the store, then a second run reads it and writes nothing', async () => {
  const records = await loadCorpus('retrieval-eval.events.jsonl');
  const root = await fixtureProject(records);
  const queries = ['cache invalidation strategy', 'migrating the schema', 'regenerating the changelog'];
  const first = [];
  for (const query of queries) first.push(await searchIds(root, query));
  assert.ok((await stat(lexicalStorePath(root))).size > 0);

  const bytes = await readFile(lexicalStorePath(root));
  const writes = lexicalStoreStats().writes;
  const second = [];
  for (const query of queries) second.push(await searchIds(root, query));
  assert.deepEqual(second, first);
  assert.equal(lexicalStoreStats().writes, writes);
  assert.deepEqual(await readFile(lexicalStorePath(root)), bytes);
});

test('MNEMA_LEXICAL_STORE=off never reads or writes the store', async () => {
  const records = await loadCorpus('retrieval-eval.events.jsonl');
  const root = await fixtureProject(records);
  const previous = process.env.MNEMA_LEXICAL_STORE;
  process.env.MNEMA_LEXICAL_STORE = 'off';
  try {
    const found = await searchIds(root, 'cache invalidation strategy');
    assert.ok(found.length > 0);
    await assert.rejects(stat(lexicalStorePath(root)), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) delete process.env.MNEMA_LEXICAL_STORE;
    else process.env.MNEMA_LEXICAL_STORE = previous;
  }
});

test('a corrupt store answers like no store and is rewritten valid', async () => {
  const records = await loadCorpus('retrieval-eval.events.jsonl');
  const root = await fixtureProject(records);
  const query = 'cache invalidation strategy';
  const previous = process.env.MNEMA_LEXICAL_STORE;
  process.env.MNEMA_LEXICAL_STORE = 'off';
  let expected;
  try {
    expected = await searchIds(root, query);
  } finally {
    if (previous === undefined) delete process.env.MNEMA_LEXICAL_STORE;
    else process.env.MNEMA_LEXICAL_STORE = previous;
  }

  await mkdir(dirname(lexicalStorePath(root)), { recursive: true });
  await writeFile(lexicalStorePath(root), Buffer.from('this is not a lexical store at all, just garbage bytes'));
  assert.deepEqual(await searchIds(root, query), expected);

  const notes = [];
  const reopened = await openStore(root, notes);
  assert.deepEqual(notes, []);
  assert.ok(reopened.size > 0);
});

// A real search mixes stored documents (id fast path) with freshly built ones
// in one prepareCorpus call; the frequency/postings merge must not change
// the corpus statistics or any answer.
test('a store holding half the records ranks the full set like no store', async () => {
  for (const file of FIXTURES) {
    const base = await loadCorpus(file);
    const queries = [...QUERIES, base[0].statement ?? '', ...base.slice(0, 4).map((record) => record.subject ?? '')];
    const root = await emptyProject();
    const seed = await openStore(root);
    prepareCorpus(structuredClone(base).filter((_, index) => index % 2 === 0), { store: seed });
    assert.equal((await seed.persist()).written, true);

    const mixed = await openStore(root);
    const records = structuredClone(base);
    const mixedCorpus = prepareCorpus(records, { store: mixed });
    assert.equal(mixed.dirty, true, `${file}: the other half was built fresh`);
    const plainCorpus = prepareCorpus(structuredClone(base));
    const sorted = (map) => [...map.entries()].sort(([left], [right]) => (left < right ? -1 : 1));
    assert.deepEqual(sorted(mixedCorpus.frequency), sorted(plainCorpus.frequency), `${file}: frequency`);
    assert.deepEqual(sorted(mixedCorpus.postings), sorted(plainCorpus.postings), `${file}: postings`);

    for (const options of OPTION_SETS) {
      const expected = snapshot(structuredClone(base), queries, null, options);
      const reopened = await openStore(root);
      assert.deepEqual(snapshot(structuredClone(base), queries, reopened, options), expected, `${file} mixed ${JSON.stringify(options)}`);
    }
  }
});

test('junk rows no record has are pruned while rows of superseded records survive', async () => {
  const records = await loadCorpus('retrieval-eval.events.jsonl');
  const root = await fixtureProject(records);
  const query = 'cache invalidation strategy';
  await searchIds(root, query);
  await searchMemory(root, query, { historical: true }); // builds rows for superseded records too

  const junk = Array.from({ length: 1200 }, (_, index) => `junk-${index}`);
  const session = await openStore(root);
  for (const key of junk) session.add(key, [['junkword'], [], [], [], []], []);
  assert.equal((await session.persist()).written, true);

  const extra = { ...records.find((record) => record.status === 'accepted'), id: 'mem_prune_extra', statement: 'a freshly accepted statement about pruning' };
  const events = join(root, '.mnema', 'events.jsonl');
  await writeFile(events, `${await readFile(events, 'utf8')}${JSON.stringify(extra)}\n`, 'utf8');
  const found = await searchIds(root, query);

  const reopened = await openStore(root);
  for (const key of junk) assert.equal(reopened.lookup(key), undefined);

  const writes = lexicalStoreStats().writes;
  const historical = (await searchMemory(root, query, { historical: true })).records.map((record) => record.id);
  assert.equal(lexicalStoreStats().writes, writes);
  assert.ok(historical.length > 0);

  const previous = process.env.MNEMA_LEXICAL_STORE;
  process.env.MNEMA_LEXICAL_STORE = 'off';
  try {
    assert.deepEqual(await searchIds(root, query), found);
  } finally {
    if (previous === undefined) delete process.env.MNEMA_LEXICAL_STORE;
    else process.env.MNEMA_LEXICAL_STORE = previous;
  }
});
