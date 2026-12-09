// Phase 38.1: `mnema migrate` brings a store made before Phases 34-36 up to
// date in one journaled, reversible operation.
//
// Older stores have subjects with a heading prefix and no `section`, doc facts
// whose cited section is dated but that carry no `as_of`, commit records whose
// era falls back to the import day, and sometimes a supersession link written
// on one side only. The command repairs those, metadata only (never an id, a
// statement, a status, or a review), reports what it will not touch, and backs
// up the two files it rewrites.
//
// Hermetic: temp projects and a temp git repository only, no network, no model.
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { factSubject } from '../lib/memory/importers/doc-rules.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-20T10:00:00Z';
const IMPORTED = '2026-03-01T12:00:00Z';
const METADATA_FIELDS = ['subject', 'section', 'as_of', 'supersedes', 'superseded_by'];

// ---------------------------------------------------------------------------
// Fixtures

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
    evidence: [{ kind: 'file', ref: 'docs/other.md:1', quote: 'cited text', observed_at: T0 }],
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

function superseded(id, overrides = {}) {
  return accepted(id, { status: 'superseded', valid_until: '2026-09-21T10:00:00Z', ...overrides });
}

function retired(id, overrides = {}) {
  return accepted(id, { status: 'retired', valid_until: '2026-09-21T10:00:00Z', ...overrides });
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

const DOCS = {
  'docs/ops.md': ['# Ops', '## Retry policy', 'The retry limit is 5 attempts.', ''].join('\n'),
  'docs/log.md': ['# Change log', '## 2026-09-19 window change', 'The timeout window was widened to 30 seconds.', ''].join('\n'),
};

// A doc fact imported before Phase 34: the heading is part of the subject.
function prefixedFact(id, overrides = {}) {
  return accepted(id, {
    type: 'invariant',
    subject: 'retry policy: the retry limit is 5 attempts',
    statement: 'The retry limit is 5 attempts.',
    evidence: [{ kind: 'file', ref: 'docs/ops.md:3', quote: 'The retry limit is 5 attempts.', observed_at: T0 }],
    ...overrides,
  });
}

// A doc fact whose cited section heading carries a day, but no `as_of`.
function undatedFact(id, overrides = {}) {
  return accepted(id, {
    subject: 'the timeout window was widened to 30 seconds',
    statement: 'The timeout window was widened to 30 seconds.',
    evidence: [{ kind: 'file', ref: 'docs/log.md:3', quote: 'The timeout window was widened to 30 seconds.', observed_at: T0 }],
    ...overrides,
  });
}

function commitFact(id, sha, overrides = {}) {
  return accepted(id, {
    type: 'artifact',
    scope: 'repo',
    subject: `commit ${sha.slice(0, 12)}`,
    statement: `Commit ${sha.slice(0, 12)}: pool LIVE.`,
    evidence: [{ kind: 'commit', ref: sha, quote: 'pool LIVE', observed_at: IMPORTED }],
    tags: ['imported', 'git'],
    ...overrides,
  });
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  return { ...env, ...extra };
}

async function git(cwd, args, dates = {}) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv(dates) });
  return stdout.trim();
}

// Two commits whose author day differs from the day they were imported.
async function gitHistory(root) {
  await git(root, ['init', '-q']);
  const shas = [];
  for (const [name, day] of [['one.txt', '2026-01-05T23:30:00-05:00'], ['two.txt', '2026-02-10T12:00:00+00:00']]) {
    await writeFile(join(root, name), 'x\n', 'utf8');
    await git(root, ['add', name]);
    await git(root, ['commit', '-q', '-m', `add ${name}`], { GIT_AUTHOR_DATE: day, GIT_COMMITTER_DATE: day });
    shas.push(await git(root, ['rev-parse', 'HEAD']));
  }
  return shas;
}

async function fixtureProject({ records = [], inbox = [], files = DOCS, withGit = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p38-migrate-'));
  const shas = withGit ? await gitHistory(root) : [];
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(typeof records === 'function' ? records(shas) : records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(typeof inbox === 'function' ? inbox(shas) : inbox), 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return { root, shas };
}

async function cli(root, args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...args, '--root', root], { env: cleanEnv(), cwd: root });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

async function migrate(root, args = []) {
  const result = await cli(root, ['migrate', '--json', ...args]);
  return { ...result, report: result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null };
}

async function treeHash(dir) {
  const hash = createHash('sha256');
  const walk = async (path) => {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await walk(full);
      else hash.update(`${full}\n`).update(await readFile(full));
    }
  };
  await walk(dir);
  return hash.digest('hex');
}

