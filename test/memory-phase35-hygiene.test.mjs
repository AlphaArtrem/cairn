// Phase 35.3: extraction hygiene.
//
// A pilot's first import produced 2,488 candidates from table rows, three
// near-identical copies of one fact from a single section, and cut docs off at
// the fact cap without saying so. This slice makes the rules import:
//
// - one record per data table (a command table keeps one script per row),
// - one candidate for near-identical statements of one type in one section,
// - a fact cap that scales with the doc and a truncation that is reported.
//
// See website/docs/project-memory/design/adoption-and-ranking.md.
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { readDocCoverage } from '../lib/memory/doc-coverage.mjs';
import { verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { extractRuleFacts, QUOTE_WORDS } from '../lib/memory/importers/doc-rules.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const NOW = new Date('2026-10-08T10:00:00Z');

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

async function fixtureProject(files, docImport) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-hygiene-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), ...(docImport ? { doc_import: docImport } : {}) };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return root;
}

async function importDocs(root) {
  const result = await runDocImport(root, { ai: 'off', now: NOW, env: cleanEnv() });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function inbox(root) {
  const text = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// A table of `count` data rows; row n is "/api/route-n | 40+n ms | 200+n ms".
function latencyTable(count) {
  const lines = ['| Endpoint | p50 | p99 |', '| --- | --- | --- |'];
  for (let n = 1; n <= count; n += 1) lines.push(`| /api/route-${n} | ${40 + n} ms | ${200 + n} ms |`);
  return lines;
}

// ---------------------------------------------------------------------------
// Tables: one record per data table

test('a 10-row data table is one draft that cites the whole table and starts with its lead-in', () => {
  const doc = ['# Benchmarks', '', 'Latency by endpoint on the staging stack:', '', ...latencyTable(10), ''].join('\n');
  const { drafts } = extractRuleFacts(doc);
  assert.equal(drafts.length, 1, drafts.map((draft) => draft.statement).join('\n'));
  const [draft] = drafts;
  assert.equal(draft.type, 'result');
  assert.ok(draft.statement.startsWith('Latency by endpoint on the staging stack: '), draft.statement);
  assert.ok(draft.statement.includes('Endpoint /api/route-1, p50 41 ms, p99 201 ms'), draft.statement);
  assert.ok(draft.statement.length <= 400, `${draft.statement.length} chars`);
  assert.match(draft.statement, /… \(\d+ more rows\)$/);
  // The header line is 5, the separator 6, the rows 7 to 16.
  assert.equal(draft.start, 5);
  assert.equal(draft.end, 16);
  assert.equal(draft.quote, 'Endpoint | p50 | p99');
  assert.ok(draft.quote.split(/\s+/).length <= QUOTE_WORDS);
  assert.equal(draft.subject, 'latency by endpoint on the staging stack: endpoint');
  assert.doesNotMatch(draft.subject, /benchmarks/i, 'the heading is never in the subject');
  assert.equal(draft.section, 'Benchmarks');
  // The count is exact: the rendered rows plus the omitted ones are the table.
  const shown = draft.statement.split('; ').length - 1; // the last piece is the tail
  assert.equal(Number(draft.statement.match(/\((\d+) more rows\)/)[1]), 10 - shown);
});

test('a short data table shows every row and no "more rows" tail; without a lead-in the headers lead', () => {
  const { drafts } = extractRuleFacts(['# Benchmarks', '', ...latencyTable(3), ''].join('\n'));
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].statement.startsWith('Endpoint, p50, p99: Endpoint /api/route-1'), drafts[0].statement);
  assert.ok(drafts[0].statement.includes('/api/route-3'));
  assert.doesNotMatch(drafts[0].statement, /more rows/);
});

test('a lead-in that is not directly above the table is not used', () => {
  const doc = ['# Benchmarks', '', 'Latency by endpoint on the staging stack:', '', 'Some other paragraph that sits between.', '', ...latencyTable(3), ''].join('\n');
  const table = extractRuleFacts(doc).drafts.find((draft) => draft.start === 7);
  assert.ok(table.statement.startsWith('Endpoint, p50, p99: '), table.statement);
});

