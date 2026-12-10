// Phase 41.3: archived code dumps are inventory, and the top is diversified.
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { searchMemory } from '../lib/memory/operations.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { applyCurrency, inventoryKind } from '../lib/memory/currency-rank.mjs';
import { diversify, diversifyWithReasons, parseLineRef } from '../lib/memory/diversify.mjs';
import { defaultRetrievalConfig, normalizeRetrievalConfig, validateRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const NOW = new Date('2026-10-08T10:00:00Z');
const currency = defaultRetrievalConfig().currency;

const archive = (doc) => ({ id: `a_${doc}`, kind: 'archive', doc, section: 'x', subject: 'x' });

test('inventoryKind: an archived code file is code, prose and non-archive records are not', () => {
  assert.equal(inventoryKind(archive('reports/data/run.sh.txt')), 'code');
  assert.equal(inventoryKind(archive('reports/data/eval.py')), 'code');
  assert.equal(inventoryKind(archive('reports/c5-results.md')), null);
  assert.equal(inventoryKind({ id: 'r', kind: 'fact', doc: 'reports/data/run.sh.txt' }), null);
});

test('applyCurrency applies inventory to archived code unless the question names a script', () => {
  const pool = () => [{ record: archive('reports/data/run.sh.txt'), fused: 1, contributions: [] }];
  const asked = applyCurrency(pool(), 'present', currency, { query: 'Where does check C4 stand?' })[0];
  const names = asked.currency.applied.map((item) => item.name);
  assert.ok(names.includes('inventory'));
  assert.match(asked.currency.reasons.join(' '), /archived code \(run\.sh\.txt\)/);
  const named = applyCurrency(pool(), 'present', currency, { query: 'what does run.sh do' })[0];
  assert.equal(named.currency.applied.some((item) => item.name === 'inventory'), false);
});

const rec = (id, doc, lines) => ({ id, kind: 'archive', doc, ref: lines ? `${doc}:${lines}` : undefined });
const order = (list) => list.map((item) => item.id);

test('diversify moves overlapping citations of one file below the limit; neighbouring lines are separate facts', () => {
  const ranked = [rec('a', 'x.md', '10-12'), rec('b', 'x.md', '12-13'), rec('c', 'x.md', '13'), rec('d', 'y.md', '1-2'), rec('e', 'z.md', '1-2')];
  const { order: result, demoted } = diversifyWithReasons(ranked, { limit: 3, perSource: 10 });
  assert.deepEqual(order(result), ['a', 'c', 'd', 'b', 'e']);
  assert.deepEqual(demoted.map((item) => item.reason), ['same lines as a']);
  // Consecutive "Key: value" lines (5, 6, 7) are three facts, not one passage.
  const values = [rec('k1', 'state.md', '5'), rec('k2', 'state.md', '6'), rec('k3', 'state.md', '7')];
  assert.deepEqual(order(diversify(values, { limit: 3, perSource: 10 })), ['k1', 'k2', 'k3']);
});

test('diversify keeps distant ranges of one file, and entries without a line ref', () => {
  const far = [rec('a', 'x.md', '10-12'), rec('b', 'x.md', '40-41'), rec('c', 'y.md', '1-2')];
  assert.deepEqual(order(diversify(far, { limit: 3, perSource: 10 })), ['a', 'b', 'c']);
  const bare = [rec('a', 'x.md'), rec('b', 'x.md'), rec('c', 'x.md')];
  assert.deepEqual(order(diversify(bare, { limit: 3, perSource: 10 })), ['a', 'b', 'c']);
  assert.deepEqual(order(diversify([rec('a', 'x.md', '1-3'), rec('b', 'x.md', '2-3')], { limit: 2, perSource: 10, sameLines: false })), ['a', 'b']);
});

test('diversify reads accepted records by their first path:lines evidence', () => {
  const accepted = (id, ref) => ({ id, evidence: [{ kind: 'file', ref }] });
  const result = diversify([accepted('r1', 'docs/x.md:12-13'), accepted('r2', 'docs/x.md:12-13'), accepted('r3', 'docs/y.md:3')], { limit: 2, perSource: 10 });
  assert.deepEqual(order(result), ['r1', 'r3', 'r2']);
  assert.deepEqual(parseLineRef('docs/x.md:7'), { path: 'docs/x.md', start: 7, end: 7 });
  assert.equal(parseLineRef('docs/x.md'), null);
});

test('diversify caps one source at perSource in the first limit positions', () => {
  const ranked = [rec('d1', 'big.md', '1-2'), rec('d2', 'big.md', '20-21'), rec('d3', 'big.md', '40-41'), rec('d4', 'big.md', '60-61'), rec('o1', 'o1.md', '1-2'), rec('o2', 'o2.md', '1-2')];
  const { order: result, demoted } = diversifyWithReasons(ranked, { limit: 3, perSource: 2 });
  assert.deepEqual(order(result).slice(0, 3), ['d1', 'd2', 'o1']);
  assert.deepEqual(order(result).slice(3), ['d3', 'd4', 'o2']);
  assert.deepEqual(demoted.map((item) => item.reason), ['3rd from big.md', '4th from big.md']);
});

test('diversify drops nothing and leaves an unaffected list in order', () => {
  const ranked = [rec('a', 'x.md', '1-2'), rec('b', 'y.md', '1-2'), rec('c', 'z.md', '1-2'), rec('d', 'x.md', '1-2'), rec('e', 'x.md', '30-31')];
  assert.deepEqual(order(diversify(ranked, { limit: 5, perSource: 5 })), ['a', 'b', 'c', 'd', 'e'].filter((id) => id !== 'd').concat('d'));
  assert.deepEqual([...order(diversify(ranked, { limit: 3, perSource: 1 }))].sort(), ['a', 'b', 'c', 'd', 'e']);
  const plain = [rec('a', 'x.md', '1-2'), rec('b', 'y.md', '1-2'), rec('c', 'z.md', '1-2')];
  assert.deepEqual(order(diversify(plain, { limit: 2 })), ['a', 'b', 'c']);
  assert.deepEqual(order(diversify([], { limit: 3 })), []);
});

test('policy validates and defaults retrieval.diversity', () => {
  assert.deepEqual(defaultRetrievalConfig().diversity, { per_source: 3, same_lines: true });
  assert.deepEqual(validateRetrievalConfig({ diversity: { per_source: 10, same_lines: false } }, '$.retrieval'), []);
  for (const bad of [{ per_source: 0 }, { per_source: 11 }, { per_source: 1.5 }, { same_lines: 'yes' }, { other: 1 }, 3]) {
    assert.ok(validateRetrievalConfig({ diversity: bad }, '$.retrieval').length > 0, JSON.stringify(bad));
  }
  assert.deepEqual(normalizeRetrievalConfig({ diversity: { per_source: 4 } }).diversity, { per_source: 4, same_lines: true });
});

const PROSE = [
  '# C4 results: where the check stands',
  '',
  '## Verdict',
  '',
  'Where check C4 stands: the check passed on the live window.',
  '',
].join('\n');
const dump = (name) => [
  `# ${name} run script`,
  '',
  '## Steps',
  '',
  'where check C4 stands is printed by this script: check C4 stands where the check ran.',
  'check C4 check C4 check C4 where stands',
  '',
].join('\n');

test('end to end: a prose results chunk beats archived code dumps for "Where does check C4 stand?"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p41-div-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), doc_import: { classes: { archive: ['reports/**'], transient: [] } } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  const files = { 'reports/c4-results.md': PROSE, 'reports/data/run.sh.txt': dump('run'), 'reports/data/eval.py.txt': dump('eval') };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  const imported = await runDocImport(root, { ai: 'off', now: NOW, env: {}, paths: ['reports'] });
  assert.equal(imported.ok, true, imported.ok ? '' : JSON.stringify(imported.diagnostics));
  const found = await searchMemory(root, 'Where does check C4 stand?', { explain: true, limit: 3 });
  assert.equal(found.ok, true);
  assert.ok(found.records.slice(0, 3).some((record) => record.doc === 'reports/c4-results.md'), JSON.stringify(found.records.map((record) => record.doc)));
  const code = found.records.filter((record) => /\.txt$/.test(record.doc ?? ''));
  assert.ok(code.every((record) => record.rank_reasons.join(' ').includes('archived code')));
});

test('open_question records step back on normal queries unless open work is asked for', () => {
  const qRec = { id: 'q1', type: 'open_question', status: 'accepted', subject: 'cache TTL', statement: 'Should cache TTL be 60s?' };
  const plain = applyCurrency([{ record: qRec, fused: 1, contributions: [] }], 'present', currency, { query: 'What is the cache TTL?' })[0];
  assert.equal(plain.currency.applied.some((item) => item.name === 'open_question'), true);
  assert.equal(plain.currency.multiplier, 0.5);

  const asked = applyCurrency([{ record: qRec, fused: 1, contributions: [] }], 'present', currency, { query: 'What open questions exist for cache TTL?' })[0];
  assert.equal(asked.currency.applied.some((item) => item.name === 'open_question'), false);
  assert.equal(asked.currency.multiplier, 1);
});

test('archived file-list sections and shell command snippets count as inventory unless explicitly asked', () => {
  const filesChunk = { id: 'a1', kind: 'archive', doc: 'reports/c4.md', section: 'c4 results > files', subject: 'c4 results > files', statement: '- `outputs/c4.json`' };
  const shellChunk = { id: 'a2', kind: 'archive', doc: 'reports/c4.md', section: 'c4 results > evaluate', subject: 'c4 results > evaluate', statement: 'cd $C4 && node scripts/eval.mjs' };

  assert.equal(inventoryKind(filesChunk), 'files');
  assert.equal(inventoryKind(shellChunk), 'code');

  const neutralFiles = applyCurrency([{ record: filesChunk, fused: 1, contributions: [] }], 'neutral', currency, { query: 'Where does check C4 stand?' })[0];
  assert.equal(neutralFiles.currency.applied.some((item) => item.name === 'inventory'), true);

  const explicitFiles = applyCurrency([{ record: filesChunk, fused: 1, contributions: [] }], 'neutral', currency, { query: 'Which output files belong to check C4?' })[0];
  assert.equal(explicitFiles.currency.applied.some((item) => item.name === 'inventory'), false);

  const neutralShell = applyCurrency([{ record: shellChunk, fused: 1, contributions: [] }], 'neutral', currency, { query: 'Where does check C4 stand?' })[0];
  assert.equal(neutralShell.currency.applied.some((item) => item.name === 'inventory'), true);
});
