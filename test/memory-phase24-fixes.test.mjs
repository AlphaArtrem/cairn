// Phase 24 regressions for the defects the independent verification of the
// Phase 23 pilot found (D2-D6 in its report, plus bugs B14, B16, B18, B19).
// Each test names its defect. Hermetic: discovery is off, the AI reviewer is a
// scripted local command, nothing touches the network or a real project.
//
// The last test is the measurement: one fixture reproducing the pilot's shape
// (a doc edited after import so every citation is off by six lines, a
// retirement stuck in the inbox, placeholder script records, meta-facts) run
// through the pre-Phase-24 pipeline and the current one, so the improvement is
// a number and not a claim.
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { runAutoReview, acceptanceThreshold, countEscalationCauses, isRetryableEscalation } from '../lib/memory/auto-review.mjs';
import { defaultAutoReviewConfig, isLegacyScriptPlaceholder } from '../lib/memory/auto-review-config.mjs';
import { createGitRunner, quoteExcerpt, fileLines, verifyRecordEvidence } from '../lib/memory/evidence-verify.mjs';
import { buildReviewRequest } from '../lib/memory/ai-reviewer.mjs';
import { createReanchorContext, locateQuoteLines, reanchorEvidence } from '../lib/memory/reanchor.mjs';
import {
  buildBootContext,
  isDocMetaFact,
  memoryDoctorReport,
  pendingCorrections,
  annotatePendingCorrections,
} from '../lib/memory/projections.mjs';
import { findToolRecords, toolPreferenceClass } from '../lib/memory/search.mjs';
import { importScriptCandidates } from '../lib/memory/importers/scripts.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const T0 = '2026-09-01T10:00:00Z';
const NOW = new Date('2026-09-21T12:00:00Z');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  return { ...env, ...extra };
}

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, env: cleanEnv() });
  return stdout.trim();
}

function toJsonl(records) {
  return records.map((item) => JSON.stringify(item)).join('\n') + (records.length > 0 ? '\n' : '');
}

async function readJsonl(root, name) {
  const text = await readFile(join(root, '.mnema', name), 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------
// Fixture

function candidate(id, overrides = {}) {
  return {
    schema_version: 'project-memory.event.v1',
    id,
    type: 'trap',
    scope: 'project',
    subject: id.replace(/^mem_/, '').replace(/_/g, ' '),
    statement: `Statement for ${id}.`,
    status: 'candidate',
    valid_from: T0,
    valid_until: null,
    supersedes: [],
    superseded_by: [],
    evidence: [],
    confidence: 'medium',
    review: { state: 'unreviewed', reviewed_by: null, reviewed_at: null },
    tags: [],
    created_by: 'importer',
    created_at: T0,
    ...overrides,
  };
}

function accepted(id, overrides = {}) {
  return candidate(id, {
    status: 'accepted',
    review: { state: 'reviewed', reviewed_by: 'human', reviewed_at: T0 },
    created_by: 'agent',
    ...overrides,
  });
}

// The reviewer stub answers the way a real reviewer does: it checks whether
// the excerpt it was handed actually contains the quoted text. That is exactly
// the behaviour the pilot's line-offset bug defeated - the model was shown
// unrelated lines and, correctly, said "insufficient".
const AI_STUB = `
import { readFileSync, appendFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-calls.jsonl', import.meta.url), JSON.stringify(input) + '\\n');
const mode = readFileSync(new URL('./ai-confidence.txt', import.meta.url), 'utf8').trim();
if (mode === 'fail') {
  // An unreadable answer fails each call without making the provider
  // unavailable (a command that kept exiting non-zero would, ai-health.mjs).
  process.stdout.write('the reviewer is having a bad day');
  process.exit(0);
}
const confidence = Number(mode);
const flat = (text) => String(text ?? '').replace(/\\s+/g, ' ').trim();
const evidence = input.request?.evidence ?? [];
const shown = evidence.filter((item) => item.quote && flat(item.excerpt).includes(flat(item.quote)));
const answer = evidence.length > 0 && shown.length === evidence.length
  ? { verdict: 'supports', confidence, reason: 'The excerpt contains the quoted text.' }
  : { verdict: 'insufficient', confidence: 0.6, reason: 'The excerpt does not contain the cited quote.' };
process.stdout.write(JSON.stringify(answer));
`;

const COMMAND_AI = { provider: 'command', command: ['node', 'ai-stub.mjs'] };

// The runbook as it was imported: the facts live at lines 3, 6, 9, 12, 15.
const RUNBOOK_AT_IMPORT = [
  '# Runbook',
  '',
  'Only the release manager runs the publish step; an agent never does.',
  '',
  'Rerunning the export after a partial failure double-counts every row already written.',
  '',
  'Schema changes are additive: a column is added, never renamed in place.',
  '',
  'The staging queue holds 500 items and drains in about four minutes.',
  '',
  'The nightly reconciliation job reads the ledger, never the cache.',
  '',
].join('\n');

// The same doc after an edit inserted six lines at the top: every fact moved.
const RUNBOOK_NOW = [
  '# Runbook',
  '',
  '> Status: reviewed 2026-09-20.',
  '',
  '## Scope',
  '',
  'This page covers the export and publish path only.',
  '',
  'Only the release manager runs the publish step; an agent never does.',
  '',
  'Rerunning the export after a partial failure double-counts every row already written.',
  '',
  'Schema changes are additive: a column is added, never renamed in place.',
  '',
  'The staging queue holds 500 items and drains in about four minutes.',
  '',
  'The nightly reconciliation job reads the ledger, never the cache.',
  '',
].join('\n');

async function project({ policy, events = [], inbox = [], confidence = '0.72', runbook = RUNBOOK_NOW } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-phase24-'));
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'docs', 'runbook.md'), runbook, 'utf8');
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'Add the runbook']);
  await initMemoryProject(root, { now: new Date(T0) });
  const dir = join(root, '.mnema');
  await writeFile(join(dir, 'events.jsonl'), toJsonl(events), 'utf8');
  await writeFile(join(dir, 'inbox.jsonl'), toJsonl(inbox), 'utf8');
  await writeFile(join(dir, 'policy.yaml'), JSON.stringify({ ...defaultPolicy(), ...policy }, null, 2), 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  await writeFile(join(root, 'ai-confidence.txt'), confidence, 'utf8');
  return root;
}