const memoryDir = (root) => join(root, '.mnema');
const readText = (root, name) => readFile(join(memoryDir(root), name), 'utf8');

async function jsonlOf(root, name) {
  return (await readText(root, name)).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function backupDirs(root) {
  const names = await readdir(join(memoryDir(root), 'cache'));
  return names.filter((name) => name.startsWith('migrate-backup-')).map((name) => join(memoryDir(root), 'cache', name));
}

function withoutMetadata(record) {
  const rest = { ...record };
  for (const field of METADATA_FIELDS) delete rest[field];
  return rest;
}

// The ledger every defect at once: prefixed subjects (ledger and inbox), an
// undated doc fact, a commit with no day, and a one-sided supersession link.
function defectiveStore(shas) {
  return {
    records: [
      prefixedFact('mem_import_doc_prefixed'),
      undatedFact('mem_import_doc_undated'),
      commitFact('mem_import_git_first', shas[0]),
      commitFact('mem_import_git_second', shas[1]),
      commitFact('mem_import_git_unknown', 'deadbeef'.repeat(5)),
      accepted('mem_plain'),
      accepted('mem_new_answer', { supersedes: ['mem_old_answer'] }),
      superseded('mem_old_answer'),
    ],
    inbox: [candidate('mem_import_doc_cand', {
      subject: 'retry policy: the retry limit is 5 attempts',
      statement: 'The retry limit is 5 attempts!',
      evidence: [{ kind: 'file', ref: 'docs/ops.md:3', quote: 'The retry limit is 5 attempts.', observed_at: T0 }],
    })],
  };
}

// ---------------------------------------------------------------------------

test('a dry run reports every defect and writes nothing', async () => {
  const { root, shas } = await fixtureProject({ records: (list) => defectiveStore(list).records, inbox: (list) => defectiveStore(list).inbox });
  const before = await treeHash(memoryDir(root));

  const { code, report, stdout } = await migrate(root);
  assert.equal(code, 0, stdout);
  assert.equal(report.applied, false);
  // The ledger prefixed fact and the inbox candidate.
  // Opt-in: counted, never run.
  assert.equal(report.steps.subjects.changes, 2);
  assert.equal(report.steps.subjects.not_run, true);
  assert.equal(report.total, 4, 'the opt-in subjects count is not part of the total');
  // The undated doc fact and the two commits whose sha git knows.
  assert.equal(report.steps.as_of.changes, 3);
  assert.equal(report.steps.as_of.skipped.unknown_commit, 1);
  assert.equal(report.steps.links.changes, 1);
  assert.equal(report.steps.links.needs_human.length, 0);
  assert.ok(report.steps.subjects.examples.length <= 10);
  assert.equal(report.validation.new_issues.length, 0);
  assert.equal(await treeHash(memoryDir(root)), before, 'a dry run writes nothing under .mnema');

  const text = await cli(root, ['migrate']);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /subjects: not run \(opt-in: --only subjects .*\); would change 2/);
  assert.match(text.stdout, /as_of: would change 3/);
  assert.match(text.stdout, /links: would change 1/);
  assert.match(text.stdout, /Dry run/);
  assert.equal(await treeHash(memoryDir(root)), before);
  assert.equal(shas.length, 2);
});

