// Phase 36.8: batch review calls run in parallel. Only the provider calls
// overlap (auto_review.ai.concurrency, default 3); results are applied one at a
// time in queue order, so the decisions and the ledger are the same as a
// sequential run's. The budget, the time box and an unavailable provider
// (Phase 34) hold with calls in flight.
//
// Hermetic: discovery off, temp projects and git repositories only, no
// network, no real model (the command provider is a local stub that logs when
// each request starts and ends, sleeps as a file says, and answers from a mode
// file).
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy, parsePolicyText } from '../lib/memory/policy.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { defaultAutoReviewConfig } from '../lib/memory/auto-review-config.mjs';
import { machineContext } from '../lib/memory/ai-config.mjs';
import { withTempDir } from '../lib/memory/ai-cli.mjs';
import { createLimiter, runOrdered } from '../lib/memory/ordered-pool.mjs';
import { planDocImport, renderDocImportPlan } from '../lib/memory/doc-import-plan.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const FIXTURE = fromRepoRoot('test', 'fixtures', 'memory-onboarding', 'project');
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

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
  return stdout.trim();
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Fixtures: N small docs of three lines, three candidates citing each

const pad = (index) => String(index).padStart(2, '0');
const docText = (name) => `${Array.from({ length: 3 }, (_, line) => `${name} step ${pad(line)} runs the ${name} task ${pad(line)} before the next one.`).join('\n')}\n`;

function candidate(name, line, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id: `mem_${name}_${pad(line)}`,
    type: 'workflow',
    scope: 'project',
    subject: `${name} step ${pad(line)}`,
    statement: `${name} step ${pad(line)} runs the ${name} task ${pad(line)}.`,
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{ kind: 'file', ref: `docs/${name}.md:${line + 1}`, quote: `${name} step ${pad(line)}`, observed_at: T0 }],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'agent',
    created_at: T0,
    section: `Docs > ${name}`,
    ...overrides,
  };
}

const names = (count) => Array.from({ length: count }, (_, index) => `d${index + 1}`);
const inboxFor = (docs) => docs.flatMap((name) => [0, 1, 2].map((line) => candidate(name, line)));
const toJsonl = (records) => records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');