// The five runbook facts, each citing the line it sat on before the edit.
const STALE_FACTS = Object.freeze([
  { id: 'mem_import_doc_publish', type: 'operator_action', line: 3, subject: 'publish step operator', quote: 'Only the release manager runs the publish step; an agent never does.' },
  { id: 'mem_import_doc_export', type: 'trap', line: 5, subject: 'export rerun double count', quote: 'Rerunning the export after a partial failure double-counts every row already written.' },
  { id: 'mem_import_doc_schema', type: 'invariant', line: 7, subject: 'schema changes additive', quote: 'Schema changes are additive: a column is added, never renamed in place.' },
  { id: 'mem_import_doc_queue', type: 'result', line: 9, subject: 'staging queue size', quote: 'The staging queue holds 500 items and drains in about four minutes.' },
  { id: 'mem_import_doc_nightly', type: 'invariant', line: 11, subject: 'nightly job source', quote: 'The nightly reconciliation job reads the ledger, never the cache.' },
]);

function staleCandidates() {
  return STALE_FACTS.map((fact) => candidate(fact.id, {
    type: fact.type,
    subject: fact.subject,
    statement: fact.quote,
    tags: ['imported', 'docs', 'doc-fact'],
    evidence: [{ kind: 'file', ref: `docs/runbook.md:${fact.line}`, quote: fact.quote, observed_at: T0 }],
  }));
}

// ---------------------------------------------------------------------------
// D2 - candidate evidence is re-anchored before it is verified

test('D2: a candidate citing pre-edit line offsets is re-anchored and accepted, not escalated', async () => {
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } }, inbox: staleCandidates() });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.ok(result.ok);
  assert.equal(result.counts.escalated, 0, result.text);
  assert.equal(result.counts.accepted, STALE_FACTS.length);
  assert.equal(result.reanchored, STALE_FACTS.length);

  // The ledger records point at the text as it is now, six lines lower.
  const ledger = await readJsonl(root, 'events.jsonl');
  const byId = new Map(ledger.map((record) => [record.id, record]));
  for (const fact of STALE_FACTS) {
    assert.equal(byId.get(fact.id).evidence[0].ref, `docs/runbook.md:${fact.line + 6}`);
  }
  // And the move is on the record, not only in the run output.
  const stages = byId.get('mem_import_doc_export').review.auto_review.stages;
  const reanchor = stages.find((item) => item.stage === 'reanchor');
  assert.match(reanchor.detail, /docs\/runbook\.md:5 -> docs\/runbook\.md:11 \(exact\)/);
});

