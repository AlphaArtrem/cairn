// Phase 36.6: archive chunks are embedded, inventory steps back for questions,
// and question words are stopwords.
//
// A benchmark on a real adopted store (~2,700 accepted records, 1,569 archive
// chunks) missed the top 3 on 18 of 35 questions. Three structural causes:
//
//   - archive chunks never had embeddings, so under reciprocal-rank fusion a
//     chunk that was lexical #1 lost to a record in both the lexical and the
//     embedding list even at lexical #30;
//   - imported script inventory ("Script `node scripts/x.mjs`: <purpose>") and
//     imported commits crowded natural-language questions out of the top;
//   - "did" and "does" leaked into queries as terms ("does" stemmed to "doe").
//
// See website/docs/project-memory/design/adoption-and-ranking.md, Ranking.
//
// Hermetic: discovery off, temp projects only, a stub command for embeddings
// (no model, no network).
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { queryTerms, rankLexical, STOPWORDS } from '../lib/memory/lexical.mjs';
import { searchMemory, warmEmbeddings } from '../lib/memory/operations.mjs';
import { queryIntent, inventoryExemptions } from '../lib/memory/query-intent.mjs';
import { recordMultipliers } from '../lib/memory/currency-rank.mjs';
import { defaultRetrievalConfig, normalizeRetrievalConfig, validateRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { searchFilter } from '../lib/memory/search.mjs';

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

// A record exactly as the scripts importer leaves it once accepted.
function scriptRecord(id, file, purpose, overrides = {}) {
  return accepted(id, {
    type: 'script',
    scope: 'command',
    subject: file,
    statement: `Script \`node ${file}\`: ${purpose}.`,
    evidence: [{ kind: 'file', ref: file, quote: purpose, observed_at: T0 }],
    tags: ['imported', 'script'],
    created_by: 'importer',
    confidence: 'low',
    ...overrides,
  });
}

// A record exactly as the git importer leaves it once accepted.
function commitRecord(id, sha, message, overrides = {}) {
  return accepted(id, {
    type: 'artifact',
    scope: 'repo',
    subject: `commit ${sha}`,
    statement: `Commit ${sha}: ${message}.`,
    evidence: [{ kind: 'commit', ref: sha, quote: message, observed_at: T0 }],
    tags: ['imported', 'git'],
    created_by: 'importer',
    confidence: 'low',
    as_of: '2026-08-01',
    ...overrides,
  });
}

function archiveChunk(id, fields) {
  return {
    id,
    kind: 'archive',
    doc: 'reports/2025-11-incident.md',
    section: 'Incident review',
    subject: 'incident review',
    statement: 'placeholder',
    as_of: '',
    ref: 'reports/2025-11-incident.md:1-3',
    evidence: [{ kind: 'file', ref: 'reports/2025-11-incident.md:1-3' }],
    doc_sha: 'sha256:fixture',
    ...fields,
  };
}

const toJsonl = (items) => (items.length === 0 ? '' : `${items.map((item) => JSON.stringify(item)).join('\n')}\n`);
const ids = (records) => records.map((record) => record.id);

// Counts concept groups per text: a stand-in for an embedding model. Each
// argument is a word-prefix; the vector has one count per concept.
const CONCEPT_EMBEDDER = `
import { readFileSync } from 'node:fs';
const concepts = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const input = JSON.parse(readFileSync(0, 'utf8'));
const vector = (text) => {
  const words = String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return concepts.map((stem) => words.filter((word) => word.startsWith(stem)).length);
};
process.stdout.write(JSON.stringify({ vectors: input.texts.map(vector) }));
`;
const CONCEPTS = ['replic', 'lag', 'failover'];

const embeddingsSettings = (extra = {}) => ({ enabled: true, provider: 'command', command: ['node', 'embed.mjs', 'concepts.json'], model: 'concept-stub', ...extra });

async function project({ records = [], chunks = [], policy = { version: 1 } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p36-r2-'));
  await initMemoryProject(root);
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), '', 'utf8');
  await writeFile(join(dir, 'policy.yaml'), JSON.stringify(policy), 'utf8');
  await writeFile(join(root, 'embed.mjs'), CONCEPT_EMBEDDER, 'utf8');
  await writeFile(join(root, 'concepts.json'), JSON.stringify(CONCEPTS), 'utf8');
  await writeArchiveIndex(root, chunks);
  return root;
}

