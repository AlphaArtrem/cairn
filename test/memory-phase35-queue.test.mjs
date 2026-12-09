// Phase 35.5: a prioritised review queue, never oldest-first.
//
// In a pilot, review went oldest-first, capped at 25 per run, and the imported
// facts about current state sat at queue positions 1,599-6,536 of 6,591. The
// order is now: corrections, trusted and live-state facts, the type tiers,
// then within a tier the newest source doc first. Candidates a machine decides
// alone (quote gone, exact duplicate, trusted section, imported inventory) run
// first on their own path, capped by auto_review.free_limit, not `limit`.
// Phase 36.5 adds a low-risk fact the doc importer's rules read whose statement
// is the cited text (auto_review.verbatim_without_ai).
//
// Hermetic: discovery off, temp projects and git repositories only, no
// network, no real model (the command provider is a local stub that logs every
// request).
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, validatePolicy } from '../lib/memory/policy.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { compareReviewPriority, defaultAutoReviewConfig, normalizeAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';
import { createGitRunner } from '../lib/memory/evidence-verify.mjs';
import { isVerbatimStatement, normalizeVerbatim } from '../lib/memory/verbatim-facts.mjs';
import { loadCandidateRecency } from '../lib/memory/review-recency.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-10T12:00:00Z');

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

async function git(cwd, args, date) {
  const env = date ? { ...cleanEnv(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : cleanEnv();
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env });
  return stdout.trim();
}

function record(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'result',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement of ${id}.`,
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

function accepted(id, overrides = {}) {
  return record(id, { status: 'accepted', review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 }, ...overrides });
}

const toJsonl = (records) => records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');

// A stub reviewer that answers "supports" and logs every request.
const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify(input) + '\\n');
process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.95, reason: 'The excerpt states it directly.' }));
`;
// One candidate per call, so the request log shows the review order; batching
// is covered by memory-phase35-batch.test.mjs.
const COMMAND_AI = { provider: 'command', command: ['node', 'ai-stub.mjs'], batch_size: 1 };

async function project({ autoReview, events = [], inbox = [], files = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-queue-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'build.md'), '# Build\n\nRun npm run build before every release.\n', 'utf8');
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text, 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'Add build doc']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(dir, 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), auto_review: { ai: COMMAND_AI, ...autoReview } }, null, 2), 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  return root;
}

function review(root, options = {}) {
  return runAutoReview(root, { now: NOW, env: cleanEnv(), ...options });
}

