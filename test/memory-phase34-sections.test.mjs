// Phase 34.9: a section heading is metadata, never the subject.
//
// The doc importer used to put the nearest heading in front of every
// rule-extracted fact's subject. In a pilot, the current-state row became a
// record titled "roster - 29 wallets ... since 2026-09-23" after the doc's
// heading changed to "Roster - 11 wallets since 2026-10-02". The quote was
// still true, so no quote check retired it, and the stale heading in the
// subject made a wrong number look current and rank highly. Fact ids are the
// type plus the statement, so a re-import with the same statement kept the old
// subject forever.
//
// Now the subject is the statement's own lead, the heading path is a separate
// `section` field that search indexes lightly, and a re-import keeps `section`
// current: a renamed heading is re-anchored in place, and a heading whose date
// changed is reported instead (its facts may describe an older version).
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject, readMemoryCorpus } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { rankLexical } from '../lib/memory/lexical.mjs';
import { validateMemoryRecord, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { extractRuleFacts } from '../lib/memory/importers/doc-rules.mjs';
import { sectionLabel } from '../lib/memory/importers/doc-parse.mjs';
import { SECTION_MAX_CHARS } from '../lib/memory/schema.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const T0 = '2026-09-20T10:00:00Z';
const NOW = new Date('2026-10-08T10:00:00Z');

function accepted(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'invariant',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/ops.md:5', quote: 'cited text', observed_at: T0 }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    tags: ['doc-fact'],
    created_by: 'importer',
    created_at: T0,
    ...overrides,
  };
}

