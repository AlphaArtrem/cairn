// Phase 43: `mnema review triage` and quiet background auto-review.
//
// A real project's background auto-review ran every commit for days, took ~2
// minutes each, and decided nothing: the AI provider was failing and deferred
// candidates stay unreviewed. Triage decides what needs no reviewer over the
// whole inbox (doc-class rejects, quote gone, exact duplicates); the trigger
// now skips a run when nothing it depends on changed, a run started recently,
// or the provider is down.
//
// Hermetic: discovery off, temp projects, no network, no model.
import { execFile as execFileCallback } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, validatePolicy } from '../lib/memory/policy.mjs';
import { normalizeAutoReviewConfig, validateAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';
import { recordAiUnavailable } from '../lib/memory/ai-health.mjs';
import { runBackgroundAutoReview, runTriage, triggerAutoReview } from '../lib/memory/auto-review.mjs';
import { runHook } from '../lib/memory/hooks.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const T0 = '2026-09-01T10:00:00Z';
const STATEMENT = 'Run npm run build before every release.';
const BUILD_DOC = ['# Build', '', STATEMENT, 'The build cache lives in .cache/build.', ''].join('\n');

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  return env;
}

async function git(cwd, args) {
  return (await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() })).stdout.trim();
}

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'script',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `placeholder statement for ${id}`,
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: 'docs/build.md:3', quote: 'npm run build', observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    ...overrides,
  };
}

const accepted = (id, overrides = {}) => record(id, { status: 'accepted', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 }, ...overrides });
const toJsonl = (records) => records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');
const fileEvidence = (ref, quote) => [{ kind: 'file', ref, quote, observed_at: T0 }];

async function project({ policy = {}, events = [], inbox = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p43-'));
  await git(root, ['init', '-q']);
  for (const [path, text] of Object.entries({
    'docs/build.md': BUILD_DOC,
    'reports/old.md': '# Old report\n\nRun npm run build before every release.\n',
    'docs/handoff-1.md': '# Handoff\n\nRun npm run build before every release.\n',
  })) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'docs']);
  const sha = await git(root, ['rev-parse', 'HEAD']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(typeof inbox === 'function' ? inbox(sha) : inbox), 'utf8');
  await writeFile(join(dir, 'policy.yaml'), `${JSON.stringify({ ...defaultPolicy(), ...policy }, null, 2)}\n`, 'utf8');
  return root;
}