// The candidate id of each reviewer request, in call order: the first id in the
// review data is the candidate's.
async function requestIds(root) {
  const text = await readFile(join(root, 'ai-requests.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line).input.match(/"id":\s*"(mem_[^"]+)"/)[1]);
}

const cite = (path, quote = 'x') => [{ kind: 'file', ref: `${path}:1`, quote, observed_at: T0 }];

// ---------------------------------------------------------------------------
// Order

test('queue order: corrections, then trusted and live facts, then the type tiers, newest source doc first', async () => {
  // Two docs committed at different times, and one untracked doc whose mtime
  // is the newest of all.
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-order-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'old.md'), '# Old\n', 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'old'], '2026-01-01T09:00:00Z');
  await writeFile(join(root, 'docs', 'new.md'), '# New\n', 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'new'], '2026-06-01T09:00:00Z');
  await writeFile(join(root, 'docs', 'loose.md'), '# Loose\n', 'utf8');
  await utimes(root + '/docs/loose.md', new Date('2026-09-01T00:00:00Z'), new Date('2026-09-01T00:00:00Z'));

  const stamp = { doc: 'docs/new.md', heading: 'Limits', stamp: 'verified', verified_at: '2026-06-01T00:00:00Z' };
  // Created in the reverse of the expected order, so age alone would sort them
  // wrongly; ids are random-looking so the id tie-break cannot help either.
  const candidates = [
    record('mem_z_script', { type: 'script', evidence: cite('docs/old.md'), created_at: '2026-09-09T00:00:00Z' }),
    record('mem_y_result_old', { evidence: cite('docs/old.md'), created_at: '2026-09-08T00:00:00Z' }),
    record('mem_x_result_new', { evidence: cite('docs/new.md'), created_at: '2026-09-01T00:00:00Z' }),
    record('mem_w_failure', { type: 'failure', evidence: cite('docs/old.md'), created_at: '2026-09-07T00:00:00Z' }),
    record('mem_v_decision', { type: 'decision', evidence: cite('docs/old.md'), created_at: '2026-09-06T00:00:00Z' }),
    record('mem_u_trap_old', { type: 'trap', evidence: cite('docs/old.md'), created_at: '2026-09-05T00:00:00Z' }),
    // No file evidence: ranked by its own created_at, between the two docs.
    record('mem_t_invariant', { type: 'invariant', evidence: [{ kind: 'conversation', ref: 'transcript:abc:1', observed_at: T0 }], created_at: '2026-03-01T00:00:00Z' }),
    record('mem_s_trap_new', { type: 'trap', evidence: cite('docs/new.md'), created_at: '2026-09-04T00:00:00Z' }),
    record('mem_r_operator', { type: 'operator_action', evidence: cite('docs/loose.md'), created_at: '2026-09-03T00:00:00Z' }),
    record('mem_q_live', { tags: ['live'], evidence: cite('docs/old.md'), created_at: '2026-09-02T00:00:00Z' }),
    record('mem_p_trusted', { trusted: stamp, evidence: cite('docs/new.md'), created_at: '2026-09-01T00:00:00Z' }),
    record('mem_o_correction', { type: 'script', supersedes: ['mem_some_accepted'], evidence: cite('docs/old.md'), created_at: '2026-09-09T00:00:00Z' }),
  ];
  const recency = await loadCandidateRecency(root, candidates, createGitRunner(root));
  assert.equal(recency.get('mem_x_result_new'), Date.parse('2026-06-01T09:00:00Z'), 'a tracked doc is dated by its last commit');
  assert.equal(recency.get('mem_y_result_old'), Date.parse('2026-01-01T09:00:00Z'));
  assert.equal(recency.get('mem_r_operator'), Date.parse('2026-09-01T00:00:00Z'), 'an untracked doc is dated by its mtime');
  assert.equal(recency.has('mem_t_invariant'), false, 'a candidate citing no file has no doc time');

  const config = defaultAutoReviewConfig();
  const order = [...candidates]
    .sort(compareReviewPriority(config.priority, null, (candidate) => recency.get(candidate.id) ?? null))
    .map((candidate) => candidate.id);
  assert.deepEqual(order, [
    'mem_o_correction',
    'mem_p_trusted', // trusted and live come before every type tier; newer doc first
    'mem_q_live',
    'mem_r_operator', // trap / invariant / operator_action: newest source first
    'mem_s_trap_new',
    'mem_t_invariant',
    'mem_u_trap_old',
    'mem_v_decision',
    'mem_w_failure',
    'mem_x_result_new',
    'mem_y_result_old',
    'mem_z_script',
  ]);
});

test('queue order: a policy with its own type tiers is respected below the trusted and live tier', async () => {
  const config = normalizeAutoReviewConfig({ priority: { types: [['result'], ['trap']] } });
  const sorted = [
    record('mem_trap', { type: 'trap', created_at: '2026-09-09T00:00:00Z' }),
    record('mem_result', { created_at: '2026-09-01T00:00:00Z' }),
    record('mem_live_script', { type: 'script', tags: ['live'], created_at: '2026-08-01T00:00:00Z' }),
    record('mem_other', { type: 'script', created_at: '2026-09-09T00:00:00Z' }),
  ].sort(compareReviewPriority(config.priority)).map((candidate) => candidate.id);
  // Live first, then the configured tiers as written (result before trap), a
  // type in no tier last.
  assert.deepEqual(sorted, ['mem_live_script', 'mem_result', 'mem_trap', 'mem_other']);

  // Newest first inside a tier when nothing else separates them.
  const newest = [
    record('mem_a_old', { type: 'trap', created_at: '2026-01-01T00:00:00Z' }),
    record('mem_b_new', { type: 'trap', created_at: '2026-09-01T00:00:00Z' }),
  ].sort(compareReviewPriority(config.priority)).map((candidate) => candidate.id);
  assert.deepEqual(newest, ['mem_b_new', 'mem_a_old']);
});

test('a run with a small limit reviews the live fact and the trap before 50 older results', async () => {
  const results = Array.from({ length: 50 }, (_, index) => record(`mem_table_result_${String(index).padStart(2, '0')}`, {
    created_at: `2026-08-${String(1 + (index % 28)).padStart(2, '0')}T00:00:00Z`,
  }));
  const live = record('mem_live_fact', { tags: ['live'], created_at: '2026-07-01T00:00:00Z' });
  const trap = record('mem_a_trap', { type: 'trap', scope: 'project', created_at: '2026-07-02T00:00:00Z' });
  const root = await project({ inbox: [...results, trap, live] });
  const result = await review(root, { limit: 3 });
  assert.equal(result.ok, true);
  const ids = await requestIds(root);
  assert.equal(ids.length, 3);
  assert.deepEqual(ids.slice(0, 2), ['mem_live_fact', 'mem_a_trap']);
  assert.match(ids[2], /^mem_table_result_/);
  assert.equal(result.counts.deferred, 49);
  assert.deepEqual(result.decided, { deterministic: 0, ai: 3, deferred: 49 });
  assert.match(result.text, /Decided: 0 deterministically \(machine checks only\), 3 with the AI reviewer; 49 deferred to a later run\./);
});