test('D2: a quote that is nowhere in the file is still a contradiction, not a re-anchor', async () => {
  const fabricated = candidate('mem_import_doc_fake', {
    type: 'trap',
    subject: 'fabricated claim',
    statement: 'The export retries three times before giving up.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:5', quote: 'The export retries three times before giving up.', observed_at: T0 }],
  });
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } }, inbox: [fabricated] });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(result.counts.rejected, 1, result.text);
  assert.equal(result.reanchored, 0);
  assert.match(result.items[0].reason, /quoted text does not appear/);
});

test('D2: a renamed file is followed, and a loose match moves the ref without verifying the claim', async () => {
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } } });
  await git(root, ['mv', 'docs/runbook.md', 'docs/operations.md']);
  await git(root, ['commit', '-q', '-m', 'Rename the runbook']);
  const context = createReanchorContext(root, { git: createGitRunner(root) });

  const moved = await reanchorEvidence(candidate('mem_moved', {
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:5', quote: STALE_FACTS[1].quote, observed_at: T0 }],
  }), context);
  assert.equal(moved.evidence[0].ref, 'docs/operations.md:11');
  assert.equal(moved.moves[0].how, 'exact-renamed');

  // A quote whose wording drifted is found by the bounded fuzzy search, so the
  // reviewer reads the right paragraph - but verification still refuses it.
  const lines = fileLines(RUNBOOK_NOW);
  const fuzzy = locateQuoteLines(lines, 'Rerunning the export after a partial failure double counts every single row already written', 5);
  assert.deepEqual({ start: fuzzy.start, how: fuzzy.how }, { start: 11, how: 'fuzzy' });
  const verified = await verifyRecordEvidence(root, candidate('mem_fuzzy', {
    evidence: [{ kind: 'file', ref: 'docs/operations.md:11', quote: 'Rerunning the export after a partial failure double counts every single row already written', observed_at: T0 }],
  }));
  assert.equal(verified.evidence[0].status, 'contradicted');
});

