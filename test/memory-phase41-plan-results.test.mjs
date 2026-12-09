// Phase 41.2: a plan doc yields to its own results.
//
// A question about an outcome ("What did the C5 check find?") matched the
// pre-registration for that check (many chunks, many shared words) above the
// doc that reports what was found. Search now steps a plan record back when a
// result record on the same topic is in the pool, unless the question asks
// for the plan. Roles come from doc titles only (doc-role.mjs).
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
import { applyCurrency } from '../lib/memory/currency-rank.mjs';
import { asksForPlan } from '../lib/memory/query-intent.mjs';
import { docRole, sameTopic } from '../lib/memory/doc-role.mjs';
import { defaultRetrievalConfig, validateRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const NOW = new Date('2026-10-08T10:00:00Z');
const currency = defaultRetrievalConfig().currency;

test('docRole reads the plan or result from a doc title', () => {
  assert.equal(docRole('Pre-registration: C5, the forward check'), 'plan');
  assert.equal(docRole('C4 and C5 results: the model after it was frozen'), 'result');
  assert.equal(docRole('S2 results: positive but not proven (fail)'), 'result');
  assert.equal(docRole('Iteration 8 and check C3: results'), 'result');
  assert.equal(docRole('Service runbook'), null);
  assert.equal(docRole('Pass-through proxy notes'), null);
});

test('sameTopic needs a shared identifier or two shared longer words', () => {
  assert.equal(sameTopic('Pre-registration: C5, the forward check', 'C4 and C5 results: the model'), true);
  assert.equal(sameTopic('Pre-registration: C5, the forward check', 'C6 results: the model'), false);
  assert.equal(sameTopic('Plan for the new service', 'Results for the old service'), false);
  assert.equal(sameTopic('Forward model plan', 'Forward model results'), true);
});

test('asksForPlan matches plan wording only', () => {
  assert.equal(asksForPlan('what was pre-registered for C5'), true);
  assert.equal(asksForPlan('the proposal for the cache'), true);
  assert.equal(asksForPlan('What did the C5 check find?'), false);
});

function entry(id, section, fused) {
  return { record: { id, section, subject: section.toLowerCase(), kind: 'archive' }, fused, contributions: [] };
}

const POOL = () => [
  entry('plan_c5', 'Pre-registration: C5, the forward check of the model > Rule', 1),
  entry('result_c5', 'C4 and C5 results: the model on live data > Verdict', 0.8),
  entry('other', 'Service runbook > Restart', 0.5),
];
const ids = (ranked) => ranked.map((item) => item.record.id);

test('applyCurrency steps a plan behind a same-topic result for a present question', () => {
  const ranked = applyCurrency(POOL(), 'present', currency, { query: 'What did the C5 check find?' });
  assert.deepEqual(ids(ranked).slice(0, 2), ['result_c5', 'plan_c5']);
  const plan = ranked.find((item) => item.record.id === 'plan_c5');
  assert.ok(plan.currency.applied.some((item) => item.name === 'plan_superseded_by_result'));
  assert.match(plan.currency.reasons.join(' '), /plan; results in C4 and C5 results/);
});

test('applyCurrency steps a plan back in full whatever the intent: it is not a judgement about time', () => {
  const neutral = applyCurrency(POOL(), 'neutral', currency, { query: 'C5 check' });
  assert.equal(neutral.find((item) => item.record.id === 'plan_c5').currency.applied.at(-1).factor, 0.5);
  const past = applyCurrency(POOL(), 'past', currency, { query: 'What did the C5 check find in 2025?' });
  assert.deepEqual(ids(past).slice(0, 2), ['result_c5', 'plan_c5']);
  // A past question still gets no time multiplier: only the plan step applies.
  assert.deepEqual(past.find((item) => item.record.id === 'result_c5').currency.applied, []);
});

test('applyCurrency leaves a plan alone without a same-topic result, or when the plan is asked for', () => {
  const noResult = POOL().filter((item) => item.record.id !== 'result_c5');
  assert.deepEqual(ids(applyCurrency(noResult, 'present', currency, { query: 'C5 check' })), ['plan_c5', 'other']);
  const unrelated = POOL();
  unrelated[1] = entry('result_c6', 'C6 results: another model > Verdict', 0.8);
  assert.deepEqual(ids(applyCurrency(unrelated, 'present', currency, { query: 'C5 check' })), ['plan_c5', 'result_c6', 'other']);
  assert.deepEqual(ids(applyCurrency(POOL(), 'present', currency, { query: 'what was pre-registered for C5' })), ['plan_c5', 'result_c5', 'other']);
});

test('applyCurrency never pairs a plan with a result from its own doc', () => {
  const pool = [entry('a', 'Plan for C5 > Rule', 1), entry('b', 'Plan for C5 > Results', 0.9)];
  assert.deepEqual(ids(applyCurrency(pool, 'present', currency, { query: 'C5' })), ['a', 'b']);
});

test('policy accepts plan and rejects an out-of-range value', () => {
  assert.equal(currency.plan, 0.5);
  assert.deepEqual(validateRetrievalConfig({ currency: { plan: 0.5 } }, '$.retrieval'), []);
  assert.ok(validateRetrievalConfig({ currency: { plan: 9 } }, '$.retrieval').length > 0);
});

const PLAN_DOC = [
  '# Pre-registration: C5, the forward check of the model',
  '',
  '## Rule',
  '',
  'The C5 check will pass when the forward model beats the baseline on live data. Nothing has run yet.',
  '',
  '## Data',
  '',
  'The C5 check reads the forward window of live data for the model.',
  '',
].join('\n');
const RESULT_DOC = [
  '# C4 and C5 results: the model on live data',
  '',
  '## Verdict',
  '',
  'The C5 check found the forward model did not beat the baseline.',
  '',
].join('\n');

test('end to end: "What did the C5 check find?" returns the results chunk first', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p41-plan-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), doc_import: { classes: { archive: ['docs/reports/**'], transient: [] } } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries({ 'docs/reports/c5-preregistration.md': PLAN_DOC, 'docs/reports/c4-c5-results.md': RESULT_DOC })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  const imported = await runDocImport(root, { ai: 'off', now: NOW, env: {}, paths: ['docs'] });
  assert.equal(imported.ok, true, imported.ok ? '' : JSON.stringify(imported.diagnostics));
  const found = await searchMemory(root, 'What did the C5 check find?', { explain: true });
  assert.equal(found.ok, true);
  assert.equal(found.records[0].doc, 'docs/reports/c4-c5-results.md');
  const plan = found.records.find((record) => record.doc === 'docs/reports/c5-preregistration.md');
  assert.ok(plan, 'the plan is still returned');
  assert.match(plan.rank_reasons.join(' '), /plan_superseded_by_result|plan; results in/);
});