// ---------------------------------------------------------------------------
// The deterministic path

function deterministicInbox() {
  const gone = Array.from({ length: 12 }, (_, index) => record(`mem_gone_${String(index).padStart(2, '0')}`, {
    evidence: [{ kind: 'file', ref: 'docs/build.md:3', quote: `invented text ${index}`, observed_at: T0 }],
  }));
  const duplicates = Array.from({ length: 4 }, (_, index) => record(`mem_dup_${index}`, { statement: `Accepted fact ${index} holds.`, subject: `dup ${index}` }));
  const reviewable = Array.from({ length: 20 }, (_, index) => record(`mem_review_${String(index).padStart(2, '0')}`));
  const events = duplicates.map((item) => accepted(`mem_accepted_${item.id.slice(-1)}`, { statement: item.statement, subject: `accepted ${item.id.slice(-1)}` }));
  return { gone, duplicates, reviewable, events, inbox: [...reviewable, ...gone, ...duplicates] };
}

test('a quote that is gone and an exact duplicate are decided even with no AI budget and a limit of 1', async () => {
  const { gone, duplicates, events, inbox } = deterministicInbox();
  const root = await project({ events, inbox });
  const result = await review(root, { limit: 1, aiBudget: { remaining: 0 } });
  assert.equal(result.ok, true);
  assert.equal(result.counts.rejected, gone.length);
  assert.equal(result.counts.merged, duplicates.length);
  assert.deepEqual(result.items.filter((item) => item.decision === 'reject').map((item) => item.id).sort(), gone.map((item) => item.id).sort());
  assert.deepEqual(await requestIds(root), [], 'no reviewer call was made');
  assert.equal(result.counts.deferred, 20, 'every reviewable candidate waits for a later run');
  assert.deepEqual(result.decided, { deterministic: 16, ai: 0, deferred: 20 });
  assert.deepEqual(result.free_path, { queued: 16, pending: 0 });
  assert.match(result.text, /Decided 16 candidate\(s\) first on the deterministic path/);
});

test('the deterministic path is capped by auto_review.free_limit, not by limit', async () => {
  const { events, inbox } = deterministicInbox();
  const root = await project({ autoReview: { free_limit: 5 }, events, inbox });
  const result = await review(root, { limit: 1, aiBudget: { remaining: 0 } });
  // Five on the deterministic path, plus the one slot of `limit` on the
  // reviewed path, which the next candidate in line (also decidable by a
  // machine) takes.
  assert.deepEqual(result.free_path, { queued: 5, pending: 0 }, 'the scan stops at the cap, so nothing past it is counted');
  assert.equal(result.counts.rejected + result.counts.merged, 6);
  assert.equal(result.decided.deterministic, 6);

  // The next run carries on with the rest.
  const next = await review(root, { limit: 1, aiBudget: { remaining: 0 } });
  assert.equal(next.counts.rejected + next.counts.merged, 6);
});

test('a time-boxed run stops the deterministic scan and defers the rest', async () => {
  const { events, inbox } = deterministicInbox();
  const root = await project({ events, inbox });
  const result = await review(root, { limit: 1, deadline: Date.now() - 1 });
  assert.equal(result.items.length, 0);
  assert.equal(result.counts.deferred, inbox.length);
  assert.deepEqual(result.decided, { deterministic: 0, ai: 0, deferred: inbox.length });
});

// ---------------------------------------------------------------------------
// Config

test('auto_review.free_limit validates as an integer from 1 to 5000 and defaults to 500', () => {
  assert.equal(defaultAutoReviewConfig().free_limit, 500);
  assert.equal(normalizeAutoReviewConfig(undefined).free_limit, 500);
  assert.equal(normalizeAutoReviewConfig({ free_limit: 40 }).free_limit, 40);
  const codes = (value) => validatePolicy({ version: 1, auto_review: { free_limit: value } }).map((item) => `${item.code} ${item.path.replace(/^.*\$\./, '')}`);
  assert.deepEqual(codes(1), []);
  assert.deepEqual(codes(5000), []);
  for (const bad of [0, 5001, 2.5, '500']) assert.deepEqual(codes(bad), ['policy.range auto_review.free_limit'], `rejects ${JSON.stringify(bad)}`);
});

