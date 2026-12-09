// Phase 42.8: the embeddings query request and vector store read start before
// the lexical block, without changing any answer. Hermetic: temp projects,
// a command-provider script, and a loopback stub server; no real network.
import { mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRetrievalSession } from '../lib/memory/retrieval-adapters/index.mjs';
import { defaultRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { createEmbeddingsAdapter, createLocalProvider, embedWithCache } from '../lib/memory/retrieval-adapters/embeddings.mjs';
import { embeddingStoreReadStats, readBinaryStore } from '../lib/memory/retrieval-adapters/embeddings-store.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';

process.env.MNEMA_DISCOVERY = 'off';

let sequence = 0;
function record(subject, statement) {
  sequence += 1;
  return {
    id: `mem_prefetch_${String(sequence).padStart(4, '0')}`,
    type: 'decision',
    scope: 'project',
    status: 'accepted',
    created_at: `2026-11-${String(sequence % 28 + 1).padStart(2, '0')}T00:00:00Z`,
    subject,
    statement,
    tags: [],
    evidence: [{ ref: 'docs/notes.md:1', quote: '' }],
  };
}

const corpus = () => [
  record('daily tip ceiling', 'The daily tip ceiling is 2 SOL across all wallets.'),
  record('cache warmup', 'Warm the embedding cache before a release.'),
  record('release checklist', 'Run the release checklist and tag the build.'),
];

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-prefetch-'));
  await initMemoryProject(root);
  return root;
}

// Scripted adapter that logs its prefetch and search events in order.
function scripted(name, hits, events, { prefetch, available = { ok: true, detail: 'scripted' } } = {}) {
  return {
    name,
    kind: 'custom',
    weight: 1,
    async available() {
      return available;
    },
    ...(prefetch ? { prefetch: async (query) => { events.push(`prefetch:${name}:${query}`); await prefetch(); events.push(`prefetched:${name}`); } } : {}),
    async search() {
      events.push(`search:${name}`);
      return { hits };
    },
  };
}

test('prefetch runs for every adapter before any search starts, and changes no answer', async () => {
  const records = corpus();
  const hitsA = [{ id: records[0].id, score: 2 }, { id: records[1].id, score: 1 }];
  const hitsB = [{ id: records[1].id, score: 3 }];
  const run = async (withPrefetch) => {
    const events = [];
    const lead = scripted('lead', hitsA, events, withPrefetch ? { prefetch: async () => {} } : {});
    const slow = scripted('slow', hitsB, events, withPrefetch ? { prefetch: () => new Promise((resolve) => setTimeout(resolve, 15)) } : {});
    const session = createRetrievalSession({ root: tmpdir(), corpus: records, adapters: [lead, slow] });
    const ranked = await session.rank('alpha', records, { limit: 5 });
    return { events, ranked };
  };
  const plain = await run(false);
  const early = await run(true);

  const firstSearch = early.events.findIndex((event) => event.startsWith('search:'));
  assert.deepEqual(early.events.slice(0, firstSearch).sort(), ['prefetch:lead:alpha', 'prefetch:slow:alpha', 'prefetched:lead', 'prefetched:slow']);
  assert.deepEqual(early.events.slice(firstSearch), ['search:slow', 'search:lead'], 'start order is unchanged');
  assert.deepEqual(early.ranked.explain, plain.ranked.explain);
  assert.deepEqual(early.ranked.records.map((entry) => entry.id), plain.ranked.records.map((entry) => entry.id));
});

test('a slow availability check does not hold back the lead adapter, and changes no answer', async () => {
  const records = corpus();
  const hitsA = [{ id: records[0].id, score: 2 }];
  const hitsB = [{ id: records[1].id, score: 3 }];
  const run = async (withPrefetch) => {
    const events = [];
    const lead = scripted('lead', hitsA, events);
    const slow = scripted('slow', hitsB, events, withPrefetch ? { prefetch: async () => {} } : {});
    slow.available = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      events.push('available:slow');
      return { ok: true, detail: 'scripted' };
    };
    const session = createRetrievalSession({ root: tmpdir(), corpus: records, adapters: [lead, slow] });
    const ranked = await session.rank('alpha', records, { limit: 5 });
    return { events, ranked };
  };
  const plain = await run(false);
  const early = await run(true);

  assert.ok(early.events.indexOf('search:lead') < early.events.indexOf('available:slow'), 'lexical-side work starts before the slow check ends');
  assert.ok(early.events.indexOf('prefetch:slow:alpha') < early.events.indexOf('search:slow'));
  assert.deepEqual(early.ranked.records.map((entry) => entry.id), plain.ranked.records.map((entry) => entry.id));
});

test('a prefetch that throws or rejects is ignored, and an unavailable adapter is never prefetched', async () => {
  const records = corpus();
  const events = [];
  const throwing = { ...scripted('throwing', [{ id: records[0].id, score: 1 }], events), prefetch() { throw new Error('sync boom'); } };
  const rejecting = { ...scripted('rejecting', [{ id: records[1].id, score: 1 }], events), prefetch: async () => { throw new Error('async boom'); } };
  const down = scripted('down', [], events, { prefetch: async () => {}, available: { ok: false, reason: 'offline' } });
  const session = createRetrievalSession({ root: tmpdir(), corpus: records, adapters: [throwing, rejecting, down] });
  const ranked = await session.rank('alpha', records, { limit: 5 });

  assert.ok(events.includes('search:throwing') && events.includes('search:rejecting'));
  assert.equal(events.some((event) => event.includes('prefetch:down')), false);
  assert.deepEqual(ranked.explain.adapters.map((report) => `${report.name}:${report.status}`), ['throwing:used', 'rejecting:used', 'down:unavailable']);
  // The failure is not lost: it is a note on that adapter's report (--explain).
  const notesOf = (name) => ranked.explain.adapters.find((report) => report.name === name).notes ?? [];
  assert.ok(notesOf('throwing').some((note) => /prefetch failed: .*sync boom/.test(note)));
  assert.ok(notesOf('rejecting').some((note) => /prefetch failed: .*async boom/.test(note)));
});