test('a command table keeps one script fact per row', () => {
  const doc = [
    '# Commands',
    '',
    '| Command | Purpose |',
    '| --- | --- |',
    '| `make check` | validates the configuration files |',
    '| `make lint` | runs the linter over the sources |',
    '| `make ship` | publishes the release build |',
    '',
  ].join('\n');
  const { drafts } = extractRuleFacts(doc);
  assert.equal(drafts.length, 3);
  assert.deepEqual(drafts.map((draft) => draft.type), ['script', 'script', 'script']);
  assert.deepEqual(drafts.map((draft) => [draft.start, draft.end]), [[5, 5], [6, 6], [7, 7]]);
});

test('a one-row table is a single row fact, as before', () => {
  const doc = ['# Benchmarks', '', ...latencyTable(1), ''].join('\n');
  const { drafts } = extractRuleFacts(doc);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].start, 5);
  assert.equal(drafts[0].end, 5);
  assert.equal(drafts[0].statement, 'Endpoint: /api/route-1; p50: 41 ms; p99: 201 ms');
});

test('an imported data table is one candidate whose evidence verifies against the table lines', async () => {
  const root = await fixtureProject({ 'docs/bench.md': ['# Benchmarks', '', 'Latency by endpoint on the staging stack:', '', ...latencyTable(10), ''].join('\n') });
  const result = await importDocs(root);
  const records = await inbox(root);
  assert.equal(records.length, 1);
  assert.equal(result.appended, 1);
  assert.equal(records[0].evidence[0].ref, 'docs/bench.md:5-16');
  const verification = await verifyRecordEvidence(root, records[0], { now: NOW });
  assert.deepEqual(verification.evidence.map((entry) => entry.status), ['verified']);
});

// ---------------------------------------------------------------------------
// Near-duplicate merge

const BACKUP = 'restart the primary replica during the nightly backup window unless the owner has approved it';

test('three near-identical items in one section are one candidate with their evidence merged', async () => {
  const root = await fixtureProject({
    'docs/ops.md': [
      '# Operations',
      '',
      '## Backups',
      '',
      `- Never ${BACKUP}.`,
      `- Never ${BACKUP}!`,
      `- Never ${BACKUP.replace('during the', 'during a')}.`,
      '',
    ].join('\n'),
  });
  const result = await importDocs(root);
  const records = await inbox(root);
  assert.equal(records.length, 1, records.map((record) => record.statement).join('\n'));
  assert.deepEqual(records[0].evidence.map((item) => item.ref).sort(), ['docs/ops.md:5', 'docs/ops.md:6', 'docs/ops.md:7']);
  const doc = result.docs.find((item) => item.path === 'docs/ops.md');
  assert.equal(doc.near_duplicates_merged, 2);
  assert.equal(doc.facts, 1);
  assert.equal(result.totals.near_duplicates_merged, 2);
  // The longer statement is kept.
  assert.ok(records[0].statement.includes('during the nightly'), records[0].statement);
});

test('merged evidence holds at most three citations', async () => {
  const items = ['the', 'a', 'this', 'that'].map((word) => `- Never ${BACKUP.replace('during the', `during ${word}`)}.`);
  const root = await fixtureProject({ 'docs/ops.md': ['# Operations', '', ...items, ''].join('\n') });
  await importDocs(root);
  const records = await inbox(root);
  assert.equal(records.length, 1);
  assert.equal(records[0].evidence.length, 3);
});

test('the same near-identical statements in different sections stay separate', async () => {
  const root = await fixtureProject({
    'docs/ops.md': [
      '# Operations',
      '',
      '## Primary',
      '',
      `- Never ${BACKUP}.`,
      '',
      '## Secondary',
      '',
      `- Never ${BACKUP.replace('during the', 'during a')}.`,
      '',
    ].join('\n'),
  });
  const result = await importDocs(root);
  assert.equal((await inbox(root)).length, 2);
  assert.equal(result.docs[0].near_duplicates_merged ?? 0, 0);
});

test('near-identical statements of different types never merge', async () => {
  const root = await fixtureProject({
    'docs/ops.md': ['# Operations', '', `- Never ${BACKUP}.`, `- Always ${BACKUP}.`, ''].join('\n'),
  });
  await importDocs(root);
  const records = await inbox(root);
  assert.deepEqual(records.map((record) => record.type).sort(), ['invariant', 'trap']);
});