// ---------------------------------------------------------------------------
// Verbatim rule facts (Phase 36.5)

const RESULTS_DOC = [
  '# Results',
  '',
  '- The nightly build takes 42 min on the shared runner.',
  '- Never run the cleanup script twice, it silently wipes the cache.',
  '- Use `npm run build` before **every** release.',
  '- The release checklist has 9 steps.',
  '',
].join('\n');

// A fact as the doc importer's rule pass creates it, citing one line of the
// results doc; `overrides` makes the variants the tests need.
function ruleFact(name, line, quote, overrides = {}) {
  return record(`mem_import_doc_${name}`, {
    created_by: 'importer',
    tags: ['imported', 'docs', 'doc-fact', 'rule-extract'],
    evidence: [{ kind: 'file', ref: `docs/results.md:${line}`, quote, observed_at: T0 }],
    ...overrides,
  });
}

const VERBATIM = 'The nightly build takes 42 min on the shared runner.';
const TRAP = 'Never run the cleanup script twice, it silently wipes the cache.';

async function verbatimProject(autoReview, inbox) {
  return project({ files: { 'docs/results.md': RESULTS_DOC }, autoReview, inbox });
}

test('a low-risk verbatim rule fact is accepted with no reviewer call, and the rest still go to the reviewer', async () => {
  const inbox = [
    ruleFact('verbatim', 3, 'The nightly build takes 42 min', { statement: VERBATIM }),
    // Markdown the statement does not repeat: code span, emphasis, bullet.
    ruleFact('markdown', 5, 'Use `npm run build` before', { statement: 'Use npm run build before every release.' }),
    // The same cited line, reworded: an AI-extracted fact is never verbatim.
    ruleFact('ai', 3, 'The nightly build takes 42 min', { statement: 'Nightly builds need about 42 minutes.', tags: ['imported', 'docs', 'doc-fact', 'ai-extract'] }),
    // A rule-read fact whose statement says more than its line does.
    ruleFact('reworded', 3, 'The nightly build takes 42 min', { statement: 'The nightly build is about 42 minutes long.' }),
    // A high-risk type, verbatim: never.
    ruleFact('trap', 4, 'Never run the cleanup script twice', { type: 'trap', statement: TRAP }),
    // Recorded by an agent, whatever tags it carries.
    ruleFact('agent', 6, 'The release checklist has 9', { statement: 'The release checklist has 9 steps.', created_by: 'agent' }),
  ];
  const root = await verbatimProject(undefined, inbox);
  const result = await review(root);

  assert.equal(result.counts.accepted, 6);
  assert.deepEqual((await requestIds(root)).sort(), ['mem_import_doc_agent', 'mem_import_doc_ai', 'mem_import_doc_reworded', 'mem_import_doc_trap']);
  assert.equal(result.ai_calls, 4);
  const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));
  for (const id of ['mem_import_doc_verbatim', 'mem_import_doc_markdown']) {
    assert.equal(byId[id].decision, 'accept');
    assert.equal(byId[id].by, 'deterministic');
    assert.equal(byId[id].tier, 'low');
    assert.match(byId[id].reason, /^verbatim_rule_fact:/);
    assert.deepEqual(byId[id].stages.map((item) => item.stage), ['schema', 'evidence', 'duplicates', 'risk', 'ai']);
    assert.equal(byId[id].stages.at(-1).status, 'skip');
  }
  assert.doesNotMatch(byId.mem_import_doc_ai.reason, /verbatim_rule_fact/);
  assert.equal(byId.mem_import_doc_trap.tier, 'high');
  assert.deepEqual(result.decided, { deterministic: 2, ai: 4, deferred: 0 });
  assert.deepEqual(result.free_path, { queued: 2, pending: 0 }, 'verbatim facts ride the deterministic path');
});