function candidate(id, overrides = {}) {
  return {
    ...accepted(id, overrides),
    status: 'candidate',
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
  };
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

async function fixtureProject({ records = [], inbox = [], files = {}, policy = { version: 1 } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p34-sections-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return root;
}

async function jsonlOf(root, name) {
  const text = await readFile(join(root, '.mnema', name), 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------
// Rule extraction: the heading is metadata

// The heading words ("zebra", "protocol", "handbook") appear in no statement,
// so any of them showing up in a subject or a fallback statement came from the
// heading. The command-table row without a description, the headingless-lead
// code block, and the ordered procedure are the shapes that used to borrow it.
const HANDBOOK = [
  '# Handbook',
  '',
  '## Zebra Protocol',
  '',
  '- Never restart the primary replica during a backup window.',
  '',
  'Agents must always page the owner before changing a limit.',
  '',
  '| Command | Purpose |',
  '| --- | --- |',
  '| `make check` | validates the configuration files |',
  '| `make lint` |  |',
  '',
  '```bash',
  'npm run build',
  '```',
  '',
  '1. Run `make prepare`.',
  '2. Run `make ship`.',
  '',
].join('\n');

test('an imported rule fact never carries its heading in the subject and keeps it as section', () => {
  const { drafts } = extractRuleFacts(HANDBOOK);
  const kinds = new Set(drafts.map((draft) => draft.type));
  for (const type of ['trap', 'invariant', 'script', 'workflow']) assert.ok(kinds.has(type), `a ${type} fact is extracted: ${[...kinds]}`);
  assert.ok(drafts.length >= 6, `list, paragraph, two table rows, code block, and procedure: ${drafts.length}`);
  for (const draft of drafts) {
    assert.doesNotMatch(draft.subject, /zebra|protocol|handbook/i, `subject of "${draft.statement}"`);
    assert.doesNotMatch(draft.statement, /zebra|protocol|handbook|Command for|Documented command/i, `statement of "${draft.statement}"`);
    assert.equal(draft.section, 'Handbook > Zebra Protocol', draft.statement);
  }
  // The subject is the statement's own lead.
  const list = drafts.find((draft) => /primary replica/.test(draft.statement));
  assert.equal(list.subject, 'never restart the primary replica during a backup');
});

test('a command fallback is built from the commands themselves, never from the heading', () => {
  const { drafts } = extractRuleFacts(HANDBOOK);
  const code = drafts.find((draft) => /npm run build/.test(draft.statement));
  assert.equal(code.statement, '`npm run build`');
  const bareRow = drafts.find((draft) => /make lint/.test(draft.statement));
  assert.equal(bareRow.statement, 'Command: `make lint`', 'the row falls back to its own column header');
  const described = drafts.find((draft) => /make check/.test(draft.statement));
  assert.equal(described.statement, 'validates the configuration files: `make check`');
  const procedure = drafts.find((draft) => draft.type === 'workflow' && /make ship/.test(draft.statement));
  assert.equal(procedure.statement, '1. Run `make prepare`. 2. Run `make ship`.');
  assert.doesNotMatch(procedure.subject, /zebra|protocol/i);
});

test('a lead-in sentence still describes a command block, and the section path is bounded', () => {
  const { drafts } = extractRuleFacts('# Guide\n\n## Release\n\nShip the bundle like this:\n\n```sh\nmake ship\n```\n');
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].statement, 'Ship the bundle like this: `make ship`');
  assert.equal(drafts[0].section, 'Guide > Release');

  const long = Array.from({ length: 12 }, (_, index) => `Heading level ${index} with some descriptive words`);
  const label = sectionLabel(long);
  assert.ok(label.length <= SECTION_MAX_CHARS, `bounded: ${label.length}`);
  assert.ok(label.endsWith(long.at(-1)), 'the nearest heading survives');
  assert.ok(!label.includes(long[0]), 'the left-most parts go first');
  assert.equal(sectionLabel([]), '');
  assert.equal(sectionLabel(['Only']), 'Only');
});

test('imported candidates store the section, validate, and keep the old subject rule out', async () => {
  const root = await fixtureProject({ files: { 'docs/handbook.md': HANDBOOK } });
  const imported = await runDocImport(root, { paths: ['docs/handbook.md'], ai: 'off', now: NOW });
  assert.equal(imported.ok, true, imported.ok ? '' : JSON.stringify(imported.diagnostics));
  const inbox = await jsonlOf(root, 'inbox.jsonl');
  assert.ok(inbox.length >= 6);
  for (const record of inbox) {
    assert.equal(record.section, 'Handbook > Zebra Protocol', record.statement);
    assert.doesNotMatch(record.subject, /zebra|protocol|handbook/i, record.subject);
  }
  assert.deepEqual(validateMemoryRecords(inbox, { requireSupersessionBacklinks: false }), []);
});

// ---------------------------------------------------------------------------
// Schema

test('validate rejects a multi-line, empty, or over-long section and accepts a bounded one', () => {
  const ok = candidate('mem_ok', { section: 'Operations > Service limits' });
  assert.deepEqual(validateMemoryRecord(ok), []);
  assert.deepEqual(validateMemoryRecord(candidate('mem_none')), [], 'the field is optional');

  const bad = (section) => validateMemoryRecord(candidate('mem_bad', { section })).map((item) => item.code);
  assert.deepEqual(bad('first line\nsecond line'), ['schema.section']);
  assert.deepEqual(bad('x'.repeat(SECTION_MAX_CHARS + 1)), ['schema.section']);
  assert.deepEqual(bad(''), ['schema.section']);
  assert.deepEqual(bad(7), ['schema.section']);
  assert.deepEqual(validateMemoryRecord(candidate('mem_edge', { section: 'x'.repeat(SECTION_MAX_CHARS) })), []);
});

// ---------------------------------------------------------------------------
// Search

test('search finds a fact by its heading words, but a subject match outranks a section match', () => {
  const bySubject = accepted('mem_by_subject', {
    subject: 'quota for the worker pool',
    statement: 'The worker pool holds eight connections at most.',
    section: 'Operations > Capacity',
  });
  const bySection = accepted('mem_by_section', {
    subject: 'never raise the pool above eight connections',
    statement: 'Raising the pool above eight connections exhausts the database.',
    section: 'Operations > Quota policy',
  });
  const unrelated = accepted('mem_unrelated', {
    subject: 'nightly backup window',
    statement: 'Backups run at 02:00 and take about ten minutes.',
    section: 'Operations > Backups',
  });
  const ranked = rankLexical([unrelated, bySection, bySubject], 'quota').map((match) => match.record.id);
  assert.deepEqual(ranked, ['mem_by_subject', 'mem_by_section'], 'the section match is found, and ranks below the subject match');
});

// ---------------------------------------------------------------------------
// Re-import

const OPS_V1 = [
  '# Operations',
  '',
  '## Service limits',
  '',
  '- Never raise the worker pool above eight connections.',
  '- Always drain the queue before a restart.',
  '- Agents must page the owner before changing a limit.',
  '',
].join('\n');

const QUOTES = {
  pool: 'Never raise the worker pool above eight connections.',
  drain: 'Always drain the queue before a restart.',
  page: 'Agents must page the owner before changing a limit.',
};

function citing(quote, line) {
  return [{ kind: 'file', ref: `docs/ops.md:${line}`, quote, observed_at: T0 }];
}

async function reimportSetup(oldHeading, newHeading) {
  const pathTo = (heading) => ['# Operations', '', `## ${heading}`, '', `- ${QUOTES.pool}`, `- ${QUOTES.drain}`, `- ${QUOTES.page}`, ''].join('\n');
  const section = `Operations > ${oldHeading}`;
  const root = await fixtureProject({
    files: { 'docs/ops.md': pathTo(newHeading) },
    records: [accepted('mem_drain', { type: 'invariant', statement: QUOTES.drain, evidence: citing(QUOTES.drain, 6), section })],
    inbox: [
      candidate('mem_pool', { type: 'trap', statement: QUOTES.pool, evidence: citing(QUOTES.pool, 5), section }),
      // An older record, written before the field existed.
      candidate('mem_page', { type: 'invariant', statement: QUOTES.page, evidence: citing(QUOTES.page, 7) }),
    ],
  });
  return root;
}

test('re-import after a heading is renamed re-anchors section on candidates and accepted records, and nothing else', async () => {
  const root = await reimportSetup('Service limits', 'Capacity limits');
  const before = { ledger: await jsonlOf(root, 'events.jsonl'), inbox: await jsonlOf(root, 'inbox.jsonl') };

  const result = await runDocImport(root, { paths: ['docs/ops.md'], ai: 'off', now: NOW });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.sections_reanchored, 3);
  assert.deepEqual(result.sections_restamped, []);

  const corpus = await readMemoryCorpus(root);
  const byId = new Map(corpus.records.map((record) => [record.id, record]));
  for (const id of ['mem_drain', 'mem_pool', 'mem_page']) {
    assert.equal(byId.get(id).section, 'Operations > Capacity limits', id);
  }
  // Metadata only: id, statement, status, review, and evidence are untouched.
  const originals = new Map([...before.ledger, ...before.inbox].map((record) => [record.id, record]));
  for (const id of ['mem_drain', 'mem_pool', 'mem_page']) {
    const { section: _after, ...now } = byId.get(id);
    const { section: _before, ...was } = originals.get(id);
    assert.deepEqual(now, was, id);
  }
  assert.deepEqual(validateMemoryRecords((await jsonlOf(root, 'events.jsonl')), { requireSupersessionBacklinks: false }), []);
  assert.match(result.text, /Re-anchored the section of 3 fact\(s\)/);
});

test('a second import after the re-anchor changes nothing', async () => {
  const root = await reimportSetup('Service limits', 'Capacity limits');
  await runDocImport(root, { paths: ['docs/ops.md'], ai: 'off', now: NOW });
  const afterFirst = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const again = await runDocImport(root, { paths: ['docs/ops.md'], ai: 'off', now: NOW });
  assert.equal(again.ok, true);
  assert.equal(again.sections_reanchored, 0);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), afterFirst);
});