// ---------------------------------------------------------------------------
// Truncation is loud and scales with the doc

// `count` list items, each a distinct instruction. Item n is on line n + 2.
function gatewayDoc(count) {
  const items = [];
  for (let n = 1; n <= count; n += 1) items.push(`- Never reset gateway${n} during window${n} without approval.`);
  return ['# Gateways', '', ...items, ''].join('\n');
}

test('extractRuleFacts reports where it stopped and the cap it used', () => {
  const result = extractRuleFacts(gatewayDoc(30), { maxFacts: 10 });
  assert.equal(result.drafts.length, 10);
  // The first draft not taken is item 11, on line 13.
  assert.deepEqual(result.truncated, { at_line: 13, cap: 10 });
  assert.equal(extractRuleFacts(gatewayDoc(10), { maxFacts: 10 }).truncated, null, 'exactly at the cap is not truncated');
});

test('the cap scales with the length of the doc: one fact per 25 lines, at most 500', () => {
  // 402 lines: ceil(402 / 25) = 17 beats the configured 10.
  const long = extractRuleFacts(gatewayDoc(400), { maxFacts: 10 });
  assert.equal(long.drafts.length, 17);
  assert.deepEqual(long.truncated, { at_line: 20, cap: 17 });
  // A configured cap above the scaled one is kept.
  assert.equal(extractRuleFacts(gatewayDoc(400), { maxFacts: 40 }).truncated.cap, 40);
  // The scaled cap never passes 500.
  assert.equal(extractRuleFacts(gatewayDoc(12600), { maxFacts: 10 }).truncated.cap, 500);
});

test('an import names the line and cap of a truncated doc, is not complete, and a re-import adds nothing', async () => {
  const root = await fixtureProject({ 'docs/gateways.md': gatewayDoc(30), 'docs/small.md': '# Small\n\n- Never delete the staging bucket on Fridays.\n' }, { max_facts_per_doc: 10 });
  const first = await importDocs(root);
  const doc = first.docs.find((item) => item.path === 'docs/gateways.md');
  assert.deepEqual(doc.truncated, { at_line: 13, cap: 10 });
  assert.equal(doc.facts, 10);
  assert.equal(first.docs.find((item) => item.path === 'docs/small.md').truncated, undefined);
  assert.equal(first.totals.truncated_docs, 1);
  assert.match(first.text, /docs\/gateways\.md[^\n]*truncated at line 13 \(cap 10\)/);
  assert.match(first.text, /1 doc\(s\) truncated/);
  assert.equal(first.ok, true, 'a truncation is a warning, not a failure');

  const coverage = (await readDocCoverage(root)).docs;
  assert.equal(coverage['docs/gateways.md'].complete, false);
  assert.deepEqual(coverage['docs/gateways.md'].rules.truncated, { at_line: 13, cap: 10 });
  assert.equal(coverage['docs/small.md'].complete, true);
  const before = await inbox(root);
  assert.equal(before.length, 11);

  // Nothing changed: the doc is read again and reported again, but its
  // candidates have stable ids, so nothing is appended twice.
  const second = await importDocs(root);
  const again = second.docs.find((item) => item.path === 'docs/gateways.md');
  assert.equal(again.state, 'extracted', 'a truncated doc is revisited, not skipped as unchanged');
  assert.deepEqual(again.truncated, { at_line: 13, cap: 10 });
  assert.equal(second.appended, 0);
  assert.equal(second.totals.truncated_docs, 1);
  assert.equal(second.docs.find((item) => item.path === 'docs/small.md').state, 'unchanged');
  assert.equal((await inbox(root)).length, 11);
});

test('raising the cap lets the revisit read the rest of the doc', async () => {
  const root = await fixtureProject({ 'docs/gateways.md': gatewayDoc(30) }, { max_facts_per_doc: 10 });
  await importDocs(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify({ ...defaultPolicy(), doc_import: { max_facts_per_doc: 40 } }, null, 2)}\n`, 'utf8');
  const second = await importDocs(root);
  assert.equal(second.docs[0].truncated, undefined);
  assert.equal(second.totals.truncated_docs, 0);
  assert.equal((await inbox(root)).length, 30);
  assert.equal((await readDocCoverage(root)).docs['docs/gateways.md'].complete, true);
});