test('D2: review auto --retry-escalated re-runs only evidence and reviewer escalations, and a failed call is retried on its own', async () => {
  // The facts cite the doc exactly as it stands, so nothing is re-anchored and
  // the only thing that changes between the runs is the reviewer itself.
  const facts = STALE_FACTS.filter((fact) => fact.type !== 'result').map((fact) => candidate(fact.id, {
    type: fact.type,
    subject: fact.subject,
    statement: fact.quote,
    tags: ['imported', 'docs', 'doc-fact'],
    evidence: [{ kind: 'file', ref: `docs/runbook.md:${fact.line}`, quote: fact.quote, observed_at: T0 }],
  }));
  // A candidate that conflicts with an accepted record: a real question for a
  // human, which a retry must never clear on its own.
  const conflicting = candidate('mem_import_doc_conflict', {
    type: 'invariant',
    subject: 'column rename policy',
    statement: 'A column may be renamed when the release notes announce it.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:7', quote: STALE_FACTS[2].quote, observed_at: T0 }],
  });
  const rival = accepted('mem_schema_rule', {
    type: 'invariant',
    subject: 'column rename policy',
    statement: 'A column is never renamed in place, whatever the release notes say.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:7', quote: STALE_FACTS[2].quote, observed_at: T0 }],
  });

  // First run: the reviewer is down, so every machine-clean candidate
  // escalates on the AI stage.
  const root = await project({
    policy: { auto_review: { ai: COMMAND_AI } },
    events: [rival],
    inbox: [...facts, conflicting],
    confidence: 'fail',
    runbook: RUNBOOK_AT_IMPORT,
  });
  const first = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(first.counts.escalated, facts.length + 1, first.text);
  assert.equal(first.reanchored, 0);
  assert.deepEqual(first.escalation_causes, { ai_failed: facts.length, duplicates: 1 });

  const inbox = await readJsonl(root, 'inbox.jsonl');
  const byId = new Map(inbox.map((record) => [record.id, record]));
  assert.equal(facts.every((record) => isRetryableEscalation(byId.get(record.id))), true);
  assert.equal(isRetryableEscalation(byId.get('mem_import_doc_conflict')), false);

  // The reviewer comes back. Those escalations were a failed reviewer call,
  // which says nothing about the candidates, so the next plain run reviews them
  // once more without --retry-escalated (Phase 34.3). The conflict is a real
  // question for a human and stays put.
  await writeFile(join(root, 'ai-confidence.txt'), '0.9', 'utf8');
  const again = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(again.counts.accepted, facts.length, again.text);
  assert.equal(again.retried_after_failure, facts.length);
  assert.equal(again.counts.unchanged, 1);
  assert.deepEqual((await readJsonl(root, 'inbox.jsonl')).map((record) => record.id), ['mem_import_doc_conflict']);

  // --retry-escalated is for escalations the reviewer itself caused: here it
  // answered below the threshold, and its confidence has since come up. A plain
  // re-run leaves the whole queue alone, which is how the pilot's 233-item
  // digest stayed put.
  const weak = await project({
    policy: { auto_review: { ai: COMMAND_AI } },
    events: [rival],
    inbox: [...facts, conflicting],
    confidence: '0.55',
    runbook: RUNBOOK_AT_IMPORT,
  });
  const second = await runAutoReview(weak, { now: NOW, env: cleanEnv() });
  assert.deepEqual(second.escalation_causes, { ai_below_threshold: facts.length, duplicates: 1 });
  await writeFile(join(weak, 'ai-confidence.txt'), '0.9', 'utf8');
  const plain = await runAutoReview(weak, { now: NOW, env: cleanEnv() });
  assert.equal(plain.counts.accepted, 0, plain.text);
  assert.equal(plain.counts.unchanged, facts.length + 1);

  const retried = await runAutoReview(weak, { now: NOW, env: cleanEnv(), retryEscalated: true });
  assert.equal(retried.retried, facts.length);
  assert.equal(retried.counts.accepted, facts.length, retried.text);
  assert.equal(retried.counts.unchanged, 1);
  assert.match(retried.text, /Re-ran 4 previously escalated candidate\(s\)/);
  // The conflict is still waiting for a human.
  const left = await readJsonl(weak, 'inbox.jsonl');
  assert.deepEqual(left.map((record) => record.id), ['mem_import_doc_conflict']);
});

// ---------------------------------------------------------------------------
// Escalation threshold and quote truncation

test('escalation thresholds: verified evidence earns the lower floor, unverifiable evidence does not', () => {
  const config = defaultAutoReviewConfig();
  assert.equal(config.high_risk_min_confidence, 0.7);
  assert.equal(config.verified_evidence_min_confidence, 0.6);
  const allVerified = { evidence: [{ status: 'verified' }, { status: 'verified' }] };
  const partly = { evidence: [{ status: 'verified' }, { status: 'unverifiable' }] };
  assert.equal(acceptanceThreshold(config, allVerified), 0.6);
  assert.equal(acceptanceThreshold(config, partly), 0.7);
});

test('a high-risk fact the reviewer supports at 0.65 on verified evidence is accepted, at 0.55 it escalates', async () => {
  const facts = staleCandidates().filter((record) => record.type !== 'result');
  const confident = await project({ policy: { auto_review: { ai: COMMAND_AI } }, inbox: facts, confidence: '0.65' });
  const accept = await runAutoReview(confident, { now: NOW, env: cleanEnv() });
  assert.equal(accept.counts.accepted, facts.length, accept.text);

  const weak = await project({ policy: { auto_review: { ai: COMMAND_AI } }, inbox: facts, confidence: '0.55' });
  const escalate = await runAutoReview(weak, { now: NOW, env: cleanEnv() });
  assert.equal(escalate.counts.escalated, facts.length, escalate.text);
  assert.match(escalate.items[0].reason, /below 0\.6 for high risk/);
  assert.deepEqual(escalate.escalation_causes, { ai_below_threshold: facts.length });

  // The floor is policy, not a constant.
  const strict = await project({ policy: { auto_review: { ai: COMMAND_AI, verified_evidence_min_confidence: 0.9 } }, inbox: facts, confidence: '0.65' });
  const strictResult = await runAutoReview(strict, { now: NOW, env: cleanEnv() });
  assert.equal(strictResult.counts.escalated, facts.length);
});