async function commandSettings(root, label) {
  const log = join(root, `embed-${label}.log`);
  const script = join(root, `embed-${label}.mjs`);
  await writeFile(script, [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "const input = JSON.parse(readFileSync(0, 'utf8'));",
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(input.texts) + '\\n');`,
    'const vector = (text) => Array.from({ length: 26 }, (_, i) => [...text.toLowerCase()].filter((c) => c.charCodeAt(0) - 97 === i).length);',
    'process.stdout.write(JSON.stringify({ vectors: input.texts.map(vector) }));',
  ].join('\n'), 'utf8');
  const settings = { ...defaultRetrievalConfig().adapters.embeddings, enabled: true, provider: 'command', command: [process.execPath, script], model: 'toy', min_score: 0 };
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { settings, calls };
}

async function searchOnce(adapter, root, records, query, { prefetch }) {
  const context = { root, corpus: records };
  assert.equal((await adapter.available(context)).ok, true);
  if (prefetch) await adapter.prefetch(query, context);
  return adapter.search(query, records, { context, limit: 5 });
}

test('with a prefetch the query is embedded once, hits are identical, and a warm cache embeds no documents', async () => {
  const records = corpus();
  const query = 'daily tip ceiling release';
  const withRoot = await tempRoot();
  const withoutRoot = await tempRoot();
  const early = await commandSettings(withRoot, 'early');
  const plain = await commandSettings(withoutRoot, 'plain');

  const first = await searchOnce(createEmbeddingsAdapter(early.settings), withRoot, records, query, { prefetch: true });
  const reference = await searchOnce(createEmbeddingsAdapter(plain.settings), withoutRoot, records, query, { prefetch: false });
  assert.ok(first.hits.length > 0);
  assert.deepEqual(first.hits, reference.hits);

  const cold = await early.calls();
  assert.equal(cold.filter((texts) => texts.includes(query)).length, 1, 'the query is embedded exactly once');
  assert.equal(cold.length, 2, 'documents in their own call, the query in its own');

  const second = await searchOnce(createEmbeddingsAdapter(early.settings), withRoot, records, query, { prefetch: true });
  assert.deepEqual(second.hits, reference.hits);
  const warm = (await early.calls()).slice(2);
  assert.deepEqual(warm, [[query]], 'warm cache: only the query is embedded');
});

test('a prefetch for another query is not used', async () => {
  const records = corpus();
  const root = await tempRoot();
  const { settings, calls } = await commandSettings(root, 'other');
  const adapter = createEmbeddingsAdapter(settings);
  const context = { root, corpus: records };
  await adapter.available(context);
  await adapter.prefetch('first query', context);
  const output = await adapter.search('second query', records, { context, limit: 5 });
  assert.ok(output.hits.length > 0);
  const flat = (await calls()).flat();
  assert.equal(flat.filter((text) => text === 'second query').length, 1);
});

// A loopback ollama whose probe succeeds and whose embed endpoint always fails.
async function failingOllama() {
  const server = createServer((request, response) => {
    if (request.url === '/api/tags') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ models: [{ name: 'nomic-embed-text' }] }));
      return;
    }
    request.resume();
    response.statusCode = 500;
    response.end('broken');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { host: `127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }) };
}

test('a failed prefetched query embedding falls back to the local provider like a search without prefetch', async () => {
  const records = corpus();
  const query = 'daily tip ceiling';
  const stub = await failingOllama();
  const previous = process.env.OLLAMA_HOST;
  process.env.OLLAMA_HOST = stub.host;
  try {
    const settings = { ...defaultRetrievalConfig().adapters.embeddings, enabled: true, provider: 'auto', max_retries: 0, min_score: 0 };
    const withRoot = await tempRoot();
    const withoutRoot = await tempRoot();
    const early = await searchOnce(createEmbeddingsAdapter(settings), withRoot, records, query, { prefetch: true });
    const plain = await searchOnce(createEmbeddingsAdapter(settings), withoutRoot, records, query, { prefetch: false });
    assert.equal(plain.warnings.length, 1);
    assert.match(plain.warnings[0], /fell|used local|failed/);
    assert.deepEqual(early.warnings, plain.warnings);
    assert.deepEqual(early.notes, plain.notes);
    assert.deepEqual(early.hits, plain.hits);
    assert.ok(early.hits.length > 0);
  } finally {
    if (previous === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = previous;
    await stub.close();
  }
});

test('two concurrent reads of one store file parse it once', async () => {
  const root = await tempRoot();
  const provider = createLocalProvider();
  await embedWithCache(provider, ['alpha text', 'beta text'], null, { root });
  const base = join(root, '.mnema', 'cache', 'embeddings', provider.name);
  // Change the mtime so the memo from the write cannot serve the reads.
  const later = new Date(Date.now() + 5000);
  await utimes(`${base}.idx.json`, later, later);

  const before = embeddingStoreReadStats().parses;
  const [one, two] = await Promise.all([readBinaryStore(base, provider.key, []), readBinaryStore(base, provider.key, [])]);
  assert.equal(embeddingStoreReadStats().parses - before, 1);
  assert.equal(one.store, two.store);
  assert.equal(one.state, 'ok');
  await readBinaryStore(base, provider.key, []);
  assert.equal(embeddingStoreReadStats().parses - before, 1, 'a later read is served from the memo');
});
