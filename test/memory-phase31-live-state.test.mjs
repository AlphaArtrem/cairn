// Phase 31: AI reconciliation of live-state facts, and the coverage-gap note.
//
// The third pilot verification left one blocker: three current values were
// still served as current after the documents had moved past them. One is
// cross-document - the fact's own document still carries its quote word for
// word, another document now states a different value for the same thing, the
// two statements share one subject word, and the correcting sentence restates
// the old number. Phase 30 measured what a looser lexical comparator costs (3
// of 5 automatic retirements wrong), so the question is asked in language
// instead, and the answer is acted on only with evidence a machine verified.
//
// The other two are coverage gaps: memory holds no fact at all, and answered
// from an older record instead of saying so.
//
// Hermetic: discovery off, temp projects only, no network, and the model is a
// scripted command provider whose answers each test writes.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject, readMemoryCorpus } from '../lib/memory/store.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { bootMemory, searchMemory } from '../lib/memory/operations.mjs';
import { runReconcile } from '../lib/memory/reconcile.mjs';
import { readReconcileState } from '../lib/memory/reconcile-state.mjs';
import { gapNote, rankGaps } from '../lib/memory/reconcile-state.mjs';
import {
  findCoverageGaps,
  hasValueShape,
  isMalformedReply,
  judgeLiveStateAnswer,
  parseLiveStateObject,
  selectLiveStateFacts,
} from '../lib/memory/reconcile-ai.mjs';
import { recordLine } from '../lib/memory/projections.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const T0 = '2026-09-10T10:00:00Z';
const NOW = new Date('2026-09-23T10:00:00Z');

// The scripted provider. It logs every request and answers from `answers.json`:
// `checks` by fact id for a live-state check, `extract` by file for a gap
// extraction. An answer may be a raw string, which is what a malformed reply
// is made of.
const STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const script = JSON.parse(readFileSync(new URL('./answers.json', import.meta.url), 'utf8'));
appendFileSync(new URL('./requests.jsonl', import.meta.url), JSON.stringify({
  kind: input.kind,
  fact: input.request.fact ? input.request.fact.id : null,
  file: input.request.file ?? null,
  documents: (input.request.documents ?? []).map((document) => document.file),
  chars: JSON.stringify(input.request).length,
}) + '\\n');
if (script.quota) {
  process.stderr.write("You've hit your usage limit. Try again in 2 hours 5 minutes.\\n");
  process.exit(1);
}
if (input.kind === 'mnema.reconcile-live-state') {
  const answer = script.checks[input.request.fact.id] ?? script.checks.default;
  if (answer === undefined) throw new Error('no scripted answer for ' + input.request.fact.id);
  process.stdout.write(typeof answer === 'string' ? answer : JSON.stringify(answer));
} else {
  const shown = input.request.lines.map((line) => Number(line.split('|')[0]));
  const facts = (script.extract?.[input.request.file] ?? [])
    .filter((fact) => fact.start_line >= Math.min(...shown) && fact.start_line <= Math.max(...shown));
  process.stdout.write(JSON.stringify({ facts }));
}
`;

// ---------------------------------------------------------------------------
// The fixture: one value, two documents
//
// `docs/runbook.md` is where the accepted fact comes from, and its quoted line
// is untouched: freshness and the deterministic reconciliation pass both see
// a fact its own document still supports.
const RUNBOOK = [
  '# Runbook',
  '',
  '## Change log',
  '',
  '- 2026-09-10: the launcher floor was raised. It refuses to start below `sum(seeds) + reserve` = **4.75 units** of seeds plus the reserve.',
  '',
].join('\n');

// `docs/live-state.md` is a different document that has moved past it: the
// same quantity, a different value, and the old number restated beside the
// new one, which is what the lexical comparator reads as agreement.
const LIVE_STATE = [
  '# Live state',
  '',
  '## Current limits',
  '',
  '| setting | value |',
  '| --- | --- |',
  '| launcher floor | the launcher refuses to start below `sum(seeds) + reserve` = **4.45 units** (4.75 while both extra workers were on). |',
  '',
  '## Current worker roster',
  '',
  '- Four workers are active today: alpha at 0.30, beta at 0.30, gamma at 0.11, and delta at 0.09.',
  '- Two workers were retired on 2026-09-21 and their buckets drained.',
  '',
].join('\n');

const FLOOR_QUOTE = 'the launcher refuses to start below `sum(seeds) + reserve` = **4.45 units** (4.75 while both extra';

function accepted(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'invariant',
    scope: 'project',
    subject: 'launcher floor',
    statement: 'The launcher currently refuses to start below sum(seeds) + reserve = 4.75 units.',
    status: 'accepted',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [{
      kind: 'file',
      ref: 'docs/runbook.md:5',
      quote: 'the launcher floor was raised. It refuses to start below `sum(seeds) + reserve` = **4.75 units**',
      observed_at: T0,
    }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: T0 },
    tags: ['doc-fact'],
    created_by: 'importer',
    created_at: T0,
    ...overrides,
  };
}

function coverageEntry(factIds, { sha = 'sha256:current' } = {}) {
  return {
    sha256: sha,
    lines: 20,
    rules: { facts: factIds.length },
    ai: { state: 'complete', sections_total: 1, sections_done: [], facts: factIds.length, dropped: 0, malformed: 0, calls: 1 },
    fact_ids: factIds,
    complete: true,
    updated_at: T0,
  };
}

function toJsonl(records) {
  return records.length === 0 ? '' : `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