test('--apply with every step named fixes the three defects, keeps ids, statements, status and review, and a second run does nothing', async () => {
  const { root, shas } = await fixtureProject({ records: (list) => defectiveStore(list).records, inbox: (list) => defectiveStore(list).inbox });
  const ledgerBefore = await jsonlOf(root, 'events.jsonl');
  const inboxBefore = await jsonlOf(root, 'inbox.jsonl');

  const applied = await migrate(root, ['--apply', '--only', 'subjects,as_of,links']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(applied.report.applied, true);
  assert.equal(applied.report.steps.subjects.changed, 2);
  assert.equal(applied.report.steps.as_of.changed, 3);
  assert.equal(applied.report.steps.links.changed, 1);

  const ledger = await jsonlOf(root, 'events.jsonl');
  const inbox = await jsonlOf(root, 'inbox.jsonl');
  const byId = Object.fromEntries(ledger.map((record) => [record.id, record]));

  // Nothing but metadata changed, and nothing was added, dropped, or reordered.
  assert.deepEqual(ledger.map((record) => record.id), ledgerBefore.map((record) => record.id));
  assert.deepEqual(ledger.map(withoutMetadata), ledgerBefore.map(withoutMetadata));
  assert.deepEqual(inbox.map(withoutMetadata), inboxBefore.map(withoutMetadata));

  assert.equal(byId.mem_import_doc_prefixed.subject, factSubject('The retry limit is 5 attempts.'));
  assert.equal(byId.mem_import_doc_prefixed.section, 'Ops > Retry policy');
  assert.equal(inbox[0].subject, factSubject('The retry limit is 5 attempts!'));
  assert.equal(inbox[0].section, 'Ops > Retry policy');
  assert.equal(byId.mem_import_doc_undated.as_of, '2026-09-19');
  assert.equal(byId.mem_import_git_first.as_of, '2026-01-05');
  assert.equal(byId.mem_import_git_second.as_of, '2026-02-10');
  assert.equal(Object.hasOwn(byId.mem_import_git_unknown, 'as_of'), false);
  assert.deepEqual(byId.mem_old_answer.superseded_by, ['mem_new_answer']);
  assert.equal(byId.mem_old_answer.status, 'superseded');
  // A record with nothing to migrate is byte-for-byte the line it was.
  const plainLine = (await readText(root, 'events.jsonl')).split('\n').find((line) => line.includes('"mem_plain"'));
  assert.equal(plainLine, JSON.stringify(ledgerBefore.find((record) => record.id === 'mem_plain')));

  const valid = await cli(root, ['validate']);
  assert.equal(valid.code, 0, valid.stderr);

  const recovery = (await readText(root, 'cache/recovery.jsonl')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const entry = recovery.find((item) => item.kind === 'migrate');
  assert.ok(entry, 'the summary is appended to recovery.jsonl');
  assert.equal(entry.steps.subjects, 2);

  const settled = await treeHash(memoryDir(root));
  const again = await migrate(root, ['--apply', '--only', 'subjects,as_of,links']);
  assert.equal(again.code, 0);
  assert.equal(again.report.applied, false);
  assert.equal(again.report.total, 0);
  assert.equal(await treeHash(memoryDir(root)), settled, 'a second apply changes nothing, not even a backup');
  assert.match((await cli(root, ['migrate', '--apply'])).stdout, /nothing to migrate/i);
  assert.equal(shas.length, 2);
});

test('a default --apply leaves subjects alone, fixes as_of and links, and a re-run does nothing', async () => {
  const { root } = await fixtureProject({ records: (list) => defectiveStore(list).records, inbox: (list) => defectiveStore(list).inbox });
  const before = await jsonlOf(root, 'events.jsonl');
  const inboxBefore = await readText(root, 'inbox.jsonl');

  const applied = await migrate(root, ['--apply']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(applied.report.applied, true);
  assert.deepEqual(Object.keys(applied.report.steps).sort(), ['as_of', 'links']);
  assert.equal(applied.report.steps.as_of.changed, 3);
  assert.equal(applied.report.steps.links.changed, 1);

  const after = await jsonlOf(root, 'events.jsonl');
  const byId = Object.fromEntries(after.map((record) => [record.id, record]));
  const prefixedBefore = before.find((record) => record.id === 'mem_import_doc_prefixed');
  assert.equal(byId.mem_import_doc_prefixed.subject, prefixedBefore.subject, 'the heading-prefixed subject is kept');
  assert.equal(Object.hasOwn(byId.mem_import_doc_prefixed, 'section'), Object.hasOwn(prefixedBefore, 'section'));
  assert.equal(await readText(root, 'inbox.jsonl'), inboxBefore);
  assert.equal(byId.mem_import_doc_undated.as_of, '2026-09-19');
  assert.deepEqual(byId.mem_old_answer.superseded_by, ['mem_new_answer']);

  // Still on offer, still not run.
  const rest = await migrate(root);
  assert.equal(rest.report.steps.subjects.changes, 2);
  assert.equal(rest.report.total, 0);

  const settled = await treeHash(memoryDir(root));
  const again = await migrate(root, ['--apply']);
  assert.equal(again.report.applied, false);
  assert.equal(await treeHash(memoryDir(root)), settled);

  // Named, the step runs.
  const named = await migrate(root, ['--apply', '--only', 'subjects']);
  assert.equal(named.report.applied, true);
  assert.equal(named.report.steps.subjects.changed, 2);
  const renamed = await jsonlOf(root, 'events.jsonl');
  assert.equal(renamed.find((record) => record.id === 'mem_import_doc_prefixed').subject, factSubject('The retry limit is 5 attempts.'));
  const last = await migrate(root, ['--apply', '--only', 'subjects']);
  assert.equal(last.report.applied, false);
  assert.equal(last.report.total, 0);
});

test('the backup restores the original ledger and inbox byte for byte, and the rollback command is printed', async () => {
  const { root } = await fixtureProject({ records: (list) => defectiveStore(list).records, inbox: (list) => defectiveStore(list).inbox });
  const eventsBefore = await readText(root, 'events.jsonl');
  const inboxBefore = await readText(root, 'inbox.jsonl');

  const result = await cli(root, ['migrate', '--apply', '--only', 'subjects,as_of,links']);
  assert.equal(result.code, 0, result.stderr);
  const [backup] = await backupDirs(root);
  assert.ok(backup, 'a migrate-backup-<timestamp> directory exists');
  assert.match(result.stdout, /Rollback/);
  assert.ok(result.stdout.includes(backup), 'the rollback command names the backup directory');
  assert.notEqual(await readText(root, 'events.jsonl'), eventsBefore);

  assert.equal(await readFile(join(backup, 'events.jsonl'), 'utf8'), eventsBefore);
  assert.equal(await readFile(join(backup, 'inbox.jsonl'), 'utf8'), inboxBefore);
  // Restoring is what the printed command does.
  await writeFile(join(memoryDir(root), 'events.jsonl'), await readFile(join(backup, 'events.jsonl')));
  await writeFile(join(memoryDir(root), 'inbox.jsonl'), await readFile(join(backup, 'inbox.jsonl')));
  assert.equal(await readText(root, 'events.jsonl'), eventsBefore);
  assert.equal(await readText(root, 'inbox.jsonl'), inboxBefore);
});

test('--only as_of touches nothing but as_of', async () => {
  const { root } = await fixtureProject({ records: (list) => defectiveStore(list).records, inbox: (list) => defectiveStore(list).inbox });
  const before = await jsonlOf(root, 'events.jsonl');
  const inboxBefore = await readText(root, 'inbox.jsonl');

  const { code, report, stderr } = await migrate(root, ['--apply', '--only', 'as_of']);
  assert.equal(code, 0, stderr);
  assert.deepEqual(Object.keys(report.steps), ['as_of']);
  assert.equal(report.steps.as_of.changed, 3);

  const after = await jsonlOf(root, 'events.jsonl');
  for (const [index, record] of after.entries()) {
    for (const field of ['subject', 'section', 'supersedes', 'superseded_by']) {
      assert.deepEqual(record[field], before[index][field], `${record.id}.${field}`);
    }
  }
  assert.equal(after.filter((record) => record.as_of).length, 3);
  assert.equal(await readText(root, 'inbox.jsonl'), inboxBefore);

  // The other steps are still waiting.
  const rest = await migrate(root);
  assert.equal(rest.report.steps.subjects.changes, 2);
  assert.equal(rest.report.steps.links.changes, 1);
  assert.equal(rest.report.steps.as_of.changes, 0);

  const bad = await cli(root, ['migrate', '--only', 'subjects,nonsense']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--only/);
});

test('a link that cannot be repaired safely is reported with both ids, not changed', async () => {
  const { root } = await fixtureProject({
    records: [
      accepted('mem_newer', { supersedes: ['mem_retired_one'] }),
      retired('mem_retired_one'),
      accepted('mem_candidate_side', { superseded_by: ['mem_missing_one'] }),
    ],
    withGit: false,
  });
  const before = await treeHash(memoryDir(root));

  const { code, report } = await migrate(root, ['--apply']);
  assert.equal(code, 0);
  assert.equal(report.total, 0);
  assert.equal(report.steps.links.changed, 0);
  const pairs = report.steps.links.needs_human.map((item) => `${item.newer} > ${item.older}`).sort();
  assert.deepEqual(pairs, ['mem_missing_one > mem_candidate_side', 'mem_newer > mem_retired_one']);
  assert.ok(report.steps.links.needs_human.every((item) => typeof item.reason === 'string' && item.reason !== ''));
  assert.equal(await treeHash(memoryDir(root)), before, 'nothing is written, and no link is deleted');

  const text = await cli(root, ['migrate']);
  assert.match(text.stdout, /mem_newer/);
  assert.match(text.stdout, /mem_retired_one/);
});

test('a repairable back-link goes both ways: the older side missing and the newer side missing', async () => {
  const { root } = await fixtureProject({
    records: [
      accepted('mem_a_new', { supersedes: ['mem_a_old'] }),
      superseded('mem_a_old'),
      accepted('mem_b_new'),
      superseded('mem_b_old', { superseded_by: ['mem_b_new'] }),
    ],
    withGit: false,
  });
  const { code, report } = await migrate(root, ['--apply']);
  assert.equal(code, 0);
  assert.equal(report.steps.links.changed, 2);
  const byId = Object.fromEntries((await jsonlOf(root, 'events.jsonl')).map((record) => [record.id, record]));
  assert.deepEqual(byId.mem_a_old.superseded_by, ['mem_a_new']);
  assert.deepEqual(byId.mem_b_new.supersedes, ['mem_b_old']);
  assert.equal((await cli(root, ['validate'])).code, 0);
});

test('a result that would not validate aborts with no change at all', async () => {
  // The heading looks like an AWS access key id: the old subject lowercased it,
  // but the `section` the migration would store keeps its case and is refused.
  const files = { 'docs/ops.md': ['# Ops', '## AKIAIOSFODNN7EXAMPLE rotation', 'The rotation interval is 90 days.', ''].join('\n') };
  const { root } = await fixtureProject({
    records: (shas) => [
      accepted('mem_import_doc_rotation', {
        subject: 'akiaiosfodnn7example rotation: the rotation interval is 90 days',
        statement: 'The rotation interval is 90 days.',
        evidence: [{ kind: 'file', ref: 'docs/ops.md:3', quote: 'The rotation interval is 90 days.', observed_at: T0 }],
      }),
      commitFact('mem_import_git_first', shas[0]),
    ],
    files,
  });
  const before = await treeHash(memoryDir(root));

  const planned = await migrate(root, ['--only', 'subjects,as_of']);
  assert.equal(planned.code, 0);
  assert.ok(planned.report.validation.new_issues.length > 0, 'a dry run already says the result would not validate');
  assert.equal(await treeHash(memoryDir(root)), before);

  const result = await migrate(root, ['--apply', '--only', 'subjects,as_of']);
  assert.equal(result.code, 1);
  assert.equal(result.report.applied, false);
  assert.equal(result.report.aborted, 'validation');
  assert.match(result.report.validation.new_issues[0], /redaction\./);
  assert.equal(await treeHash(memoryDir(root)), before, 'no ledger change, no backup, no recovery entry');
  assert.deepEqual(await backupDirs(root), []);
});

test('a store that cannot be read is refused, and a doc or line that is gone is counted, not guessed', async () => {
  const { root } = await fixtureProject({
    records: [
      prefixedFact('mem_import_doc_gone', { evidence: [{ kind: 'file', ref: 'docs/deleted.md:3', quote: 'The retry limit is 5 attempts.', observed_at: T0 }] }),
      prefixedFact('mem_import_doc_short', { evidence: [{ kind: 'file', ref: 'docs/ops.md:99', quote: 'The retry limit is 5 attempts.', observed_at: T0 }] }),
      prefixedFact('mem_import_doc_renamed', {
        subject: 'old heading: the retry limit is 5 attempts',
        evidence: [{ kind: 'file', ref: 'docs/ops.md:3', quote: 'The retry limit is 5 attempts.', observed_at: T0 }],
      }),
    ],
    withGit: false,
  });
  const { report } = await migrate(root);
  assert.equal(report.steps.subjects.changes, 0);
  assert.equal(report.steps.subjects.skipped.doc_missing, 1);
  assert.equal(report.steps.subjects.skipped.line_missing, 1);
  assert.equal(report.steps.subjects.skipped.heading_differs, 1);

  await writeFile(join(memoryDir(root), 'events.jsonl'), '{"id": "mem_broken"\n{not json}\n', 'utf8');
  const broken = await cli(root, ['migrate', '--apply']);
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /ledger\.malformed_jsonl|validate/);
});