test('the reviewer excerpt covers the whole quote, not the cited lines cut short', async () => {
  const lines = fileLines([
    '# Notes',
    '',
    'An unpriceable position is never marked at zero.',
    'Do not weaken this with a minimum-position rule: an unknown price is not a zero price.',
    '',
  ].join('\n'));
  const quote = 'An unpriceable position is never marked at zero. Do not weaken this with a minimum-position rule';
  // The record cites only line 3; the quote runs into line 4.
  const excerpt = quoteExcerpt(lines, quote, 3, 3);
  assert.ok(excerpt.replace(/\s+/g, ' ').includes(quote), excerpt);

  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } } });
  await writeFile(join(root, 'docs', 'notes.md'), `${lines.join('\n')}\n`, 'utf8');
  const truncated = candidate('mem_import_doc_truncated', {
    type: 'invariant',
    subject: 'unpriceable position',
    statement: 'An unpriceable position is never marked at zero, and no minimum-position rule weakens that.',
    evidence: [{ kind: 'file', ref: 'docs/notes.md:3', quote, observed_at: T0 }],
  });
  const verification = await verifyRecordEvidence(root, truncated);
  const request = buildReviewRequest(truncated, verification, [], { maxEvidenceChars: 8000 });
  assert.ok(request.evidence[0].excerpt.replace(/\s+/g, ' ').includes(quote));
});

test('the reviewer excerpt keeps the lines around a one-line citation', () => {
  const lines = fileLines([
    '# Landing',
    '',
    'The submissionChannel literal still reads "jito-bundle".',
    'It is structurally required by the config schema,',
    'so do not delete it, and never read it as the live route.',
    '',
    'Arm shares are one third each.',
  ].join('\n'));
  // The citation is the single line 5, whose stored quote names nothing: the
  // antecedent that makes it judgeable ("submissionChannel", "jito-bundle")
  // sits two lines above, and the reviewer used to be shown only line 5.
  const excerpt = quoteExcerpt(lines, 'so do not delete it, and never read it as the live route', 5, 5);
  assert.ok(excerpt.includes('submissionChannel'), excerpt);
  assert.ok(excerpt.includes('Arm shares are one third each.'), excerpt);
});

// ---------------------------------------------------------------------------
// D3 - a retirement stuck in the inbox