// A temp project with the two documents, the accepted fact, and the scripted
// provider. `provider: 'none'` leaves the project without one.
async function fixtureProject({
  records = [accepted('mem_floor')],
  inbox = [],
  files = { 'docs/runbook.md': RUNBOOK, 'docs/live-state.md': LIVE_STATE },
  coverage = { 'docs/runbook.md': coverageEntry(['mem_floor']), 'docs/live-state.md': coverageEntry([]) },
  answers = { checks: {}, extract: {} },
  reconcile = {},
  provider = 'command',
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p31-'));
  await initMemoryProject(root);
  await writeFile(join(root, '.mnema', 'events.jsonl'), toJsonl(records), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  const policy = { ...defaultPolicy(), reconcile };
  policy.auto_review = provider === 'command'
    ? { ai: { provider: 'command', command: ['node', 'stub.mjs'] } }
    : { ai: { provider: 'none' } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  await writeFile(join(root, 'stub.mjs'), STUB, 'utf8');
  await writeFile(join(root, 'answers.json'), `${JSON.stringify(answers, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(root, path.includes('/') ? path : path), text, 'utf8').catch(async (error) => {
      if (error.code !== 'ENOENT') throw error;
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(root, path.slice(0, path.lastIndexOf('/'))), { recursive: true });
      await writeFile(join(root, path), text, 'utf8');
    });
  }
  await writeFile(join(root, '.mnema', 'doc-coverage.json'),
    `${JSON.stringify({ schema: 'mnema.doc-coverage.v1', docs: coverage }, null, 2)}\n`, 'utf8');
  return root;
}

async function requestsOf(root) {
  const text = await readFile(join(root, 'requests.jsonl'), 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// The answer a well-behaved model gives for the cross-document case.
const SUPERSEDED_ANSWER = {
  verdict: 'superseded',
  file: 'docs/live-state.md',
  start_line: 7,
  end_line: 7,
  quote: FLOOR_QUOTE,
  new_statement: 'The launcher refuses to start below sum(seeds) + reserve = 4.45 units.',
  reason: 'The current limits table now gives 4.45 units and names 4.75 as the older value.',
};

// ---------------------------------------------------------------------------
// The blocker: a value superseded in another document

test('a value superseded in a DIFFERENT document is caught, and only with a verified quote', async () => {
  const root = await fixtureProject({ answers: { checks: { mem_floor: SUPERSEDED_ANSWER } } });

  // The deterministic pass is right and useless here: the fact's own document
  // still says what it always said, and the document that moved has no fact of
  // its own to compare against.
  const deterministic = await runReconcile(root, { ai: 'off', dryRun: true });
  assert.equal(deterministic.ok, true);
  assert.equal(deterministic.totals.findings, 0);
  assert.match(deterministic.text, /live-state pass is off/);

  const run = await runReconcile(root);
  assert.equal(run.ok, true);
  assert.equal(run.live_state.superseded, 1, 'the cross-document value is superseded');
  assert.equal(run.live_state.calls, 1);

  const corpus = await readMemoryCorpus(root);
  const target = corpus.records.find((record) => record.id === 'mem_floor');
  assert.equal(target.status, 'superseded');

  // Auditable: reviewer auto, citing the old line and the new one.
  const tombstone = corpus.records.find((record) => record.id === target.superseded_by[0]);
  assert.equal(tombstone.review.reviewed_by, 'auto');
  const refs = tombstone.evidence.map((entry) => entry.ref);
  assert.ok(refs.includes('docs/runbook.md:5'), 'the old evidence');
  assert.ok(refs.some((ref) => ref.startsWith('docs/live-state.md:7')), 'the new evidence');

  // The replacement was extracted from the quoted lines and is in the inbox
  // as an ordinary doc-fact candidate, quote and all.
  const replacement = corpus.records.find((record) => record.status === 'candidate' && /4\.45/.test(record.statement));
  assert.ok(replacement, 'the replacement fact exists');
  assert.equal(replacement.evidence[0].ref, 'docs/live-state.md:7');
  assert.ok(LIVE_STATE.includes(replacement.evidence[0].quote.split('...')[0].slice(0, 30)));

  // And the superseded value is gone from what an agent is served.
  const search = await searchMemory(root, 'launcher floor', {});
  assert.equal(search.records.some((record) => record.id === 'mem_floor'), false);
});

test('a model claim without a verifiable quote escalates and changes nothing', async () => {
  const invented = { ...SUPERSEDED_ANSWER, quote: 'the launcher floor is now 3.10 units per worker bucket', start_line: 7, end_line: 7 };
  const root = await fixtureProject({ answers: { checks: { mem_floor: invented } } });

  const run = await runReconcile(root);
  assert.equal(run.live_state.escalated, 1);
  assert.equal(run.live_state.superseded, 0);
  assert.equal(run.live_state.disputed, 0);
  assert.match(run.text, /escalated/);

  const corpus = await readMemoryCorpus(root);
  assert.equal(corpus.records.find((record) => record.id === 'mem_floor').status, 'accepted');
  assert.equal(corpus.records.filter((record) => record.status === 'candidate' && /4\.45/.test(record.statement)).length, 0);

  // The escalation is kept, so it is not lost when the run's output scrolls by.
  const state = await readReconcileState(root);
  assert.equal(state.facts.mem_floor.verdict, 'unclear');
});

test('a replacement claiming a number its quoted lines do not state escalates', async () => {
  const widened = { ...SUPERSEDED_ANSWER, new_statement: 'The launcher refuses to start below sum(seeds) + reserve = 4.45 units, across all 8 workers.' };
  const root = await fixtureProject({ answers: { checks: { mem_floor: widened } } });
  const run = await runReconcile(root);
  assert.equal(run.live_state.escalated, 1);
  assert.match(run.live_state.items[0].reason, /which the quoted lines do not state/);
});

test('a malformed reply escalates rather than failing the run or labelling the fact', async () => {
  const root = await fixtureProject({ answers: { checks: { mem_floor: { verdict: 'superseded' } } } });
  const run = await runReconcile(root);
  assert.equal(run.ok, true);
  assert.equal(run.live_state.escalated, 1);
  assert.equal(run.live_state.failed, 0);
  assert.equal(run.live_state.superseded, 0);
  assert.match(run.live_state.items[0].reason, /could not read/);
  const corpus = await readMemoryCorpus(root);
  assert.equal(corpus.records.find((record) => record.id === 'mem_floor').status, 'accepted');
});

test('with no provider the pass is a no-op that says so', async () => {
  const root = await fixtureProject({ provider: 'none' });
  const run = await runReconcile(root);
  assert.equal(run.ok, true);
  assert.equal(run.live_state.calls, 0);
  assert.equal(run.live_state.provider, 'none');
  assert.match(run.text, /no AI provider is available/);
  assert.deepEqual(await requestsOf(root), []);
});

test('a record a human reviewed is labelled, never retired by the model', async () => {
  const root = await fixtureProject({
    records: [accepted('mem_floor', { review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 } })],
    answers: { checks: { mem_floor: SUPERSEDED_ANSWER } },
  });
  const run = await runReconcile(root);
  assert.equal(run.live_state.superseded, 0);
  assert.equal(run.live_state.disputed, 1);

  const corpus = await readMemoryCorpus(root);
  assert.equal(corpus.records.find((record) => record.id === 'mem_floor').status, 'accepted');
  const search = await searchMemory(root, 'launcher floor', {});
  const line = search.records.filter((record) => record.id === 'mem_floor').map(recordLine).join('\n');
  assert.match(line, /PENDING CORRECTION/);
});

test('a confirmed fact is not asked about again until the documents change', async () => {
  const confirm = {
    verdict: 'current',
    file: 'docs/runbook.md',
    start_line: 5,
    end_line: 5,
    quote: 'It refuses to start below `sum(seeds) + reserve` = **4.75 units** of seeds',
    new_statement: '',
    reason: 'The runbook still states 4.75 units.',
  };
  const root = await fixtureProject({ answers: { checks: { mem_floor: confirm } } });

  const first = await runReconcile(root);
  assert.equal(first.live_state.confirmed, 1);
  assert.equal(first.live_state.calls, 1);
  const state = await readReconcileState(root);
  assert.equal(state.facts.mem_floor.verdict, 'current');
  assert.match(state.facts.mem_floor.fingerprint, /^sha256:/);

  const second = await runReconcile(root);
  assert.equal(second.live_state.calls, 0, 'the second run spends nothing');
  assert.equal(second.live_state.skipped_confirmed, 1);

  // Editing the text the check was judged against re-opens the question; an
  // edit somewhere the check never looked does not.
  await writeFile(join(root, 'docs/live-state.md'), LIVE_STATE.replace('4.45 units', '4.40 units'), 'utf8');
  const third = await runReconcile(root);
  assert.equal(third.live_state.calls, 1);
});

test('a confirmation without a quote leaves the record exactly as it was', async () => {
  const vague = {
    verdict: 'current',
    file: 'docs/runbook.md',
    start_line: 5,
    end_line: 5,
    quote: 'I checked the runbook and it looks right',
    new_statement: '',
    reason: 'still current',
  };
  const root = await fixtureProject({ answers: { checks: { mem_floor: vague } } });
  const run = await runReconcile(root);
  assert.equal(run.live_state.unchanged, 1);
  assert.equal(run.live_state.confirmed, 0);
  const state = await readReconcileState(root);
  assert.equal(state.facts.mem_floor, undefined, 'nothing is recorded as confirmed');
});

test('the per-run call cap bounds the pass, and the rest wait for the next run', async () => {
  const many = Array.from({ length: 6 }, (_, index) => accepted(`mem_floor_${index}`, {
    subject: `launcher floor ${index}`,
    statement: `Worker ${index} currently runs with a floor of 4.75 units.`,
  }));
  const root = await fixtureProject({
    records: many,
    coverage: { 'docs/runbook.md': coverageEntry(many.map((record) => record.id)), 'docs/live-state.md': coverageEntry([]) },
    answers: { checks: { default: { ...SUPERSEDED_ANSWER, verdict: 'unclear', file: '', start_line: 0, end_line: 0, quote: '', new_statement: '', reason: 'not enough context' } } },
    reconcile: { max_checks_per_run: 2, max_gap_extractions: 0 },
  });
  const run = await runReconcile(root);
  assert.equal(run.live_state.selected, 6);
  assert.equal(run.live_state.calls, 2);
  const requests = await requestsOf(root);
  assert.equal(requests.filter((item) => item.kind === 'mnema.reconcile-live-state').length, 2);
});

test('a provider that runs out ends the pass after one call: the rest is deferred and nothing is decided', async () => {
  const many = Array.from({ length: 4 }, (_, index) => accepted(`mem_floor_${index}`, {
    subject: `launcher floor ${index}`,
    statement: `Worker ${index} currently runs with a floor of 4.75 units.`,
  }));
  const root = await fixtureProject({
    records: many,
    coverage: { 'docs/runbook.md': coverageEntry(many.map((record) => record.id)), 'docs/live-state.md': coverageEntry([]) },
    answers: { quota: true, checks: {}, extract: {} },
  });
  const run = await runReconcile(root);
  assert.equal(run.ok, true);
  assert.equal((await requestsOf(root)).length, 1, 'one provider call');
  assert.equal(run.live_state.ai_calls, 1);
  assert.deepEqual(run.live_state.ai_failures, { quota: 1 });
  assert.equal(run.live_state.ai_unavailable.class, 'quota');
  assert.equal(run.live_state.superseded + run.live_state.disputed + run.live_state.escalated, 0, 'nothing is decided without an answer');
  assert.ok(run.live_state.deferred >= 3, 'the facts after the failed one are deferred');
  assert.match(run.text, /AI reviewer unavailable: command until \S+ \(quota\)/);
  const state = await readReconcileState(root);
  assert.deepEqual(state.facts, {}, 'no fact was labelled or marked confirmed');

  // The next run does not even try.
  const again = await runReconcile(root);
  assert.equal((await requestsOf(root)).length, 1);
  assert.equal(again.live_state.ai_calls, 0);
  assert.equal(again.live_state.ai_unavailable.class, 'quota');
});

test('one check shows bounded, chosen documents rather than the whole doc set', async () => {
  const root = await fixtureProject({
    answers: { checks: { mem_floor: { ...SUPERSEDED_ANSWER, verdict: 'unclear', file: '', start_line: 0, end_line: 0, quote: '', new_statement: '', reason: 'unsure' } } },
    reconcile: { max_docs_per_check: 2, max_doc_chars: 2000, max_gap_extractions: 0 },
  });
  await runReconcile(root);
  const [request] = await requestsOf(root);
  assert.deepEqual(request.documents, ['docs/runbook.md', 'docs/live-state.md'], 'its own document, then the one that most plausibly supersedes it');
  assert.ok(request.chars < 4000, `the request stays small (${request.chars} characters)`);
});

// ---------------------------------------------------------------------------
// Coverage gaps

test('a "current state" section no accepted fact cites is a gap, extracted and noted', async () => {
  const root = await fixtureProject({
    answers: {
      checks: { mem_floor: { ...SUPERSEDED_ANSWER, verdict: 'unclear', file: '', start_line: 0, end_line: 0, quote: '', new_statement: '', reason: 'unsure' } },
      extract: {
        'docs/live-state.md': [{
          type: 'result',
          subject: 'worker roster',
          statement: 'Four workers are active today: alpha at 0.30, beta at 0.30, gamma at 0.11, and delta at 0.09.',
          tags: ['roster'],
          start_line: 11,
          end_line: 11,
          quote: 'Four workers are active today: alpha at 0.30, beta at 0.30, gamma at 0.11',
        }],
      },
    },
    reconcile: { max_gap_extractions: 2 },
  });

  const run = await runReconcile(root);
  assert.ok(run.live_state.gaps >= 1, 'the roster section is a gap');
  assert.ok(run.live_state.gap_list.some((gap) => /roster/i.test(gap.heading)));
  assert.equal(run.live_state.gap_facts, 1);

  const corpus = await readMemoryCorpus(root);
  assert.ok(corpus.records.some((record) => record.status === 'candidate' && /Four workers are active/.test(record.statement)));

  // Until that candidate is reviewed, memory says it has nothing rather than
  // answering from an older record.
  const search = await searchMemory(root, 'which workers are on the roster right now', {});
  assert.match(search.text, /Coverage gap for this topic/);
  assert.match(search.text, /roster/i);

  const boot = await bootMemory(root, { task: 'check the current worker roster before acting' });
  assert.match(boot.text, /Coverage gap for this topic/);

  // An unrelated topic gets no note.
  const other = await searchMemory(root, 'how do database migrations run', {});
  assert.doesNotMatch(other.text, /Coverage gap for this topic/);
});

test('gap extraction is bounded by its own cap', async () => {
  const root = await fixtureProject({
    answers: { checks: { mem_floor: { ...SUPERSEDED_ANSWER, verdict: 'unclear', file: '', start_line: 0, end_line: 0, quote: '', new_statement: '', reason: 'unsure' } }, extract: {} },
    reconcile: { max_gap_extractions: 0 },
  });
  const run = await runReconcile(root);
  assert.ok(run.live_state.gaps >= 1);
  assert.equal(run.live_state.gap_calls, 0);
  const requests = await requestsOf(root);
  assert.equal(requests.filter((item) => item.kind === 'mnema.doc-extract').length, 0);
});

// ---------------------------------------------------------------------------
// The pieces, checked on their own

test('the answer parser takes exactly the expected object and nothing else', () => {
  const good = parseLiveStateObject(SUPERSEDED_ANSWER);
  assert.equal(good.ok, true);
  assert.equal(good.verdict.verdict, 'superseded');
  assert.equal(parseLiveStateObject({ ...SUPERSEDED_ANSWER, extra: 1 }).ok, false);
  assert.equal(parseLiveStateObject({ ...SUPERSEDED_ANSWER, verdict: 'retire' }).ok, false);
  assert.equal(parseLiveStateObject({ ...SUPERSEDED_ANSWER, start_line: '7' }).ok, false);
  assert.equal(parseLiveStateObject({ ...SUPERSEDED_ANSWER, end_line: 1 }).ok, false);
  assert.equal(parseLiveStateObject({ ...SUPERSEDED_ANSWER, reason: '' }).ok, false);
  assert.equal(parseLiveStateObject('superseded').ok, false);
  assert.equal(parseLiveStateObject(null).ok, false);
});

test('a reply this pass cannot read is told apart from a call that never arrived', () => {
  assert.equal(isMalformedReply('reviewer output is not valid JSON', false), true);
  assert.equal(isMalformedReply('answer must have exactly end_line, file', false), true);
  assert.equal(isMalformedReply('anything at all', true), true);
  assert.equal(isMalformedReply('status 503 (overloaded_error)', false), false);
  assert.equal(isMalformedReply('run time box reached', false), false);
  assert.equal(isMalformedReply('request timed out after 120000 ms', false), false);
});

test('selection is the current-value facts, bounded and deterministic', () => {
  const coverage = { docs: { 'docs/runbook.md': coverageEntry([]) } };
  const live = accepted('mem_live');
  const undated = accepted('mem_general', { statement: 'Workers are named after letters of the alphabet.' });
  const elsewhere = accepted('mem_elsewhere', { evidence: [{ kind: 'file', ref: 'docs/other.md:3', quote: 'x', observed_at: T0 }] });
  const selected = selectLiveStateFacts([live, undated, elsewhere], { coverage });
  assert.deepEqual(selected.map((item) => item.record.id), ['mem_live']);
  assert.deepEqual(selectLiveStateFacts([live], { coverage, labelled: new Set(['mem_live']) }), []);
  assert.deepEqual(selectLiveStateFacts([live], { coverage, docs: ['docs/other.md'] }), []);
  assert.equal(hasValueShape(live), true);
  assert.equal(hasValueShape(undated), false);
});

test('the gates decide, not the verdict word', () => {
  const record = accepted('mem_floor');
  const texts = new Map([['docs/live-state.md', LIVE_STATE.split('\n')]]);
  const parsed = parseLiveStateObject(SUPERSEDED_ANSWER).verdict;
  assert.equal(judgeLiveStateAnswer(record, parsed, texts).action, 'supersede');

  // A document that was never sent.
  assert.equal(judgeLiveStateAnswer(record, { ...parsed, file: 'docs/elsewhere.md' }, texts).action, 'escalate');
  // The right document, the wrong lines.
  assert.equal(judgeLiveStateAnswer(record, { ...parsed, start: 1, end: 2 }, texts).action, 'escalate');
  // A replacement that states nothing the record does not already state.
  assert.equal(judgeLiveStateAnswer(record, { ...parsed, statement: 'The launcher refuses to start below the floor.' }, texts).action, 'escalate');
  // Unclear is never silently kept.
  assert.equal(judgeLiveStateAnswer(record, { ...parsed, verdict: 'unclear' }, texts).action, 'escalate');
});

// The three arithmetic checks on top of the model's judgement. Each one was
// added because it caught a wrong supersession on a copy of a real store: a
// document that restated a measurement with the window it covered, the same
// rent written in two units, and a nine-number record "replaced" by a
// fragment quoting one number that matched none of its labels.

const CLAIMS_DOC = [
  '# Claims',
  '',
  '## Current costs',
  '',
  '- The tip and fee measurement covered 414 attempts from 2026-08-22 to 2026-09-05: mean tip 0.000096 units and fee 0.000018 units per fill.',
  '- Reserved storage is ~0.00204 units per new item, and it comes back on the sweep.',
  '- The trailing window reads 12.04% (CI 2.37..24.25) and stays above zero.',
  '',
].join('\n');

function answerFor(overrides) {
  return parseLiveStateObject({
    verdict: 'superseded',
    file: 'docs/claims.md',
    start_line: 5,
    end_line: 5,
    quote: 'The tip and fee measurement covered 414 attempts from 2026-08-22 to 2026-09-05',
    new_statement: 'x',
    reason: 'the document now says otherwise',
    ...overrides,
  }).verdict;
}

test('a replacement that only adds a date has restated the measurement, not replaced it', () => {
  const texts = new Map([['docs/claims.md', CLAIMS_DOC.split('\n')]]);
  const record = accepted('mem_costs', {
    type: 'result',
    subject: 'tip and fee measurement',
    statement: 'The real book currently charges mean tip 0.000096 units and fee 0.000018 units per fill over 414 attempts.',
  });
  const decision = judgeLiveStateAnswer(record, answerFor({
    new_statement: 'The measurement covered 414 attempts from 2026-08-22 to 2026-09-05 with mean tip 0.000096 units and fee 0.000018 units per fill.',
  }), texts);
  assert.equal(decision.action, 'escalate');
  assert.match(decision.reason, /no number the record does not already state/);
});

test('the same quantity written in another unit is not a new value', () => {
  const texts = new Map([['docs/claims.md', CLAIMS_DOC.split('\n')]]);
  const record = accepted('mem_storage', {
    subject: 'reserved storage',
    statement: 'Reserved storage is currently 2,040,000 lamports per new item and is returned later.',
  });
  const decision = judgeLiveStateAnswer(record, answerFor({
    start_line: 6,
    end_line: 6,
    quote: 'Reserved storage is ~0.00204 units per new item, and it comes back on the sweep',
    new_statement: 'Reserved storage is ~0.00204 units per new item and comes back on the sweep.',
  }), texts);
  assert.equal(decision.action, 'escalate');
  assert.match(decision.reason, /in a unit the record does not use/);
});

test('a fragment that matches none of a numeric record\'s labels does not replace it', () => {
  const texts = new Map([['docs/claims.md', CLAIMS_DOC.split('\n')]]);
  const record = accepted('mem_gate', {
    type: 'result',
    subject: 'candidate gate result',
    statement: 'The candidate currently passes every gate: 9.43% at the promotion size, CI 3.64..16.12, and a 44-day tape.',
  });
  const decision = judgeLiveStateAnswer(record, answerFor({
    start_line: 7,
    end_line: 7,
    quote: 'The trailing window reads 12.04% (CI 2.37..24.25) and stays above zero',
    new_statement: 'The trailing window reads 12.04% (CI 2.37..24.25).',
  }), texts);
  assert.equal(decision.action, 'escalate');
  assert.match(decision.reason, /no labelled quantity/);
});

test('a record that states no number at all can still be superseded by one that does', () => {
  const texts = new Map([['docs/live-state.md', LIVE_STATE.split('\n')]]);
  const record = accepted('mem_arms', {
    type: 'decision',
    subject: 'worker roster',
    statement: 'Work is split across three workers since 2026-09-10T00:09:14Z.',
  });
  const decision = judgeLiveStateAnswer(record, parseLiveStateObject({
    verdict: 'superseded',
    file: 'docs/live-state.md',
    start_line: 11,
    end_line: 11,
    quote: 'Four workers are active today: alpha at 0.30, beta at 0.30, gamma at 0.11',
    new_statement: 'Four workers are active today: alpha at 0.30, beta at 0.30, gamma at 0.11.',
    reason: 'the roster changed',
  }).verdict, texts);
  assert.equal(decision.action, 'supersede');
});

test('coverage gaps are the current-state sections nothing cites, and gap notes rank by topic', () => {
  const lines = LIVE_STATE.split('\n');
  const none = findCoverageGaps('docs/live-state.md', lines, []);
  assert.deepEqual(none.map((gap) => gap.topic), ['launcher floor', 'Four workers are active today: alpha at 0.30, beta at 0.30, gamma']);

  // A gap is a run of uncited lines, not a whole section: the roster is still
  // a gap once the limits row beside it has a fact.
  const citing = [accepted('mem_limits', { evidence: [{ kind: 'file', ref: 'docs/live-state.md:7', quote: 'x', observed_at: T0 }] })];
  const remaining = findCoverageGaps('docs/live-state.md', lines, citing);
  assert.deepEqual(remaining.map((gap) => gap.heading), ['Live state > Current worker roster']);

  assert.equal(rankGaps(remaining, 'database migrations').length, 0);
  assert.match(gapNote({ gaps: remaining }, 'the current worker roster'), /memory holds no accepted fact/);
  assert.equal(gapNote({ gaps: [] }, 'anything'), null);
});