test('re-import after a heading\'s date changed lists the facts and leaves section as it was', async () => {
  const oldHeading = 'Service limits — verified 2026-01-10T08:00Z';
  const newHeading = 'Service limits — verified 2026-02-01T09:30Z';
  const root = await reimportSetup(oldHeading, newHeading);

  const result = await runDocImport(root, { paths: ['docs/ops.md'], ai: 'off', now: NOW });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.sections_reanchored, 1, 'only the record with no section yet is given one');
  assert.equal(result.sections_restamped.length, 1);
  const [restamped] = result.sections_restamped;
  assert.equal(restamped.doc, 'docs/ops.md');
  assert.equal(restamped.from, `Operations > ${oldHeading}`);
  assert.equal(restamped.to, `Operations > ${newHeading}`);
  assert.deepEqual([...restamped.facts].sort(), ['mem_drain', 'mem_pool']);
  assert.match(result.text, new RegExp(`2 fact\\(s\\) cite an older version of docs/ops\\.md § Operations > Service limits — verified 2026-02-01T09:30Z`));

  const byId = new Map((await readMemoryCorpus(root)).records.map((record) => [record.id, record]));
  assert.equal(byId.get('mem_drain').section, `Operations > ${oldHeading}`, 'accepted record is not re-anchored');
  assert.equal(byId.get('mem_pool').section, `Operations > ${oldHeading}`, 'candidate is not re-anchored');
  assert.equal(byId.get('mem_page').section, `Operations > ${newHeading}`, 'a record with no section takes the current one');
  assert.equal(byId.get('mem_drain').status, 'accepted');
  assert.deepEqual(validateMemoryRecords(await jsonlOf(root, 'events.jsonl'), { requireSupersessionBacklinks: false }), []);
});

test('a dry run reports what it would re-anchor and writes nothing', async () => {
  const root = await reimportSetup('Service limits', 'Capacity limits');
  const ledger = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const inbox = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8');
  const result = await runDocImport(root, { paths: ['docs/ops.md'], ai: 'off', dryRun: true, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.sections_reanchored, 3);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), ledger);
  assert.equal(await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8'), inbox);
});

test('a record whose quote is gone from the doc keeps its section and is left to reconcile', async () => {
  const root = await fixtureProject({
    files: { 'docs/ops.md': '# Operations\n\n## Capacity limits\n\n- Always drain the queue before a restart.\n' },
    inbox: [candidate('mem_gone', { type: 'trap', statement: 'Never page anyone at night.', evidence: citing('Never page anyone at night.', 5), section: 'Operations > Service limits' })],
  });
  const result = await runDocImport(root, { paths: ['docs/ops.md'], ai: 'off', now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.sections_reanchored, 0);
  const record = (await readMemoryCorpus(root)).records.find((item) => item.id === 'mem_gone');
  assert.equal(record.section, 'Operations > Service limits');
});