test('D3: a candidate that retires an accepted record is reviewed first and flags its target everywhere', async () => {
  const target = accepted('mem_arm_d', {
    type: 'decision',
    subject: 'landing arm d',
    statement: 'Landing arm d sends over a persistent websocket and is the default route.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:9', quote: STALE_FACTS[3].quote, observed_at: T0 }],
  });
  const retirement = candidate('mem_arm_d_retired', {
    type: 'failure',
    subject: 'landing arm d',
    statement: 'Landing arm d was retired on 2026-09-20 after landing 0 of 64 attempts.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:11', quote: STALE_FACTS[4].quote, observed_at: T0 }],
  });
  const bulk = Array.from({ length: 6 }, (_, index) => candidate(`mem_bulk_${index}`, {
    type: 'script',
    scope: 'command',
    subject: `bulk script ${index}`,
    statement: `Script \`node scripts/bulk-${index}.mjs\`: import a batch.`,
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:15', quote: STALE_FACTS[3].quote, observed_at: T0 }],
  }));

  const corpus = [target, retirement, ...bulk];
  const corrections = pendingCorrections(corpus);
  assert.deepEqual(corrections.get('mem_arm_d'), { candidates: ['mem_arm_d_retired'], reason: 'reports it retired or replaced' });

  // The target is labelled wherever it is rendered.
  const labelled = annotatePendingCorrections(corpus);
  const boot = buildBootContext(labelled, { task: 'landing arm d', budget: 8000 });
  assert.match(boot.text, /PENDING CORRECTION \(unreviewed candidate mem_arm_d_retired reports it retired or replaced; treat as disputed\)/);
  // And it never leads the untasked briefing.
  const briefing = buildBootContext(labelled, { budget: 8000 });
  assert.doesNotMatch(briefing.text, /mem_arm_d`/);

  // doctor no longer calls the ledger clean while the retirement waits.
  const unreviewed = await project({ policy: { auto_review: { ai: COMMAND_AI } }, events: [target], inbox: [...bulk, retirement] });
  const { stdout } = await execFile(process.execPath, [cliPath, 'doctor', '--root', unreviewed], { env: cleanEnv() });
  assert.match(stdout, /^stale accepted records: 1$/m, stdout);
  assert.match(stdout, /stale mem_arm_d: .*pending correction/, stdout);

  // And the retirement is reviewed before the six cheaper candidates ahead of it.
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } }, events: [target], inbox: [...bulk, retirement] });
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv(), limit: 1 });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'mem_arm_d_retired', result.text);
});

test('D6: doctor and report count an accepted record an unreviewed candidate contradicts', async () => {
  const target = accepted('mem_tool_trust', {
    type: 'script',
    scope: 'command',
    subject: 'scripts report.mjs',
    statement: 'Script `node scripts/report.mjs`: print the realised profit and loss for a window.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:9', quote: STALE_FACTS[3].quote, observed_at: T0 }],
  });
  const defect = candidate('mem_tool_defect', {
    type: 'script',
    scope: 'command',
    subject: 'scripts report.mjs',
    statement: 'Script `node scripts/report.mjs` misreports the window: it drops sells with no matching buy.',
    evidence: [{ kind: 'file', ref: 'docs/runbook.md:11', quote: STALE_FACTS[4].quote, observed_at: T0 }],
  });
  const report = memoryDoctorReport([target, defect]);
  assert.equal(report.stale.length, 1);
  assert.equal(report.stale[0].id, 'mem_tool_trust');
  // Ledger-only staleness (expiry, supersession links) still reports nothing.
  assert.equal(memoryDoctorReport([target]).stale.length, 0);
});

// ---------------------------------------------------------------------------
// D5 / B16 - what session start actually says

test('D5: boot context carries state, boundary, and trap, and drops facts about documents', () => {
  const at = (day) => `2026-09-${String(day).padStart(2, '0')}T10:00:00Z`;
  const evidence = [{ kind: 'file', ref: 'docs/runbook.md:9', quote: 'q', observed_at: T0 }];
  const records = [
    accepted('mem_meta_transient', { type: 'invariant', subject: 'handoff document transience', statement: 'The handoff document is transient and must never be cited from another document.', created_at: at(19), valid_from: at(19), evidence }),
    accepted('mem_meta_sourced', { type: 'invariant', subject: 'chapter sources', statement: 'Book chapters 13-14 were sourced from the handoff document START HERE section.', created_at: at(18), valid_from: at(18), evidence }),
    accepted('mem_state', { type: 'result', subject: 'current state', tags: ['handoff'], statement: 'One probe is running against the staging queue with a 2 unit float as of 2026-09-20.', created_at: at(20), valid_from: at(20), evidence }),
    accepted('mem_boundary', { type: 'operator_action', subject: 'publish step operator', statement: 'Only the release manager runs the publish step; an agent never does.', created_at: at(5), valid_from: at(5), evidence }),
    accepted('mem_trap_live', { type: 'trap', subject: 'export rerun double count', statement: 'Rerunning the export after a partial failure double-counts every row already written.', created_at: at(17), valid_from: at(17), evidence }),
    accepted('mem_invariant', { type: 'invariant', subject: 'schema changes additive', statement: 'Schema changes are additive: a column is added, never renamed in place.', created_at: at(4), valid_from: at(4), evidence }),
    ...Array.from({ length: 30 }, (_, index) => accepted(`mem_trap_bulk_${String(index).padStart(2, '0')}`, {
      type: 'trap',
      subject: `bulk trap ${index}`,
      statement: `A bulk trap about subsystem ${index} that is true but not urgent.`,
      created_at: at(2),
      valid_from: at(2),
      evidence,
    })),
  ];
  assert.equal(isDocMetaFact(records[0]), true);
  assert.equal(isDocMetaFact(records[1]), true);
  assert.equal(isDocMetaFact(records[4]), false);

  const boot = buildBootContext(records, { budget: 3000 });
  const ids = boot.records.map((record) => record.id);
  // The three things an agent cannot start without.
  assert.ok(ids.includes('mem_state'), boot.text);
  assert.ok(ids.includes('mem_boundary'), boot.text);
  assert.ok(ids.includes('mem_trap_live'), boot.text);
  assert.ok(ids.includes('mem_invariant'), boot.text);
  // None of the facts about documents.
  assert.ok(!ids.includes('mem_meta_transient'));
  assert.ok(!ids.includes('mem_meta_sourced'));
  assert.doesNotMatch(boot.text, /handoff document is transient/);
  assert.ok(boot.text.length <= 3000);
  // Even at a budget that fits five records, the boundary and the state come
  // before the thirty bulk traps that used to fill the whole briefing.
  const tight = buildBootContext(records, { budget: 1100 });
  const tightIds = tight.records.map((record) => record.id);
  assert.ok(tight.text.length <= 1100);
  assert.ok(tightIds.includes('mem_boundary'), tight.text);
  assert.ok(tightIds.includes('mem_state'), tight.text);
  assert.ok(tightIds.filter((id) => id.startsWith('mem_trap_bulk_')).length <= 1, tight.text);
  // Newest first inside a section, never by id.
  const traps = boot.records.filter((record) => record.type === 'trap').map((record) => record.id);
  assert.equal(traps[0], 'mem_trap_live');
  // Deterministic.
  assert.deepEqual(buildBootContext(records, { budget: 3000 }).records.map((record) => record.id), ids);
});

// ---------------------------------------------------------------------------
// D4 - tool lookup

test('D4: tool find ranks real entry points above tests and placeholders', () => {
  const evidenceFor = (path) => [{ kind: 'file', ref: `${path}:1`, quote: 'first line', observed_at: T0 }];
  const records = [
    accepted('mem_import_script_test', { type: 'script', scope: 'command', subject: 'scripts retire-wallet.test.mjs', statement: 'Script `node scripts/retire-wallet.test.mjs`: cover the retire path.', evidence: evidenceFor('scripts/retire-wallet.test.mjs') }),
    accepted('mem_import_script_placeholder', { type: 'script', scope: 'command', subject: 'scripts retire-account', statement: 'Review imported script command node scripts/retire-account.mjs before adding it to accepted tool memory.', evidence: evidenceFor('scripts/retire-account.mjs') }),
    accepted('mem_import_script_real', { type: 'script', scope: 'command', subject: 'scripts retire-record', statement: 'Script `bash scripts/retire-record.sh`: retire a record and write the tombstone.', evidence: evidenceFor('scripts/retire-record.sh') }),
  ];
  assert.deepEqual(records.map(toolPreferenceClass), [2, 1, 0]);
  const matches = findToolRecords(records, 'retire a record', { limit: 5 });
  assert.deepEqual(matches.current.map((record) => record.id), ['mem_import_script_real', 'mem_import_script_placeholder', 'mem_import_script_test']);
});

test('D4: re-importing scripts replaces a placeholder record instead of skipping it as a duplicate', async () => {
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } } });
  await writeFile(join(root, 'scripts', 'publish.mjs'), '// Publish the built artifacts to the registry.\nconsole.log("publish");\n', 'utf8');
  const first = await importScriptCandidates(root, ['scripts'], { now: NOW });
  assert.equal(first.length, 1);
  assert.match(first[0].statement, /Publish the built artifacts to the registry/);

  // A pre-Phase-20 record for the same file, accepted long ago.
  const legacy = accepted(first[0].id, {
    type: 'script',
    scope: 'command',
    subject: first[0].subject,
    statement: 'Review imported script command node scripts/publish.mjs before adding it to accepted tool memory.',
    evidence: first[0].evidence,
  });
  assert.equal(isLegacyScriptPlaceholder(legacy), true);

  const upgrade = await importScriptCandidates(root, ['scripts'], { now: NOW, existing: [legacy] });
  assert.equal(upgrade.length, 1);
  assert.notEqual(upgrade[0].id, legacy.id);
  assert.deepEqual(upgrade[0].supersedes, [legacy.id]);
  // Which makes it a pending correction on the placeholder, and top of the queue.
  assert.equal(pendingCorrections([legacy, upgrade[0]]).get(legacy.id).reason, 'supersedes it');
});

// ---------------------------------------------------------------------------
// B14 / B18 - import docs --dry-run

test('B14: import docs --dry-run plans without calling the model, and reports the drop rate', async () => {
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI }, doc_import: { ai: 'auto' } } });
  const dry = await runDocImport(root, { paths: ['docs'], dryRun: true, now: NOW, env: cleanEnv() });
  assert.ok(dry.ok, JSON.stringify(dry.diagnostics ?? []));
  assert.equal(dry.totals.ai_calls, 0);
  assert.ok(dry.totals.ai_planned_calls >= 1, dry.text);
  assert.match(dry.text, /Plan only: no model call was made/);
  // The proof: the stub records every call it is asked to make.
  const calls = await readFile(join(root, 'ai-calls.jsonl'), 'utf8').catch(() => '');
  assert.equal(calls, '');
  // Nothing was written either.
  assert.deepEqual(await readJsonl(root, 'inbox.jsonl'), []);
});

// ---------------------------------------------------------------------------
// The measurement

// The pre-Phase-24 pipeline for one candidate: verify at the stored ref, build
// the reviewer request from the cited lines only, ask the reviewer, and accept
// a high-risk item only at the old 0.8 floor. Everything it uses is the same
// code today's pipeline uses, minus the re-anchor.
async function reviewAsBeforePhase24(root, record, askReviewer) {
  const verification = await verifyRecordEvidence(root, record);
  if (verification.evidence.some((entry) => entry.status === 'contradicted')) return 'reject';
  if (!verification.evidence.some((entry) => entry.status === 'verified')) return 'escalate';
  const request = buildReviewRequest(record, verification, [], { maxEvidenceChars: 8000 });
  const answer = await askReviewer(request);
  if (answer.verdict !== 'supports') return 'escalate';
  return answer.confidence >= 0.8 ? 'accept' : 'escalate';
}

test('the pilot-shaped fixture: escalations before and after Phase 24', async () => {
  const inbox = staleCandidates();
  const root = await project({ policy: { auto_review: { ai: COMMAND_AI } }, inbox });

  // Before: the same reviewer, reading the cited lines as they were stored.
  const askReviewer = async (request) => {
    const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
    const shown = request.evidence.filter((item) => item.quote && flat(item.excerpt).includes(flat(item.quote)));
    return shown.length === request.evidence.length
      ? { verdict: 'supports', confidence: 0.72, reason: 'ok' }
      : { verdict: 'insufficient', confidence: 0.6, reason: 'excerpt does not contain the quote' };
  };
  const before = { accept: 0, escalate: 0, reject: 0 };
  for (const record of inbox) before[await reviewAsBeforePhase24(root, record, askReviewer)] += 1;

  // After: the pipeline as it stands.
  const after = await runAutoReview(root, { now: NOW, env: cleanEnv() });

  // Every one of the five escalated before; none does now.
  assert.deepEqual(before, { accept: 0, escalate: 5, reject: 0 });
  assert.equal(after.counts.escalated, 0, after.text);
  assert.equal(after.counts.accepted, 5);
  assert.equal(after.reanchored, 5);

  const beforeRate = before.escalate / inbox.length;
  const afterRate = after.counts.escalated / inbox.length;
  assert.equal(beforeRate, 1);
  assert.equal(afterRate, 0);

  // Boot context on the same fixture, once the facts are accepted.
  const ledger = await readJsonl(root, 'events.jsonl');
  const boot = buildBootContext(ledger, { budget: 3000 });
  const ids = boot.records.map((record) => record.id);
  assert.ok(ids.includes('mem_import_doc_publish'), boot.text);
  assert.ok(ids.includes('mem_import_doc_export'), boot.text);
  assert.ok(ids.includes('mem_import_doc_schema'), boot.text);
});

test('escalation causes are counted for the run and the digest', () => {
  const items = [
    { decision: 'escalate', stages: [{ stage: 'ai', status: 'escalate', detail: 'AI reviewer (m) says supports with confidence 0.72, below 0.8 for high risk' }] },
    { decision: 'escalate', stages: [{ stage: 'ai', status: 'escalate', detail: 'AI reviewer (m) says insufficient with confidence 0.6' }] },
    { decision: 'escalate', stages: [{ stage: 'ai', status: 'escalate', detail: 'AI reviewer (m) says insufficient with confidence 0.7' }] },
    { decision: 'escalate', stages: [{ stage: 'duplicates', status: 'escalate', detail: 'conflicts with accepted mem_x' }] },
  ];
  assert.deepEqual(countEscalationCauses(items), { ai_insufficient: 2, ai_below_threshold: 1, duplicates: 1 });
});