async function readJsonl(root, name) {
  return (await readFile(join(root, '.mnema', name), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const CLASSES = { archive: ['reports/**'], transient: ['**/handoff*.md'] };

// ---------------------------------------------------------------------------
// Triage

function triageInbox(sha) {
  return [
    record('mem_arch_one', { evidence: fileEvidence('reports/old.md:3', 'npm run build') }),
    record('mem_arch_two', { evidence: fileEvidence('reports/old.md:3', 'npm run build') }),
    record('mem_trans_one', { evidence: fileEvidence('docs/handoff-1.md:3', 'npm run build') }),
    // One non-file entry: left alone even though the file is archive.
    record('mem_mixed_one', { evidence: [...fileEvidence('reports/old.md:3', 'npm run build'), { kind: 'commit', ref: sha, observed_at: T0 }] }),
    // A file outside the classes, quote present: needs a reviewer.
    record('mem_plain_one', { type: 'decision', statement: 'Releases are built with npm.' }),
    // Quote gone and exact duplicates, more than free_limit (1).
    record('mem_gone_one', { evidence: fileEvidence('docs/build.md:3', 'yarn nonsense') }),
    record('mem_gone_two', { evidence: fileEvidence('docs/build.md:3', 'pnpm nonsense') }),
    record('mem_dup_one', { statement: STATEMENT }),
    record('mem_dup_two', { statement: STATEMENT.toUpperCase() }),
  ];
}

async function triageProject() {
  return project({
    policy: { doc_import: { classes: CLASSES }, auto_review: { free_limit: 1 } },
    events: [accepted('mem_known_build', { statement: STATEMENT })],
    inbox: triageInbox,
  });
}

test('triage rejects archive and transient only candidates, and decides every deterministic one past free_limit', async () => {
  const root = await triageProject();
  const result = await runTriage(root, { now: new Date('2026-11-13T10:00:00Z') });
  assert.equal(result.ok, true);
  assert.equal(result.before, 9);
  assert.equal(result.after, 2, result.text);
  assert.deepEqual(result.reasons, {
    'rejected, doc class archive': 2,
    'rejected, doc class transient': 1,
    'rejected, evidence contradicted (quote gone)': 2,
    'merged, exact duplicate of accepted memory': 2,
  });
  assert.match(result.text, /Remaining unreviewed: 2/);

  const events = await readJsonl(root, 'events.jsonl');
  const rejected = events.find((item) => item.id === 'mem_arch_one');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.review.reviewed_by, 'auto');
  assert.equal(rejected.review.auto_review.reason, 'doc class archive: never reviewed as a fact');
  assert.equal(events.find((item) => item.id === 'mem_trans_one').review.auto_review.reason, 'doc class transient: never reviewed as a fact');
  const left = (await readJsonl(root, 'inbox.jsonl')).filter((item) => item.review.state === 'unreviewed').map((item) => item.id).sort();
  assert.deepEqual(left, ['mem_mixed_one', 'mem_plain_one']);
});

test('triage --dry-run writes nothing and reports the same counts', async () => {
  const root = await triageProject();
  const dir = join(root, '.mnema');
  const before = [await readFile(join(dir, 'events.jsonl'), 'utf8'), await readFile(join(dir, 'inbox.jsonl'), 'utf8')];
  const result = await runTriage(root, { dryRun: true });
  assert.equal(result.dry_run, true);
  assert.equal(result.after, 2);
  assert.equal(result.reasons['rejected, doc class archive'], 2);
  assert.match(result.text, /dry run, nothing written/);
  assert.deepEqual([await readFile(join(dir, 'events.jsonl'), 'utf8'), await readFile(join(dir, 'inbox.jsonl'), 'utf8')], before);
});

test('review triage runs from the CLI with --json', async () => {
  const root = await triageProject();
  const { stdout } = await execFile(process.execPath, [join(import.meta.dirname, '..', 'bin', 'mnema.mjs'), 'review', 'triage', '--dry-run', '--json', '--root', root], { env: cleanEnv() });
  const payload = JSON.parse(stdout);
  assert.equal(payload.before, 9);
  assert.equal(payload.after, 2);
  assert.equal(payload.text, undefined);
});

// ---------------------------------------------------------------------------
// Quiet background runs

// Three high-risk candidates and limit 1: after a run, two stay unreviewed.
function pendingInbox() {
  return ['one', 'two', 'three'].map((name) => record(`mem_pending_${name}`, { type: 'decision', statement: `Decision ${name} about releases.` }));
}

function quietProject(autoReview = {}) {
  return project({ policy: { auto_review: { trigger: ['session-end', 'post-commit'], limit: 1, ai: { provider: 'none' }, ...autoReview } }, inbox: pendingInbox() });
}

function spawnStub() {
  const spawned = [];
  return { spawned, spawnImpl: (...args) => { spawned.push(args); return { on() {}, unref() {} }; } };
}

test('trigger: a fresh project starts a run, an unchanged one is skipped as nothing new', async () => {
  const root = await quietProject();
  const { spawned, spawnImpl } = spawnStub();
  assert.equal((await triggerAutoReview(root, 'post-commit', { spawnImpl })).triggered, true);

  const run = await runBackgroundAutoReview(root, { now: new Date() });
  assert.equal(run.ok, true, run.summary);
  const again = await triggerAutoReview(root, 'post-commit', { spawnImpl });
  assert.equal(again.triggered, false);
  assert.match(again.reason, /^nothing new to decide since /);
  assert.equal(spawned.length, 1);
});

test('trigger: a changed inbox inside min_interval_minutes is skipped, and runs with 0', async () => {
  const root = await quietProject();
  const { spawned, spawnImpl } = spawnStub();
  await runBackgroundAutoReview(root, { now: new Date() });
  await appendFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl([record('mem_pending_four', { type: 'decision' })]), 'utf8');
  const recent = await triggerAutoReview(root, 'post-commit', { spawnImpl });
  assert.equal(recent.triggered, false);
  assert.match(recent.reason, /^last run \d+ min ago$/);

  const policyPath = join(root, '.mnema', 'policy.yaml');
  const policy = JSON.parse(await readFile(policyPath, 'utf8'));
  policy.auto_review.min_interval_minutes = 0;
  await writeFile(policyPath, JSON.stringify(policy, null, 2), 'utf8');
  assert.equal((await triggerAutoReview(root, 'post-commit', { spawnImpl })).triggered, true);
  assert.equal(spawned.length, 1);
});

test('trigger: a provider recorded as unavailable skips with its reason, and the run it allows is deterministic only', async () => {
  const root = await quietProject({ ai: { provider: 'codex-cli' } });
  const { spawned, spawnImpl } = spawnStub();
  await runBackgroundAutoReview(root, { now: new Date() });
  await recordAiUnavailable(root, 'codex-cli', { class: 'failing', reason: 'exit 1', until: '2099-01-01T00:00:00Z', now: new Date() });
  const skipped = await triggerAutoReview(root, 'post-commit', { spawnImpl });
  assert.equal(skipped.triggered, false);
  assert.equal(skipped.reason, 'AI provider codex-cli unavailable until 2099-01-01T00:00:00Z');
  assert.equal(spawned.length, 0);

  // The run itself (a person ran it by hand) does not call the reviewer.
  const run = await runBackgroundAutoReview(root, { now: new Date() });
  assert.match(run.summary, /deterministic checks only/);
  assert.match(run.summary, /0 escalated/);
});

test('the hook writes a skipped trigger to hook.log', async () => {
  const root = await quietProject();
  await runBackgroundAutoReview(root, { now: new Date() });
  const transcript = join(root, 'transcript.jsonl');
  await writeFile(transcript, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'ls' }) } })}\n`, 'utf8');
  const { spawnImpl } = spawnStub();
  await runHook('stop', JSON.stringify({ session_id: 's1', transcript_path: transcript, cwd: root }), { root, env: cleanEnv(), spawnImpl });
  assert.match(await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8'), /nothing new to decide since/);
});

// ---------------------------------------------------------------------------
// Policy

test('auto_review.min_interval_minutes is an integer from 0 to 1440, default 10', () => {
  assert.equal(normalizeAutoReviewConfig(undefined).min_interval_minutes, 10);
  assert.equal(normalizeAutoReviewConfig({ min_interval_minutes: 0 }).min_interval_minutes, 0);
  assert.deepEqual(validateAutoReviewConfig({ min_interval_minutes: 1440 }, 'auto_review'), []);
  for (const bad of [-1, 1441, 1.5, '10']) {
    const issues = validateAutoReviewConfig({ min_interval_minutes: bad }, 'auto_review');
    assert.equal(issues.length, 1, `${JSON.stringify(bad)} is refused`);
    assert.equal(issues[0].path, 'auto_review.min_interval_minutes');
  }
  assert.ok(validatePolicy({ ...defaultPolicy(), auto_review: { min_interval_minutes: 2000 } }).length > 0);
});