async function writeArchiveIndex(root, chunks) {
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  await writeFile(join(root, '.mnema', 'cache', 'archive-index.jsonl'), toJsonl(chunks), 'utf8');
}

async function search(root, query, options = {}) {
  const result = await searchMemory(root, query, options);
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function warm(root) {
  const result = await warmEmbeddings(root);
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function readCache(root) {
  // The binary store's index: `slots` is the entry keys, `archive` the chunk map.
  const index = JSON.parse(await readFile(join(root, '.mnema', 'cache', 'embeddings', 'command.idx.json'), 'utf8'));
  return { vectors: index.slots, archive: index.archive };
}

const contributions = (result, id) => result.retrieval.results.find((item) => item.id === id)?.contributions.map((item) => item.adapter) ?? [];

// ---------------------------------------------------------------------------
// 1. Archive chunks are embedded

// Three records share one word each with the query, and the stub embedder
// finds each of them in the semantic list too; the chunk shares all three.
const INCIDENT = archiveChunk('mem_archive_000000000001', {
  subject: 'incident review',
  statement: 'The replica lagged for nine minutes after the failover.',
});
const WEAK = [
  accepted('mem_weak_pool', { subject: 'replica pool sizing', statement: 'The replica pool has three nodes behind the router.' }),
  accepted('mem_weak_job', { subject: 'reporting job', statement: 'The lagged reporting job waits five seconds.' }),
  accepted('mem_weak_drill', { subject: 'failover drill', statement: 'Failover drills run on the first Monday.' }),
];
const INCIDENT_QUERY = 'replica lagged after failover';
// Multipliers at 1 isolate fusion from the currency rules (archive 0.5, era 0.6).
const FLAT_CURRENCY = { archive: 1, era: 1 };

test('a warmed archive chunk that matches best lexically and semantically leads records that match weakly in both', async () => {
  const root = await project({
    records: WEAK,
    chunks: [INCIDENT],
    policy: { version: 1, retrieval: { currency: FLAT_CURRENCY, adapters: { embeddings: embeddingsSettings() } } },
  });

  // Before warm the chunk has no vector: lexical only, and the records that
  // appear in both lists lead it. No crash, and the chunk is still returned.
  const cold = await search(root, INCIDENT_QUERY);
  assert.notEqual(cold.records[0].id, INCIDENT.id, ids(cold.records).join(', '));
  assert.ok(ids(cold.records).includes(INCIDENT.id));
  assert.deepEqual(contributions(cold, INCIDENT.id), ['sqlite-fts']);

  const result = await warm(root);
  assert.equal(result.archive_chunks, 1);
  assert.equal(result.records, 3);

  const hot = await search(root, INCIDENT_QUERY);
  assert.equal(hot.records[0].id, INCIDENT.id, ids(hot.records).join(', '));
  assert.deepEqual(contributions(hot, INCIDENT.id).sort(), ['embeddings', 'sqlite-fts']);
});

test('embeddings warm reports archive chunks, prunes removed ones, and archive: false keeps them out', async () => {
  const second = archiveChunk('mem_archive_000000000002', { statement: 'The failover drill took four minutes.' });
  const policy = (archive) => ({ version: 1, retrieval: { adapters: { embeddings: embeddingsSettings(archive === undefined ? {} : { archive }) } } });
  const root = await project({ records: WEAK.slice(0, 2), chunks: [INCIDENT, second], policy: policy() });

  const first = await warm(root);
  assert.match(first.text, /^Embeddings warm \(command: 2 record\(s\), 2 archive chunk\(s\), 4 embedded;/);
  assert.equal(first.archive_chunks, 2);
  assert.equal(first.embedded, 4);
  const cache = await readCache(root);
  assert.equal(Object.keys(cache.vectors).length, 4);
  assert.deepEqual(Object.keys(cache.archive).sort(), [INCIDENT.id, second.id]);

  // Nothing changed: nothing embedded, nothing pruned.
  const again = await warm(root);
  assert.equal(again.embedded, 0);
  assert.equal(again.pruned, 0);

  // A chunk that left the index loses its vector; the record vectors stay.
  await writeArchiveIndex(root, [INCIDENT]);
  const pruned = await warm(root);
  assert.equal(pruned.archive_chunks, 1);
  assert.equal(pruned.pruned, 1);
  assert.match(pruned.text, /2 record\(s\), 1 archive chunk\(s\), 0 embedded, 1 pruned;/);
  const afterPrune = await readCache(root);
  assert.equal(Object.keys(afterPrune.vectors).length, 3);
  assert.deepEqual(Object.keys(afterPrune.archive), [INCIDENT.id]);

  // archive: false embeds no chunk, drops the ones already cached, and the
  // adapter never scores a chunk.
  await writeFile(join(root, '.mnema', 'policy.yaml'), JSON.stringify(policy(false)), 'utf8');
  const off = await warm(root);
  assert.equal(off.archive_chunks, 0);
  assert.equal(off.pruned, 1);
  const afterOff = await readCache(root);
  assert.equal(Object.keys(afterOff.vectors).length, 2);
  assert.equal(afterOff.archive, undefined);
  const result = await search(root, INCIDENT_QUERY);
  assert.ok(ids(result.records).includes(INCIDENT.id), 'the chunk is still found lexically');
  assert.deepEqual(contributions(result, INCIDENT.id), ['sqlite-fts']);
});

test('a cached chunk vector survives a search that embeds new records', async () => {
  const root = await project({
    records: WEAK.slice(0, 1),
    chunks: [INCIDENT],
    policy: { version: 1, retrieval: { adapters: { embeddings: embeddingsSettings() } } },
  });
  await warm(root);
  // A record added after the warm is embedded by the next search (as before),
  // and rewriting the cache keeps the chunk's vector and its manifest entry.
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl([...WEAK.slice(0, 1), WEAK[2]]), 'utf8');
  await search(root, INCIDENT_QUERY);
  const cache = await readCache(root);
  assert.equal(Object.keys(cache.vectors).length, 3);
  assert.deepEqual(Object.keys(cache.archive), [INCIDENT.id]);
});

test('retrieval.adapters.embeddings.archive is a validated boolean defaulting to true', () => {
  assert.equal(defaultRetrievalConfig().adapters.embeddings.archive, true);
  assert.equal(normalizeRetrievalConfig({ adapters: { embeddings: { enabled: true } } }).adapters.embeddings.archive, true);
  assert.equal(normalizeRetrievalConfig({ adapters: { embeddings: { enabled: true, archive: false } } }).adapters.embeddings.archive, false);
  assert.deepEqual(validateRetrievalConfig({ adapters: { embeddings: { archive: false } } }, '$.retrieval'), []);
  const codes = validateRetrievalConfig({ adapters: { embeddings: { archive: 'no' } } }, '$.retrieval').map((item) => `${item.code} ${item.path}`);
  assert.deepEqual(codes, ['policy.type $.retrieval.adapters.embeddings.archive']);
});

// ---------------------------------------------------------------------------
// 2. Imported inventory steps back for questions

// Eight script records that mention analysis and rpc, and the one accepted
// invariant that answers "which RPC do analysis scripts use".
const INVARIANT = accepted('mem_invariant_helius', {
  type: 'invariant',
  subject: 'rpc provider',
  statement: 'Every historical fetch is Helius, batched, never Triton.',
  tags: ['rpc', 'analysis', 'backfill'],
});
const SCRIPT_FILES = ['probe', 'compare', 'latency', 'summary', 'export', 'replay', 'audit', 'sample'];
const INVENTORY = SCRIPT_FILES.map((name, index) => scriptRecord(
  `mem_import_script_${index}`,
  `scripts/analysis/rpc-${name}.mjs`,
  `${name} rpc responses for the analysis and backfill scripts`,
));
const RPC_QUERY = 'Which RPC do the analysis and backfill scripts use?';

function lexicalOrder(records, query) {
  return ids(rankLexical(records.filter(searchFilter()), query).map((match) => match.record));
}

test('script inventory no longer crowds out the accepted invariant that answers the question', async () => {
  const records = [...INVENTORY, INVARIANT];
  assert.notEqual(lexicalOrder(records, RPC_QUERY)[0], INVARIANT.id, 'the fixture is a trap');
  const root = await project({ records });
  const result = await search(root, RPC_QUERY, { adapters: 'none', explain: true });
  assert.equal(result.records[0].id, INVARIANT.id, ids(result.records).join(', '));
  const demoted = result.records.find((record) => record.id === 'mem_import_script_0');
  assert.match(demoted.rank_reasons.join(' | '), /currency x0\.6 \(inventory\)/);
  assert.match(demoted.rank_reasons.join(' | '), /imported script inventory/);
});

test('naming a script or running one is not demoted', async () => {
  const records = [...INVENTORY, INVARIANT];
  const root = await project({ records });
  for (const query of ['run scripts/analysis/rpc-replay.mjs', 'how do I run rpc-replay.mjs', 'scripts/analysis/rpc-replay.mjs']) {
    const result = await search(root, query, { adapters: 'none', explain: true });
    assert.equal(result.records[0].id, 'mem_import_script_5', `${query}: ${ids(result.records).join(', ')}`);
    assert.doesNotMatch(result.records[0].rank_reasons.join(' | '), /inventory/, query);
  }
});

test('a hand-recorded script, a retired script, and a past question are not demoted', async () => {
  const currency = { ...defaultRetrievalConfig().currency };
  const names = (record, query) => recordMultipliers(record, currency, null, query).map((item) => item.name);
  assert.deepEqual(names(INVENTORY[0], RPC_QUERY), ['inventory']);
  assert.deepEqual(names(accepted('mem_hand_script', { type: 'script', scope: 'command', created_by: 'agent', tags: ['script'] }), RPC_QUERY), []);
  assert.deepEqual(names(scriptRecord('mem_import_script_retired', 'scripts/old.sh', 'old', { retired: true }), RPC_QUERY), []);
  // A script a person recorded by hand with the importer's id shape is still theirs.
  assert.deepEqual(names(scriptRecord('mem_hand_script_2', 'scripts/x.mjs', 'x', { created_by: 'human' }), RPC_QUERY), []);

  // A past question applies no multiplier at all.
  const root = await project({ records: [...INVENTORY, INVARIANT] });
  const past = await search(root, 'Which RPC did the analysis and backfill scripts use in 2025-11?', { adapters: 'none', explain: true });
  assert.ok(past.records.every((record) => !/inventory/.test(record.rank_reasons.join(' | '))));
});

test('inventory applies in full to a neutral question, not at half strength', async () => {
  const root = await project({ records: [...INVENTORY, INVARIANT] });
  const neutral = await search(root, RPC_QUERY, { adapters: 'none', explain: true });
  const present = await search(root, `What is the current rpc for the analysis and backfill scripts?`, { adapters: 'none', explain: true });
  assert.equal(neutral.retrieval.intent, 'neutral');
  assert.equal(present.retrieval.intent, 'present');
  const factor = (result) => result.retrieval.results.find((item) => item.id === 'mem_import_script_0').multiplier;
  assert.equal(factor(neutral), 0.6);
  assert.equal(factor(present), 0.6);
});

test('an imported commit is demoted for a question but not for one that asks about commits', async () => {
  const commit = commitRecord('mem_import_git_rpc', 'a1b2c3d4e5f6', 'Add the rpc client for the analysis scripts');
  const other = accepted('mem_rpc_client', { subject: 'rpc client', statement: 'The analysis scripts call one shared rpc client module.' });
  const records = [commit, other, ...INVENTORY.slice(0, 2)];
  const root = await project({ records });
  const names = async (query) => (await search(root, query, { adapters: 'none', explain: true })).records.find((record) => record.id === commit.id).rank_reasons.join(' | ');

  assert.match(await names('which change added the rpc client for the analysis scripts'), /inventory/);
  assert.doesNotMatch(await names('which commit added the rpc client'), /inventory/);
  assert.doesNotMatch(await names('commits that touched scripts/analysis/rpc-probe.mjs'), /inventory/);
  // Only the commit is exempt for a "commit" question; a script is not.
  const script = (await search(root, 'which commit added the rpc client', { adapters: 'none', explain: true })).records.find((record) => record.id === 'mem_import_script_0');
  assert.match(script.rank_reasons.join(' | '), /inventory/);
  // Hand-recorded artifacts are never inventory.
  assert.deepEqual(recordMultipliers(accepted('mem_note', { type: 'artifact', created_by: 'agent' }), defaultRetrievalConfig().currency, null, RPC_QUERY), []);
});

test('inventoryExemptions reads files, paths, run requests and commit questions from the raw query', () => {
  const cases = [
    ['Which RPC do the analysis scripts use?', { script: false, code: false, files: false, commit: false }],
    ['run scripts/analysis/rpc.mjs', { script: true, code: true, files: true, commit: true }],
    ['how do I run rpc-replay.mjs', { script: true, code: true, files: true, commit: true }],
    ['How do I run backfill-wallets', { script: true, code: true, files: false, commit: false }],
    ['run the analysis', { script: false, code: false, files: false, commit: false }],
    ['what does tools/check.sh do', { script: true, code: true, files: true, commit: true }],
    ['where is config.json read', { script: true, code: true, files: true, commit: true }],
    ['which commit added the rpc client', { script: false, code: false, files: false, commit: true }],
    ['recent commits', { script: false, code: false, files: false, commit: true }],
    ['what committed changes exist', { script: false, code: false, files: false, commit: false }],
    ['Which output files belong to check C4?', { script: false, code: false, files: true, commit: false }],
    ['Is the file.mjs. check done?', { script: true, code: true, files: true, commit: true }],
  ];
  for (const [query, expected] of cases) assert.deepEqual(inventoryExemptions(query), expected, `"${query}"`);
});

test('retrieval.currency.inventory defaults to 0.6 and is validated from 0.1 to 3', () => {
  assert.equal(defaultRetrievalConfig().currency.inventory, 0.6);
  assert.equal(normalizeRetrievalConfig({ currency: { trusted: 2 } }).currency.inventory, 0.6);
  assert.equal(normalizeRetrievalConfig({ currency: { inventory: 1 } }).currency.inventory, 1);
  assert.deepEqual(validateRetrievalConfig({ currency: { inventory: 3 } }, '$.retrieval'), []);
  const codes = (raw) => validateRetrievalConfig(raw, '$.retrieval').map((item) => `${item.code} ${item.path}`);
  assert.deepEqual(codes({ currency: { inventory: 0.05 } }), ['policy.type $.retrieval.currency.inventory']);
  assert.deepEqual(codes({ currency: { inventory: '0.6' } }), ['policy.type $.retrieval.currency.inventory']);
});

test('inventory: 1 turns the demotion off', async () => {
  const root = await project({ records: [...INVENTORY, INVARIANT], policy: { version: 1, retrieval: { currency: { inventory: 1 } } } });
  const result = await search(root, RPC_QUERY, { adapters: 'none' });
  assert.notEqual(result.records[0].id, INVARIANT.id);
});

// ---------------------------------------------------------------------------
// 3. Question words are stopwords

test('question words are dropped from query terms, including the ones the stemmer changes', () => {
  const f5 = queryTerms('What did the F5 check find?').terms;
  for (const word of ['what', 'did', 'doe', 'the']) assert.ok(!f5.includes(word), `${word} in ${f5}`);
  for (const word of ['f5', 'check', 'find']) assert.ok(f5.includes(word), `${word} missing from ${f5}`);
  assert.deepEqual(queryTerms('does it stop').terms, ['stop']);
  assert.deepEqual(queryTerms('Where would we have done this? Whose rule, and whether it holds').terms, ['rule', 'hold']);
  // Words whose stem is not the word ("does" -> "doe", "this" -> "thi",
  // "whose" -> "whos") are caught before they reach the scorer.
  for (const word of ['does', 'this', 'these', 'there', 'whose', 'where', 'whether', 'because', 'while']) {
    assert.deepEqual(queryTerms(`${word} cache`).terms, queryTerms('cache').terms, word);
  }
  // Stopwords are dropped only when something else remains.
  assert.deepEqual(queryTerms('what did you do').terms, ['you']);
  assert.deepEqual(queryTerms('did').terms, ['did']);
  for (const word of ['did', 'does', 'do', 'doing', 'done', 'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'can', 'could', 'should', 'would', 'will', 'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'whether']) {
    assert.ok(STOPWORDS.has(word), word);
  }
});

test('queryIntent still reads the raw question with these words', () => {
  assert.equal(queryIntent('does it stop'), 'present');
  assert.equal(queryIntent('What did the F5 check find?'), 'neutral');
  assert.equal(queryIntent('what does the importer do now'), 'present');
  assert.equal(queryIntent('what was done before the migration'), 'past');
  assert.equal(queryIntent('did we ever change the pool in 2025-11'), 'past');
  assert.equal(queryIntent('how do the workers stop'), 'neutral');
});
