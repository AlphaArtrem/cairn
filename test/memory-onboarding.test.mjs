// Phase 35.0: the onboarding acceptance fixture.
//
// A pilot adopted memory on a running project with about 60 human docs. The
// first import produced 6,610 candidates, mostly table rows and session
// handoff notes, and review ran oldest-first with one AI call per candidate
// (see website/docs/project-memory/design/adoption-and-ranking.md).
//
// This file adopts a small generic project (scripts/fixtures/memory-onboarding)
// end to end with no model: init, doc import with AI off, auto-review with no
// provider, then search. The first test passes today and pins that the fixture
// imports. The acceptance tests are written against the design contracts and
// carry `todo` naming the slice that enables each; node:test reports a todo
// failure without failing the run. When a slice lands, delete its `todo`.
//
// Hermetic: discovery off, a temp copy of the fixture, no network, no model.
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject, readMemoryCorpus } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { searchMemory } from '../lib/memory/operations.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { validateMemoryRecords } from '../lib/memory/validate.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const FIXTURE = fromRepoRoot('test', 'fixtures', 'memory-onboarding', 'project');
const NOW = new Date('2026-10-08T10:00:00Z');
const REPORT = 'reports/2025-12-benchmark.md';

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

async function jsonlOf(root, name) {
  const text = await readFile(join(root, '.mnema', name), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Copies the fixture, initialises memory, writes the policy (`docImport` is
// the extra doc_import config a test needs), imports every doc with AI off,
// and, with `review`, runs auto-review with no AI provider.
async function adopt({ docImport, review = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-onboarding-'));
  await cp(FIXTURE, root, { recursive: true });
  await initMemoryProject(root, { now: NOW });
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const policy = { ...defaultPolicy() };
  if (docImport) policy.doc_import = { ...policy.doc_import, ...docImport };
  await writeFile(policyPath, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');

  const imported = await runDocImport(root, { paths: ['docs', 'reports'], ai: 'off', now: NOW, env: cleanEnv() });
  assert.equal(imported.ok, true, imported.ok ? '' : JSON.stringify(imported.diagnostics));
  const reviewed = review ? await runAutoReview(root, { noAi: true, now: NOW, env: cleanEnv() }) : null;
  if (reviewed) assert.equal(reviewed.ok, true, reviewed.ok ? '' : JSON.stringify(reviewed.diagnostics));
  return { root, imported, reviewed };
}

// Every record the project holds: accepted ledger plus inbox candidates.
async function allRecords(root) {
  return [...await jsonlOf(root, 'events.jsonl'), ...await jsonlOf(root, 'inbox.jsonl')];
}

function citedDocs(record) {
  return (record.evidence ?? []).map((item) => String(item.ref ?? '').replace(/:\d+(-\d+)?$/, ''));
}

// Line numbers a record cites in one doc.
function citedLines(record, doc) {
  const lines = [];
  for (const item of record.evidence ?? []) {
    const match = String(item.ref ?? '').match(/^(.*?):(\d+)(?:-(\d+))?$/);
    if (!match || match[1] !== doc) continue;
    const start = Number(match[2]);
    const end = match[3] ? Number(match[3]) : start;
    for (let line = start; line <= end; line += 1) lines.push(line);
  }
  return lines;
}

// 1-based line numbers of the table data rows of a doc: the rows under a
// header and separator, not the header or separator themselves.
async function tableDataLines(root, doc) {
  const text = await readFile(join(root, doc), 'utf8');
  const rows = [];
  let seen = 0; // rows seen in the current table
  let inBody = false;
  text.split('\n').forEach((line, index) => {
    if (!/^\s*\|/.test(line)) {
      seen = 0;
      inBody = false;
      return;
    }
    seen += 1;
    if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) inBody = seen === 2;
    else if (inBody) rows.push(index + 1);
  });
  return rows;
}

// Every heading's text in a doc.
async function headingsOf(root, doc) {
  const text = await readFile(join(root, doc), 'utf8');
  return text.split('\n').flatMap((line) => {
    const match = line.match(/^#{1,6}\s+(.+?)\s*$/);
    return match ? [match[1]] : [];
  });
}

// ---------------------------------------------------------------------------
// Smoke

test('the onboarding fixture imports with AI off, produces candidates, and the ledger validates', async () => {
  const { root, imported } = await adopt();
  assert.equal(imported.ai_calls ?? 0, 0, 'no model call');
  const inbox = await jsonlOf(root, 'inbox.jsonl');
  assert.ok(inbox.length > 0, 'candidates are produced');
  assert.deepEqual(validateMemoryRecords(await allRecords(root), { requireSupersessionBacklinks: false }), []);
  const corpus = await readMemoryCorpus(root);
  assert.ok(corpus.records.length > 0);
});

// ---------------------------------------------------------------------------
// Acceptance: written against the contracts in adoption-and-ranking.md

test('an archive report yields no per-row records and is indexed as dated section chunks', async () => {
  const { root } = await adopt({ docImport: { classes: { archive: ['reports/**'] } } });
  const rows = await tableDataLines(root, REPORT);
  assert.ok(rows.length >= 24, `the fixture report has 8+ rows in each of three tables: ${rows.length}`);

  // The report is archive-class: no record cites it at all, let alone one row.
  for (const record of await allRecords(root)) {
    const lines = citedLines(record, REPORT);
    assert.ok(lines.length !== 1 || !rows.includes(lines[0]), `${record.id} cites the single data row at line ${lines[0]}`);
  }

  // The report is indexed as archive chunks dated by its own "Measured" line.
  const indexText = await readFile(join(root, '.mnema', 'cache', 'archive-index.jsonl'), 'utf8');
  const chunks = indexText.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((chunk) => chunk.doc === REPORT);
  assert.ok(chunks.length > 0, 'the report has archive chunks');
  assert.ok(chunks.length < rows.length, `chunks are sections, not rows: ${chunks.length}`);
  for (const chunk of chunks) {
    assert.equal(chunk.kind, 'archive');
    assert.equal(chunk.as_of, '2025-12-14');
    assert.match(chunk.ref, /^reports\/2025-12-benchmark\.md:\d+-\d+$/);
  }
});

// The same report in the default class (no archive glob): its tables are
// facts to review, so each table becomes one record, not one per row (35.3).
test('a table in a default doc becomes one record, not one per row', async () => {
  const { root } = await adopt();
  const rows = await tableDataLines(root, REPORT);
  for (const record of await allRecords(root)) {
    const lines = citedLines(record, REPORT);
    assert.ok(lines.length !== 1 || !rows.includes(lines[0]), `${record.id} cites the single data row at line ${lines[0]}`);
  }
});

test('the transient handoff is skipped', async () => {
  const { root, imported } = await adopt({ docImport: { classes: { transient: ['docs/handoff.md'] } } });
  for (const record of await allRecords(root)) {
    assert.ok(!citedDocs(record).includes('docs/handoff.md'), `record cites the handoff: ${record.id}`);
  }
  const entry = imported.docs.find((doc) => doc.path === 'docs/handoff.md');
  assert.ok(entry, 'the import report lists the handoff');
  assert.equal(entry.state, 'skipped');
  assert.match(entry.reason, /transient/);
  assert.match(imported.text, /docs\/handoff\.md[^\n]*transient/);
});

test('facts from the stamped live-state section are accepted without AI', async () => {
  const { root, reviewed } = await adopt({ docImport: { trusted_sections: [{ doc: 'docs/state.md' }] }, review: true });
  assert.equal(reviewed.ai_calls, 0, 'no model call');

  const ledger = await jsonlOf(root, 'events.jsonl');
  const fact = ledger.find((record) => /worker pool size/i.test(record.statement) && /\b12\b/.test(record.statement));
  assert.ok(fact, 'the worker-pool-size-12 fact is accepted');
  assert.equal(fact.status, 'accepted');
  assert.equal(fact.trusted?.doc, 'docs/state.md');
  assert.match(fact.trusted?.heading ?? '', /^Service limits/);
  assert.match(fact.trusted?.stamp ?? '', /a1b2c3d/);
  assert.match(fact.trusted?.verified_at ?? '', /^2026-01-10/);
  assert.ok(!fact.as_of, 'a trusted fact is current: no era');
  assert.match(fact.review.auto_review.reason, /trusted_section/);

  // The change-log row is not in the stamped section: it is not trusted.
  for (const record of ledger.filter((item) => item.trusted)) {
    assert.match(record.section ?? '', /Service limits/, `only the stamped section is trusted: ${record.id}`);
  }
});

test('a stale heading is never in a subject', async () => {
  const { root } = await adopt();
  const headings = [];
  for (const doc of ['docs/state.md', 'docs/history.md', 'docs/handoff.md', 'docs/traps.md', REPORT]) {
    headings.push(...await headingsOf(root, doc));
  }
  assert.ok(headings.length >= 10);
  const records = await allRecords(root);
  assert.ok(records.length > 0);
  for (const record of records) {
    const subject = record.subject.toLowerCase();
    for (const heading of headings) {
      assert.ok(!subject.includes(heading.toLowerCase()), `subject "${record.subject}" contains the heading "${heading}"`);
    }
  }
});

test('a search for the current value returns the stamped value first', async () => {
  const { root } = await adopt({ docImport: { trusted_sections: [{ doc: 'docs/state.md' }] }, review: true });
  // What the pool size was before today, as an import of the era docs holds
  // it: the November snapshot (4) and the change-log row (8), both older than
  // the stamp. Era docs call their own values "current", so these are
  // lexically stronger for the query than the stamped record's plain "Worker
  // pool size: 12". They carry no `as_of`: a "2025-11 snapshot" heading or a
  // table row gives the importer no era to read (with `as_of` set, today's
  // ranking already puts the stamped value first, so only the no-era case is a
  // guard). The stamped value must win on being trusted (x1.3) alone. They are
  // written directly so the contract does not depend on how the importer reads
  // those tables; the stamped record itself comes from the import, so this
  // test also needs the trusted section of slice 35.4.
  const old = (id, subject, statement, ref, quote) => ({
    schema_version: 'project-memory.event.v1',
    id,
    type: 'result',
    scope: 'project',
    subject,
    statement,
    status: 'accepted',
    valid_from: '2026-01-11T00:00:00Z',
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref, quote, observed_at: '2026-01-11T00:00:00Z' }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: '2026-01-11T00:00:00Z' },
    tags: ['doc-fact'],
    created_by: 'importer',
    created_at: '2026-01-11T00:00:00Z',
  });
  const history = old('mem_history_pool_4', 'current worker pool size', 'The current worker pool size is 4 workers (worker pool size 4).', 'docs/history.md:8', '| Worker pool size | 4 |');
  const changeLog = old('mem_changelog_pool_8', 'current worker pool size', 'Current worker pool size: 8 after the change', 'docs/state.md:12', '| 2026-01-05 | APPLIED | worker pool size 8 → 12 |');
  const ledgerPath = join(root, '.mnema', 'events.jsonl');
  await writeFile(ledgerPath, `${await readFile(ledgerPath, 'utf8')}${JSON.stringify(history)}\n${JSON.stringify(changeLog)}\n`, 'utf8');

  const result = await searchMemory(root, 'current worker pool size', {});
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  const ids = result.records.map((record) => record.id);
  const top = result.records[0];
  assert.ok(top, 'there is an answer');
  assert.match(top.statement, /\b12\b/, `top result: ${top.statement}`);
  assert.ok(citedDocs(top).includes('docs/state.md'));
  for (const older of ['mem_history_pool_4', 'mem_changelog_pool_8']) {
    const at = ids.indexOf(older);
    assert.ok(at === -1 || at > 0, `${older} ranks below the stamped value`);
  }
});

// Phase 36.5: the stamped section's value-stating sub-heading ("### Roster — 12
// workers since 2026-01-05: ...") is a live fact, so the count has an answer
// even though headings are metadata. (The question names the roster: "the pool"
// also matches the short "Worker pool size: 12" line, an equally right answer.)
test('a question the stamped sub-heading answers returns it first', async () => {
  const { root, reviewed } = await adopt({ docImport: { trusted_sections: [{ doc: 'docs/state.md' }] }, review: true });
  assert.equal(reviewed.ai_calls, 0, 'no model call');
  const result = await searchMemory(root, 'how many workers are on the roster now', {});
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  const top = result.records[0];
  assert.ok(top, 'there is an answer');
  assert.equal(top.statement, 'Roster — 12 workers since 2026-01-05: eight general plus four batch');
  assert.equal(top.trusted?.doc, 'docs/state.md');
  assert.deepEqual(citedLines(top, 'docs/state.md'), [9]);
});