test('verbatim facts are free: no reviewer budget and no limit apply to them', async () => {
  const inbox = Array.from({ length: 6 }, (_, index) => ruleFact(`v${index}`, 3 + (index % 2) * 2, index % 2 === 0 ? 'The nightly build takes 42 min' : 'Use `npm run build` before', {
    statement: index % 2 === 0 ? `${VERBATIM}` : 'Use npm run build before every release.',
    subject: `verbatim fact ${index}`,
  }));
  // Two distinct statements; the rest are exact duplicates, merged for free too.
  const root = await verbatimProject(undefined, inbox);
  const result = await review(root, { limit: 1, aiBudget: { remaining: 0 } });
  assert.equal(result.ai_calls, 0);
  assert.equal(result.counts.deferred, 0);
  assert.equal(result.counts.accepted + result.counts.merged, 6);
  assert.equal(await requestIds(root).then((ids) => ids.length), 0);
});

test('auto_review.verbatim_without_ai false sends verbatim facts to the reviewer again', async () => {
  const inbox = [ruleFact('verbatim', 3, 'The nightly build takes 42 min', { statement: VERBATIM })];
  const root = await verbatimProject({ verbatim_without_ai: false }, inbox);
  const result = await review(root);
  assert.equal(result.counts.accepted, 1);
  assert.deepEqual(await requestIds(root), ['mem_import_doc_verbatim']);
  assert.doesNotMatch(result.items[0].reason, /verbatim_rule_fact/);
});

test('a verbatim fact whose cited line changed after import is reviewed, not accepted on the check', async () => {
  const inbox = [ruleFact('verbatim', 3, 'The nightly build takes 42 min', { statement: VERBATIM })];
  const root = await verbatimProject(undefined, inbox);
  // The quote still verifies, but the line no longer says all the statement says.
  await writeFile(join(root, 'docs', 'results.md'), RESULTS_DOC.replace(VERBATIM, 'The nightly build takes 42 min on a laptop.'), 'utf8');
  const result = await review(root);
  assert.equal(result.counts.accepted, 1);
  assert.doesNotMatch(result.items[0].reason, /verbatim_rule_fact/);
  assert.deepEqual(await requestIds(root), ['mem_import_doc_verbatim']);
});

test('verbatim comparison ignores markdown, bullets, table pipes, whitespace and case, and nothing else', () => {
  const lines = ['# Doc', '- **Never**   run `rm -rf` here.', '| Cache | TTL is 300 s |', '> [Read the guide](https://example.test/guide) first.', 'second line', 'of the item.'];
  const fact = (statement, start, end = start) => ({ statement, evidence: [{ kind: 'file', ref: `docs/a.md:${start}${end > start ? `-${end}` : ''}`, quote: 'x' }] });
  const linesFor = (path) => (path === 'docs/a.md' ? lines : null);
  assert.equal(isVerbatimStatement(fact('never run rm -rf here.', 2), linesFor), true);
  assert.equal(isVerbatimStatement(fact('Cache TTL is 300 s', 3), linesFor), true);
  assert.equal(isVerbatimStatement(fact('Read the guide first.', 4), linesFor), true);
  assert.equal(isVerbatimStatement(fact('second line of the item.', 5, 6), linesFor), true, 'a statement may span the cited lines');
  assert.equal(isVerbatimStatement(fact('Never run rm -rf anywhere.', 2), linesFor), false, 'different words');
  assert.equal(isVerbatimStatement(fact('Never run rm -rf here.', 3), linesFor), false, 'the cited lines are the ones that count');
  assert.equal(isVerbatimStatement(fact('Never run rm -rf here.', 99), linesFor), false, 'a range outside the doc');
  assert.equal(isVerbatimStatement({ ...fact('Never run rm -rf here.', 2), evidence: [{ kind: 'file', ref: 'docs/missing.md:2', quote: 'x' }] }, linesFor), false, 'an unreadable doc');
  assert.equal(isVerbatimStatement(fact('', 2), linesFor), false);
  assert.equal(normalizeVerbatim('1. **Bold** `code` | cell'), 'bold code cell');
});

test('auto_review.verbatim_without_ai defaults to true and must be a boolean', () => {
  assert.equal(defaultAutoReviewConfig().verbatim_without_ai, true);
  assert.equal(normalizeAutoReviewConfig(undefined).verbatim_without_ai, true);
  assert.equal(normalizeAutoReviewConfig({ verbatim_without_ai: false }).verbatim_without_ai, false);
  const codes = (value) => validatePolicy({ version: 1, auto_review: { verbatim_without_ai: value } }).map((item) => `${item.code} ${item.path.replace(/^.*\$\./, '')}`);
  assert.deepEqual(codes(true), []);
  assert.deepEqual(codes(false), []);
  for (const bad of ['yes', 1, null]) assert.deepEqual(codes(bad), ['policy.type auto_review.verbatim_without_ai'], `rejects ${JSON.stringify(bad)}`);
});
