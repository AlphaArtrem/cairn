// Phase 35.7: an adoption plan before anything is spent.
//
// `mnema import docs --plan` and `mnema scaffold adopt-existing --plan`
// report what adopting a project would cost (docs and candidates per class,
// truncation, AI extraction and review calls, runs, provider, time) with no
// write, no model call, and no network.
//
// The numbers are checked three ways: literal values worked out from the
// onboarding fixture, the candidates and archive chunks a real import then
// produces, and the calls a scripted command provider then receives from a real
// import and a real auto-review. Hermetic: discovery off, temp copies of the
// fixture, no network, no real model.
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { planDocImport, renderDocImportPlan } from '../lib/memory/doc-import-plan.mjs';
import { planAdoption } from '../lib/memory/scaffold.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const FIXTURE = fromRepoRoot('test', 'fixtures', 'memory-onboarding', 'project');
const NOW = new Date('2026-10-08T10:00:00Z');
const PATHS = ['docs', 'reports'];

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

async function runCli(args, cwd) {
  try {
    const { stdout, stderr } = await execFile('node', [cliPath, ...args], { cwd, env: cleanEnv() });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

// A scripted command provider. It logs every request it is sent and answers
// extraction with no facts, a batch review with "supports" for every id, and a
// single review with "supports".
const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify({ kind: input.kind, batch: input.request?.kind === 'batch_review' }) + '\\n');
if (input.kind === 'mnema.doc-extract') {
  process.stdout.write(JSON.stringify({ facts: [] }));
} else if (input.request?.kind === 'batch_review') {
  const verdicts = input.request.candidates.map((entry) => ({ id: entry.id, verdict: 'supports', confidence: 0.95, reason: 'The section states it.' }));
  process.stdout.write(JSON.stringify({ verdicts }));
} else {
  process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.95, reason: 'The excerpt states it directly.' }));
}
`;

// A copy of the onboarding fixture with memory initialised and a policy:
// the reports are archive, the handoff is transient, docs/state.md has a
// trusted section, and a command provider stub is the reviewer.
async function adoptable({ docImport = {}, ai = {}, autoReview = {}, init = true, policyFile = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-plan-'));
  await cp(FIXTURE, root, { recursive: true });
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  if (init) await initMemoryProject(root, { now: NOW });
  if (policyFile) {
    const policy = {
      ...defaultPolicy(),
      doc_import: {
        classes: { archive: ['reports/**'], transient: ['docs/handoff.md'] },
        trusted_sections: [{ doc: 'docs/state.md' }],
        ...docImport,
      },
      auto_review: { ai: { provider: 'command', command: ['node', 'ai-stub.mjs'], max_reviews_per_run: 100, ...ai }, ...autoReview },
    };
    await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  }
  return root;
}

// A hash of every file under `dir`: path, size, modification time, content.
// Anything written, rewritten, or created shows as a different hash.
async function treeHash(dir) {
  const hash = createHash('sha256');
  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        hash.update(`dir ${relative(dir, path)}\n`);
        await walk(path);
      } else {
        const info = await stat(path);
        hash.update(`file ${relative(dir, path)} ${info.size} ${info.mtimeMs}\n`);
        hash.update(await readFile(path));
      }
    }
  };
  await walk(dir);
  return hash.digest('hex');
}

async function stubCalls(root) {
  const text = await readFile(join(root, 'ai-requests.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function inboxOf(root) {
  const text = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function plan(root, options = {}) {
  const result = await planDocImport(root, { paths: PATHS, env: cleanEnv(), now: NOW, ...options });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result.plan;
}

// ---------------------------------------------------------------------------
// The numbers

// The fixture, worked out by hand (policy: reports/** archive, docs/handoff.md
// transient, docs/state.md trusted):
//   - docs: history, state, traps are default; the benchmark report is archive;
//     the handoff is transient (5 selected under docs/ and reports/);
//   - candidates from the rules: 3 limits and the value-stating "Roster" heading
//     in the stamped state section, 2 traps in docs/traps.md, none from
//     history.md (its snapshot is a table the rules read as no fact);
//   - AI extraction: each default doc is one small chunk, so 3 calls;
//   - the 4 stamped values are trusted-current: accepted without AI. The 2
//     traps (high risk, so never verbatim-accepted) cite one doc: one batched
//     review call at batch_size 25, two single calls at batch_size 1.
test('the plan counts docs per class, candidates, archive chunks, trusted facts, and calls', async () => {
  const root = await adoptable();
  const result = await plan(root);

  assert.deepEqual(result.docs, {
    default: { docs: 3, candidates: 6 },
    archive: { docs: 1, chunks: 5 },
    transient: { docs: 1 },
    trusted: { docs: 1, facts: 4 },
  });
  assert.equal(result.candidates, 6);
  assert.equal(result.archive_chunks, 5);
  assert.deepEqual(result.truncated, []);
  assert.equal(result.ai.extraction_calls, 3);
  assert.equal(result.ai.review_candidates, 2);
  assert.deepEqual(result.ai.deterministic, { trusted: 4, duplicates: 0, verbatim: 0 });
  assert.equal(result.ai.review_calls, 1);
  assert.equal(result.ai.total_calls, 4);
  // Extraction: 3 calls at 20 per run is one run; review: 1 call at 100 per run is one.
  assert.equal(result.ai.runs_needed, 2);
  assert.equal(result.ai.provider, 'command');
  assert.equal(result.ai.available, true);
  assert.equal(result.ai.until, null);
  // 4 calls at a typical 20 s. The maximum is the configured timeouts: 3
  // extraction calls at doc_import.ai_timeout_ms (300 s) and 1 review call at
  // the command provider's timeout_ms (30 s).
  assert.equal(result.estimate.typical_seconds, 80);
  assert.equal(result.estimate.max_seconds, 3 * 300 + 30);
});

test('at batch_size 1 every candidate is its own review call', async () => {
  const root = await adoptable({ ai: { batch_size: 1 } });
  const result = await plan(root);
  assert.equal(result.ai.review_candidates, 2);
  assert.equal(result.ai.review_calls, 2);
  assert.equal(result.ai.total_calls, 5);
  assert.equal(result.ai.batch_size, 1);
});

test('a small max_reviews_per_run and max_ai_calls_per_run raise the number of runs', async () => {
  const root = await adoptable({ docImport: { max_ai_calls_per_run: 2 }, ai: { batch_size: 1, max_reviews_per_run: 1 } });
  const result = await plan(root);
  // 3 extraction calls at 2 per run is 2 runs; 2 review calls at 1 per run is 2.
  assert.equal(result.ai.extraction_runs, 2);
  assert.equal(result.ai.review_runs, 2);
  assert.equal(result.ai.runs_needed, 4);
});

// The plan is a prediction of the real run: the same candidates and archive
// chunks, and the calls a provider is then actually sent.
test('what the plan predicts is what a real import and a real review then do', async () => {
  // The last two variants make every doc a default one, so the handoff's and
  // the report's rule facts are in play: verbatim ones need no review call.
  const variants = [
    { label: 'batch_size 25', ai: { batch_size: 25 } },
    { label: 'batch_size 1', ai: { batch_size: 1 } },
    { label: 'all docs default', docImport: { classes: {} } },
    { label: 'verbatim off', docImport: { classes: {} }, autoReview: { verbatim_without_ai: false } },
    { label: 'small batch_max_chars', docImport: { classes: {} }, ai: { batch_max_chars: 2000 } },
  ];
  const calls = {};
  for (const { label, ...options } of variants) {
    const planned = await adoptable(options);
    const result = await plan(planned);

    const real = await adoptable(options);
    const imported = await runDocImport(real, { paths: PATHS, now: NOW, env: cleanEnv() });
    assert.equal(imported.ok, true, imported.ok ? '' : JSON.stringify(imported.diagnostics));
    assert.equal(imported.appended, result.candidates, `${label}: candidates`);
    assert.equal(imported.archive_chunks ?? 0, result.archive_chunks, `${label}: archive chunks`);
    assert.equal(imported.totals.ai_calls, result.ai.extraction_calls, `${label}: extraction calls`);
    // The live-state pass that ends the import asks the extractor about
    // sections no accepted fact cites: bounded by reconcile_calls_max, and
    // reported apart from the plan's total.
    const extractCalls = (await stubCalls(real)).filter((call) => call.kind === 'mnema.doc-extract');
    const liveStateCalls = extractCalls.length - imported.totals.ai_calls;
    assert.ok(liveStateCalls >= 0 && liveStateCalls <= result.ai.reconcile_calls_max, `live-state calls: ${liveStateCalls}`);

    const before = (await stubCalls(real)).length;
    const reviewed = await runAutoReview(real, { now: NOW, env: cleanEnv() });
    assert.equal(reviewed.ok, true, reviewed.ok ? '' : JSON.stringify(reviewed.diagnostics));
    const reviewCalls = (await stubCalls(real)).slice(before);
    assert.equal(reviewCalls.length, result.ai.review_calls, `${label}: review calls`);
    assert.equal((await inboxOf(real)).length, 0, `${label}: every candidate was decided`);
    calls[label] = { verbatim: result.ai.deterministic.verbatim, review_candidates: result.ai.review_candidates, review_calls: result.ai.review_calls };
  }
  // Verbatim rule facts are counted as decided without AI, and switching that
  // off sends them to the reviewer again.
  assert.ok(calls['all docs default'].verbatim > 0, 'the handoff and report lines are verbatim rule facts');
  assert.equal(calls['verbatim off'].verbatim, 0);
  assert.equal(calls['verbatim off'].review_candidates, calls['all docs default'].review_candidates + calls['all docs default'].verbatim);
  assert.ok(calls['verbatim off'].review_calls >= calls['all docs default'].review_calls);
});

test('sections the coverage already has are not counted again', async () => {
  const root = await adoptable();
  const imported = await runDocImport(root, { paths: PATHS, now: NOW, env: cleanEnv() });
  assert.equal(imported.ok, true);
  assert.equal(imported.totals.ai_incomplete, 0, 'extraction finished');

  const result = await plan(root);
  assert.equal(result.ai.extraction_calls, 0);
  assert.equal(result.selection.unchanged, 3);
  assert.equal(result.candidates, 0, 'nothing new to add');
});

test('a doc cut off by the fact cap is reported as truncated with its line and cap', async () => {
  const root = await adoptable({ docImport: { max_facts_per_doc: 1 } });
  const result = await plan(root);
  // state.md (three limits) is cut after its first and traps.md (two traps)
  // after its first: each at the line of the first fact left out.
  assert.deepEqual(result.truncated, [{ doc: 'docs/state.md', at_line: 6, cap: 1 }, { doc: 'docs/traps.md', at_line: 6, cap: 1 }]);
  assert.match(renderDocImportPlan(result), /truncated: `docs\/traps\.md` at line 6 \(cap 1\)/);
});

test('more new docs than max_new_docs is a warning in the plan, not an error', async () => {
  const root = await adoptable({ docImport: { max_new_docs: 1 } });
  const result = await plan(root);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /3 doc\(s\) are new to memory, over doc_import\.max_new_docs \(1\)/);
});

test('with AI off or no AI provider in the policy no call is planned', async () => {
  const off = await plan(await adoptable({ docImport: { ai: 'off' } }));
  assert.equal(off.ai.extraction_calls, 0);
  assert.equal(off.ai.review_calls, 1, 'review still needs the reviewer');

  const none = await plan(await adoptable({ ai: { provider: 'none', command: undefined } }));
  assert.equal(none.ai.total_calls, 0);
  assert.equal(none.ai.enabled, false);
  assert.equal(none.ai.available, false);
  assert.match(renderDocImportPlan(none), /Provider: none \(auto_review\.ai\.provider is none/);
});

// ---------------------------------------------------------------------------
// Nothing is written, nothing is asked

test('a plan changes nothing under the project and sends the AI provider nothing', async () => {
  const root = await adoptable();
  const before = await treeHash(root);
  const result = await plan(root);
  assert.equal(result.ai.total_calls, 4, 'the plan is not empty');
  assert.equal(await treeHash(root), before, 'the project tree is byte and mtime identical');
  assert.deepEqual(await stubCalls(root), [], 'the provider stub was never invoked');
});

test('the CLI plan writes nothing, calls no provider, and ends with the one action', async () => {
  const root = await adoptable();
  const before = await treeHash(root);
  const run = await runCli(['import', 'docs', '--plan', ...PATHS, '--root', root]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(await treeHash(root), before);
  assert.deepEqual(await stubCalls(root), []);

  const lines = run.stdout.trimEnd().split('\n');
  assert.ok(lines.length <= 25, `${lines.length} lines`);
  assert.equal(lines.at(-1), 'Run `mnema import docs` to proceed.');
  assert.match(run.stdout, /default: 3 doc\(s\), 6 expected candidate\(s\) from the rules, 4 of them trusted-section facts/);
  assert.match(run.stdout, /AI extraction: 3 chunk\(s\) = 3 call\(s\)/);
  assert.match(run.stdout, /AI review: 2 candidate\(s\) need it/);
  assert.match(run.stdout, /Total: 4 AI call\(s\) = 2 run\(s\)/);
  assert.match(run.stdout, /Provider: command, available/);
  assert.match(run.stdout, /Time \(rough\): about 80 s at a typical 20 s per call; at most 16 min/);
});

test('--json has a stable shape', async () => {
  const root = await adoptable();
  const run = await runCli(['import', 'docs', '--plan', ...PATHS, '--json', '--root', root]);
  assert.equal(run.code, 0, run.stderr);
  const json = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(json), ['docs', 'candidates', 'archive_chunks', 'truncated', 'ai', 'estimate', 'selection', 'invalid', 'duplicates', 'warnings']);
  assert.deepEqual(Object.keys(json.docs), ['default', 'archive', 'transient', 'trusted']);
  assert.deepEqual(Object.keys(json.ai), [
    'extraction_calls', 'review_calls', 'total_calls', 'runs_needed', 'extraction_runs', 'review_runs', 'review_candidates',
    'deterministic', 'batch_size', 'batch_max_chars', 'max_ai_calls_per_run', 'max_reviews_per_run', 'concurrency', 'reconcile_calls_max', 'enabled', 'upkeep',
    'provider', 'via', 'available', 'until', 'unavailable_class', 'skipped', 'exhausted',
  ]);
  assert.deepEqual(Object.keys(json.estimate), ['typical_seconds', 'max_seconds']);
  assert.equal(json.ai.total_calls, 4);
  assert.equal(json.ai.runs_needed, 2);
  assert.equal(json.estimate.typical_seconds, 80);
});

// ---------------------------------------------------------------------------
// The provider

test('an unavailable provider shows as unavailable with its until, and the plan still counts the calls', async () => {
  const root = await adoptable();
  const cache = join(root, '.mnema', 'cache');
  await mkdir(cache, { recursive: true });
  const until = '2999-01-01T00:00:00Z';
  await writeFile(join(cache, 'ai-health.json'), JSON.stringify({
    version: 1,
    providers: { command: { state: 'unavailable', class: 'quota', reason: 'usage limit reached', since: '2026-10-08T09:00:00Z', until, failures: 1 } },
  }), 'utf8');

  const before = await treeHash(root);
  const result = await plan(root);
  assert.equal(result.ai.provider, 'command');
  assert.equal(result.ai.available, false);
  assert.equal(result.ai.until, until);
  assert.equal(result.ai.unavailable_class, 'quota');
  assert.equal(result.ai.total_calls, 4);
  assert.match(renderDocImportPlan(result), /Provider: command, UNAVAILABLE until 2999-01-01T00:00:00Z \(quota\)/);
  assert.equal(await treeHash(root), before, 'reading the health note changed nothing');
});

test('an auto provider with nothing usable on this machine says so', async () => {
  const root = await adoptable({ ai: { provider: 'auto', command: undefined } });
  const result = await plan(root);
  assert.equal(result.ai.provider, 'none');
  assert.equal(result.ai.available, false);
  assert.match(renderDocImportPlan(result), /Provider: none usable on this machine/);
});

// ---------------------------------------------------------------------------
// scaffold adopt-existing --plan

test('scaffold adopt-existing --plan on an uninitialised project creates nothing and prints the plan', async () => {
  const root = await adoptable({ init: false, policyFile: false });
  const before = await treeHash(root);
  const run = await runCli(['scaffold', 'adopt-existing', '--plan', '--root', root]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(await treeHash(root), before, 'not a file or directory was created');
  await assert.rejects(stat(join(root, '.mnema')), { code: 'ENOENT' });

  // README.md plus docs/ (the scaffold's own import set): 5 docs, all default
  // (the scaffold's policy has no classes). The rules give 4 candidates: the
  // README's benchmark-reports line, the handoff's next-session line, and the
  // two traps. The two lines are low-risk facts that state their cited text
  // (verbatim, no review call); the two traps cite one doc, so one review call;
  // the five docs are five extraction chunks.
  assert.match(run.stdout, /^# Adoption Plan/);
  assert.match(run.stdout, /5 doc\(s\) selected, 5 new to memory/);
  assert.match(run.stdout, /default: 5 doc\(s\), 4 expected candidate\(s\)/);
  assert.match(run.stdout, /AI extraction: 5 chunk\(s\) = 5 call\(s\)/);
  assert.match(run.stdout, /AI review: 2 candidate\(s\) need it \(0 trusted, 2 verbatim rule fact\(s\) and 0 duplicate\(s\) .* = 1 call\(s\)/);
  assert.match(run.stdout, /The scaffold itself imports by rules only/);
  assert.equal(run.stdout.trimEnd().split('\n').at(-1), 'Run `mnema scaffold adopt-existing` to proceed.');
});

test('scaffold adopt-existing --plan --json returns the plan object and refuses create-new', async () => {
  const root = await adoptable({ init: false, policyFile: false });
  const run = await runCli(['scaffold', 'adopt-existing', '--plan', '--json', '--root', root]);
  assert.equal(run.code, 0, run.stderr);
  const json = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(json), ['docs', 'candidates', 'archive_chunks', 'truncated', 'ai', 'estimate', 'selection', 'invalid', 'duplicates', 'warnings']);
  assert.equal(json.docs.default.docs, 5);

  const refused = await planAdoption(root, { mode: 'create-new' });
  assert.equal(refused.ok, false);
  assert.equal(refused.diagnostics[0].code, 'scaffold.plan_mode');
});

test('scaffold adopt-existing --plan on a project that already has memory uses its policy and writes nothing', async () => {
  const root = await adoptable();
  const before = await treeHash(root);
  const result = await planAdoption(root, { mode: 'adopt-existing' }, { env: cleanEnv(), now: NOW });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.plan.docs.transient.docs, 1, 'the project policy classes apply');
  assert.equal(result.plan.docs.archive.docs, 0, 'reports/ is outside the scaffold import set');
  assert.equal(await treeHash(root), before);
  assert.deepEqual(await stubCalls(root), []);
});