// Logs `start` and `end` for every request (with the doc a batch is about).
// Batch requests sleep as ai-sleep.json says ({ default, "docs/d1.md": ms }),
// then answer "supports 0.9" for every id. Modes (ai-mode.txt):
//   batch            as above
//   quota:<doc>      the batch about <doc> fails at once with a usage limit
// Single requests (a fallback) answer "supports 0.95" at once.
const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const log = (event) => appendFileSync(new URL('./ai-events.jsonl', import.meta.url), JSON.stringify({ event, at: Date.now(), doc: input.request?.doc ?? null, batch: input.request?.kind === 'batch_review' }) + '\\n');
log('start');
const mode = readFileSync(new URL('./ai-mode.txt', import.meta.url), 'utf8').trim();
if (input.request?.kind !== 'batch_review') {
  process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.95, reason: 'The excerpt states it directly.' }));
  log('end');
  process.exit(0);
}
if (mode === 'quota:' + input.request.doc) {
  log('end');
  process.stderr.write("You've hit your usage limit. Try again in 2 hours 5 minutes.\\n");
  process.exit(1);
}
const sleeps = JSON.parse(readFileSync(new URL('./ai-sleep.json', import.meta.url), 'utf8'));
await new Promise((resolve) => setTimeout(resolve, sleeps[input.request.doc] ?? sleeps.default ?? 0));
const verdicts = input.request.candidates.map((entry) => ({ id: entry.id, verdict: 'supports', confidence: 0.9, reason: 'The section states it.' }));
process.stdout.write(JSON.stringify({ verdicts }));
log('end');
`;

async function project({ docs = names(4), inbox = inboxFor(docs), ai = {}, mode = 'batch', sleeps = { default: 300 } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p36-conc-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  for (const name of docs) await writeFile(join(root, 'docs', `${name}.md`), docText(name), 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'Add docs']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), '', 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  const policy = { ...defaultPolicy(), auto_review: { limit: 200, ai: { provider: 'command', command: ['node', 'ai-stub.mjs'], max_reviews_per_run: 100, ...ai } } };
  await writeFile(join(dir, 'policy.yaml'), JSON.stringify(policy, null, 2), 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  await writeFile(join(root, 'ai-mode.txt'), mode, 'utf8');
  await writeFile(join(root, 'ai-sleep.json'), JSON.stringify(sleeps), 'utf8');
  return root;
}

function review(root, options = {}) {
  return runAutoReview(root, { now: NOW, env: cleanEnv(), ...options });
}

async function events(root) {
  const text = await readFile(join(root, 'ai-events.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// The most requests that were between their start and their end at once.
function peakInFlight(log) {
  let open = 0;
  let peak = 0;
  for (const entry of [...log].sort((left, right) => left.at - right.at || (left.event === 'end' ? -1 : 1))) {
    open += entry.event === 'start' ? 1 : -1;
    peak = Math.max(peak, open);
  }
  return peak;
}

async function readJsonl(root, name) {
  const text = await readFile(join(root, '.mnema', name), 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// What a run decided: the items in the order they were applied, and the
// ledger's records (id and status) as written.
async function outcome(root, result) {
  const ledger = await readJsonl(root, 'events.jsonl');
  return {
    items: result.items.map((entry) => ({ id: entry.id, decision: entry.decision, merged_into: entry.merged_into ?? null, tier: entry.tier })),
    ledger: ledger.map((record) => ({ id: record.id, status: record.status, reviewed_by: record.review.reviewed_by })),
    counts: result.counts,
  };
}

// ---------------------------------------------------------------------------
// Speed, and the same decisions

test('four batch calls of 300 ms take 1.2 s one at a time and well under 0.8 s at four at a time, with identical decisions', { timeout: 60_000 }, async () => {
  const sequential = await project({ ai: { concurrency: 1 } });
  let started = Date.now();
  const one = await review(sequential);
  const oneMs = Date.now() - started;

  const parallel = await project({ ai: { concurrency: 4 } });
  started = Date.now();
  const four = await review(parallel);
  const fourMs = Date.now() - started;

  assert.equal(one.counts.accepted, 12);
  assert.equal(four.counts.accepted, 12);
  assert.equal(one.ai_calls, 4);
  assert.equal(four.ai_calls, 4);
  assert.deepEqual(four.batched, { calls: 4, candidates: 12 });
  // The calls' own span (first request in to last answer out) is what the
  // setting changes; the run around it (git, writes) is the same in both and
  // slows down when other test files share the machine.
  const span = (log) => Math.max(...log.map((entry) => entry.at)) - Math.min(...log.map((entry) => entry.at));
  const oneLog = await events(sequential);
  const fourLog = await events(parallel);
  assert.ok(span(oneLog) >= 1200, `one at a time: calls spanned ${span(oneLog)} ms`);
  assert.ok(span(fourLog) < 800, `four at a time: calls spanned ${span(fourLog)} ms`);
  assert.ok(oneMs >= 1200, `one at a time took ${oneMs} ms`);
  assert.ok(fourMs < oneMs - 500, `four at a time took ${fourMs} ms against ${oneMs} ms`);
  assert.equal(peakInFlight(oneLog), 1);
  assert.ok(peakInFlight(fourLog) >= 2, 'calls overlapped');
  assert.deepEqual(await outcome(parallel, four), await outcome(sequential, one));
  assert.match(one.text, /12 candidates reviewed in 4 batch call\(s\), up to 1 at a time/);
  assert.match(four.text, /12 candidates reviewed in 4 batch call\(s\), up to 4 at a time/);
  assert.equal(four.ai_concurrency, 4);
});

test('results apply in queue order whichever call returns first: a duplicate is merged into the candidate queued first', { timeout: 60_000 }, async () => {
  // The same fact stated in the first and the last doc.
  const twinStatement = 'The shared step runs once.';
  const build = (docs) => [
    ...inboxFor(docs),
    candidate('d1', 0, { id: 'mem_twin_a', subject: 'The shared step', statement: twinStatement }),
    candidate('d4', 0, { id: 'mem_twin_b', subject: 'The shared step', statement: twinStatement }),
  ];
  const docOf = (id) => ({ mem_twin_a: 'd1', mem_twin_b: 'd4' })[id] ?? id.split('_')[1];
  const sequential = await project({ docs: names(4), inbox: build(names(4)), ai: { concurrency: 1 }, sleeps: { default: 20 } });
  const one = await review(sequential);
  const base = await outcome(sequential, one);
  const firstDoc = `docs/${docOf(one.items[0].id)}.md`;
  const merged = base.items.filter((entry) => entry.decision === 'merge');
  assert.equal(merged.length, 1, 'exactly one of the twins merges into the other');

  // The doc queued first answers last.
  const parallel = await project({ docs: names(4), inbox: build(names(4)), ai: { concurrency: 4 }, sleeps: { default: 20, [firstDoc]: 400 } });
  const four = await review(parallel);
  assert.deepEqual(await outcome(parallel, four), base);
  const log = await events(parallel);
  const ends = log.filter((entry) => entry.event === 'end');
  assert.equal(ends.at(-1).doc, firstDoc, 'the first-queued doc really finished last');
});

test('with more calls than slots, never more than `concurrency` are in flight and every candidate is decided', { timeout: 60_000 }, async () => {
  const root = await project({ docs: names(6), ai: { concurrency: 2 }, sleeps: { default: 150 } });
  const result = await review(root);
  assert.equal(result.counts.accepted, 18);
  assert.equal(result.ai_calls, 6);
  assert.equal(peakInFlight(await events(root)), 2);
  assert.deepEqual(await readJsonl(root, 'inbox.jsonl'), []);
});

// ---------------------------------------------------------------------------
// Budget, provider unavailability, a person acting meanwhile

test('a budget of two calls with four slots makes exactly two calls and defers the rest', { timeout: 60_000 }, async () => {
  const root = await project({ ai: { concurrency: 4, max_reviews_per_run: 2 } });
  const result = await review(root);
  assert.equal(result.ai_calls, 2);
  assert.equal((await events(root)).filter((entry) => entry.event === 'start').length, 2);
  assert.equal(result.counts.accepted, 6);
  assert.equal(result.counts.deferred, 6);
  assert.equal(result.counts.escalated, 0);
  assert.equal((await readJsonl(root, 'inbox.jsonl')).length, 6);
});

test('a shared budget handed in by the caller is not exceeded with calls in flight', { timeout: 60_000 }, async () => {
  const root = await project({ ai: { concurrency: 4 } });
  const budget = { remaining: 3 };
  const result = await review(root, { aiBudget: budget });
  assert.equal(result.ai_calls, 3);
  assert.equal(budget.remaining, 0);
  assert.equal(result.counts.accepted, 9);
  assert.equal(result.counts.deferred, 3);
});

test('a usage limit on one of the parallel calls starts no new call, applies the others, defers the rest, escalates nothing', { timeout: 60_000 }, async () => {
  const clock = { at: Math.floor(Date.now() / 1000) * 1000 };
  // Six docs, two slots: d1 sleeps in one slot while d2 fails at once in the other.
  const root = await project({ docs: names(6), mode: 'quota:docs/d2.md', ai: { concurrency: 2 }, sleeps: { default: 250 } });
  const result = await review(root, { context: machineContext({ env: cleanEnv(), now: () => clock.at }) });

  const started = (await events(root)).filter((entry) => entry.event === 'start');
  assert.deepEqual(started.map((entry) => entry.doc).sort(), ['docs/d1.md', 'docs/d2.md'], 'no call started after the limit was hit');
  assert.equal(result.ai_calls, 2);
  assert.equal(result.ai_unavailable.class, 'quota');
  assert.equal(result.counts.escalated, 0);
  // The doc whose call was in flight and succeeded is applied; the failed call and the four unstarted are deferred.
  assert.equal(result.counts.accepted, 3);
  assert.equal(result.counts.deferred, 15);
  assert.deepEqual([...new Set(result.items.map((entry) => entry.id.split('_')[1]))].length, 1);
  const waiting = await readJsonl(root, 'inbox.jsonl');
  assert.equal(waiting.length, 15);
  assert.ok(waiting.every((item) => item.review.state === 'unreviewed'));
});

test('candidates a person reviews while parallel calls are in flight are skipped as changed', { timeout: 60_000 }, async () => {
  const root = await project({ docs: names(2), ai: { concurrency: 2 }, sleeps: { default: 2500 } });
  const child = spawn(process.execPath, [cliPath, 'review', 'auto', '--root', root, '--json'], { cwd: root, env: cleanEnv() });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve(code)));

  const until = Date.now() + 20000;
  while ((await events(root)).filter((entry) => entry.event === 'start').length < 2) {
    assert.ok(Date.now() < until, 'both calls were never in flight');
    await sleepMs(50);
  }
  for (const [action, id] of [['accept', 'mem_d1_01'], ['reject', 'mem_d2_02']]) {
    const run = await execFile(process.execPath, [cliPath, 'review', action, id, '--reviewer', 'human', '--root', root], { env: cleanEnv() });
    assert.ok(run.stdout.length > 0);
  }
  assert.equal(await closed, 0, stderr);
  const body = JSON.parse(stdout);
  assert.equal(body.counts.skipped_changed, 2);
  assert.equal(body.counts.accepted, 4);
  assert.equal(body.counts.failed, 0);
  assert.equal(body.ai_concurrency, 2);

  const ledger = await readJsonl(root, 'events.jsonl');
  assert.equal(new Set(ledger.map((item) => item.id)).size, ledger.length, 'no id is decided twice');
  const byId = Object.fromEntries(ledger.map((item) => [item.id, item]));
  assert.equal(byId.mem_d1_01.review.reviewed_by, 'human');
  assert.equal(byId.mem_d2_02.review.reviewed_by, 'human');
  assert.equal(byId.mem_d1_00.review.reviewed_by, 'auto');
  assert.equal(byId.mem_d2_00.review.reviewed_by, 'auto');
});

// ---------------------------------------------------------------------------
// The building blocks

test('runOrdered starts up to `concurrency` runs and applies their results one at a time in job order', async () => {
  const applied = [];
  let applying = 0;
  let overlap = 0;
  let open = 0;
  let peak = 0;
  await runOrdered([300, 10, 10, 10, 10], {
    concurrency: 3,
    run: async (ms) => {
      open += 1;
      peak = Math.max(peak, open);
      await sleepMs(ms);
      open -= 1;
      return ms;
    },
    apply: async (job, value, index) => {
      applying += 1;
      overlap = Math.max(overlap, applying);
      await sleepMs(5);
      applied.push([index, value]);
      applying -= 1;
    },
  });
  assert.deepEqual(applied.map(([index]) => index), [0, 1, 2, 3, 4]);
  assert.equal(peak, 3);
  assert.equal(overlap, 1);
});

test('runOrdered at concurrency 1 runs and applies each job before the next starts, and stops starting jobs after an error', async () => {
  const trace = [];
  await runOrdered(['a', 'b'], {
    concurrency: 1,
    run: async (job) => { trace.push(`run ${job}`); await sleepMs(5); return job; },
    apply: async (job) => { trace.push(`apply ${job}`); },
  });
  assert.deepEqual(trace, ['run a', 'apply a', 'run b', 'apply b']);

  const started = [];
  await assert.rejects(runOrdered([1, 2, 3, 4, 5, 6], {
    concurrency: 2,
    run: async (job) => { started.push(job); await sleepMs(20); return job; },
    apply: async (job) => { if (job === 1) throw new Error('write failed'); },
  }), /write failed/);
  assert.ok(started.length < 6, `${started.length} jobs started after the first apply failed`);
});

test('createLimiter lets at most n tasks run at once and runs the rest as slots free', async () => {
  const limiter = createLimiter(2);
  let open = 0;
  let peak = 0;
  const order = [];
  await Promise.all([1, 2, 3, 4, 5].map((id) => limiter.run(async () => {
    order.push(id);
    open += 1;
    peak = Math.max(peak, open);
    await sleepMs(10);
    open -= 1;
    return id;
  })));
  assert.equal(peak, 2);
  assert.deepEqual(order, [1, 2, 3, 4, 5], 'first come, first served');
  await assert.rejects(limiter.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await limiter.run(async () => 'still works'), 'still works', 'a failing task frees its slot');
});

test('CLI reviews running at once each get their own temporary directory, removed afterwards', async () => {
  const dirs = await Promise.all(Array.from({ length: 8 }, (_, index) => withTempDir(async (dir) => {
    await writeFile(join(dir, 'last-message.txt'), String(index), 'utf8');
    await sleepMs(20);
    assert.equal(await readFile(join(dir, 'last-message.txt'), 'utf8'), String(index), 'no other review wrote here');
    return dir;
  })));
  assert.equal(new Set(dirs).size, 8);
  for (const dir of dirs) assert.equal(await readFile(join(dir, 'last-message.txt'), 'utf8').catch(() => null), null, 'removed');
});

// ---------------------------------------------------------------------------
// Configuration, the plan

test('auto_review.ai.concurrency defaults to 3 and is validated from 1 to 8', () => {
  assert.equal(defaultAutoReviewConfig().ai.concurrency, 3);
  const codes = (value) => parsePolicyText(JSON.stringify({ version: 1, auto_review: { ai: { concurrency: value } } })).diagnostics.map((item) => item.code);
  assert.deepEqual(codes(1), []);
  assert.deepEqual(codes(8), []);
  for (const bad of [0, 9, 2.5, '3', null]) assert.deepEqual(codes(bad), ['policy.range'], String(bad));
});

async function adoptable(ai = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p36-conc-plan-'));
  await cp(FIXTURE, root, { recursive: true });
  await writeFile(join(root, 'ai-stub.mjs'), 'process.stdout.write("{}");\n', 'utf8');
  await initMemoryProject(root, { now: NOW });
  const policy = {
    ...defaultPolicy(),
    doc_import: { classes: { archive: ['reports/**'], transient: ['docs/handoff.md'] }, trusted_sections: [{ doc: 'docs/state.md' }] },
    auto_review: { ai: { provider: 'command', command: ['node', 'ai-stub.mjs'], max_reviews_per_run: 100, batch_size: 1, ...ai } },
  };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  return root;
}

test('the plan divides the review calls\' time by concurrency, and the extraction calls\' time is not', async () => {
  // The fixture at batch_size 1: 3 extraction calls and 2 review calls (20 s
  // each at a typical call; 300 s and 30 s at the configured timeouts).
  const plans = {};
  for (const concurrency of [1, 2]) {
    const root = await adoptable({ concurrency });
    const result = await planDocImport(root, { paths: ['docs', 'reports'], env: cleanEnv(), now: NOW });
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
    plans[concurrency] = result.plan;
  }
  assert.equal(plans[1].ai.review_calls, 2);
  assert.equal(plans[1].ai.concurrency, 1);
  assert.equal(plans[1].estimate.typical_seconds, 3 * 20 + 2 * 20);
  assert.equal(plans[1].estimate.max_seconds, 3 * 300 + 2 * 30);
  assert.equal(plans[2].ai.concurrency, 2);
  assert.equal(plans[2].estimate.typical_seconds, 3 * 20 + 1 * 20);
  assert.equal(plans[2].estimate.max_seconds, 3 * 300 + 1 * 30);
  assert.equal(plans[2].ai.total_calls, plans[1].ai.total_calls, 'the number of calls is unchanged');
  assert.match(renderDocImportPlan(plans[2]), /2 call\(s\) at batch_size 1 \(100 per run\), up to 2 at a time/);
});
