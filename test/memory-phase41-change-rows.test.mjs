// Phase 41: current values from applied change rows.
//
// A trusted section (see memory-phase35-trusted.test.mjs) goes stale when a
// change row is applied after its stamp. The rows applied after the stamp are
// then imported as live facts, accepted without AI while their row stands, and
// retired with the old stamp's group on a re-stamp.
//
// Hermetic: discovery off, temp projects only, no network, a counting stub
// provider that must never be called.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { runAutoReview } from '../lib/memory/auto-review.mjs';
import { searchMemory } from '../lib/memory/operations.mjs';
import { defaultPolicy } from '../lib/memory/policy.mjs';
import { demoteStaleTrusted } from '../lib/memory/trusted-restamp.mjs';
import { validateMemoryRecord, validateMemoryRecords } from '../lib/memory/validate.mjs';
import { buildBootCard } from '../lib/memory/boot-card.mjs';
import { loadBootCardInputs } from '../lib/memory/boot-card-data.mjs';
import { normalizeDocImportConfig } from '../lib/memory/doc-import-config.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const NOW = new Date('2026-10-08T10:00:00Z');
const STATE = 'docs/state.md';

function cleanEnv() {
  const env = { ...process.env };
  for (const key of ['CLAUDE_PROJECT_DIR', 'MNEMA_BIN', 'ANTHROPIC_API_KEY', 'MNEMA_AI_PROVIDER']) delete env[key];
  return env;
}

const FILLER = 'The rollout touched the scheduler, the queue consumers, the metrics exporter and the audit sink. Each component was restarted in turn and checked against its health endpoint before the next one. Nothing else was reconfigured during the window and no manual cleanup was needed afterwards.';

function stateDoc({ at = '2026-01-10T08:00Z', id = 'a1b2c3d4', rows } = {}) {
  return [
    '# State',
    '',
    `## 1. Current state — verified ${at} against cfg \`${id}\``,
    '',
    '- Workers: 11',
    '- Queue depth limit: 500',
    '',
    '## 3. Changes',
    '',
    '| Date | State | Change |',
    '| --- | --- | --- |',
    ...(rows ?? [
      '| 2026-01-08 | APPLIED | Queue depth limit 400 → 500. |',
      '| 2026-01-10 | APPLIED | Cache warmup enabled. |',
      `| 2026-01-12 | APPLIED | Scheduler resize rolled out. ${FILLER} Workers 11 → 9. Config moved (\`aaaaaaaa\` → \`bbbbbbbb\`). |`,
      '| 2026-01-13 | PENDING | Queue depth limit 500 → 800. |',
      '| 2026-01-14 | DEPLOY | **Service B gets a 30% cap (v3 → v4).** Rolled out to all regions. |',
    ]),
    '',
  ].join('\n');
}

const AI_STUB = `
import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(new URL('./ai-requests.jsonl', import.meta.url), JSON.stringify(input) + '\\n');
process.stdout.write(JSON.stringify({ verdict: 'supports', confidence: 0.95, reason: 'ok' }));
`;
const COMMAND_AI = { provider: 'command', command: ['node', 'ai-stub.mjs'] };

async function fixtureProject(text = stateDoc()) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p41-rows-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), doc_import: { trusted_sections: [{ doc: STATE }] }, auto_review: { low_risk_types: ['script'], ai: COMMAND_AI } };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  await writeFile(join(root, 'ai-stub.mjs'), AI_STUB, 'utf8');
  await mkdir(dirname(join(root, STATE)), { recursive: true });
  await writeFile(join(root, STATE), text, 'utf8');
  return root;
}

async function importDocs(root) {
  const result = await runDocImport(root, { ai: 'off', now: NOW, env: cleanEnv(), paths: ['docs'] });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function review(root) {
  const result = await runAutoReview(root, { now: NOW, env: cleanEnv() });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function jsonl(root, name) {
  const text = await readFile(join(root, '.mnema', name), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function requestCount(root) {
  const text = await readFile(join(root, 'ai-requests.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).length;
}

const rowRecords = (records) => records.filter((record) => record.trusted?.row_day);

test('import: only applied rows dated after the stamp day become change-row facts', async () => {
  const root = await fixtureProject();
  const result = await importDocs(root);
  const inbox = await jsonl(root, 'inbox.jsonl');
  const rows = rowRecords(inbox);
  assert.deepEqual(rows.map((record) => record.trusted.row_day).sort(), ['2026-01-12', '2026-01-14']);
  for (const record of rows) {
    assert.equal(record.type, 'result');
    assert.ok(record.tags.includes('live') && record.tags.includes('change-row'));
    assert.ok(!record.as_of, 'the newest word is not history');
    assert.equal(record.trusted.stamp, 'a1b2c3d4');
    assert.equal(record.trusted.verified_at, '2026-01-10T08:00:00Z');
    assert.ok(record.statement.length <= 400);
  }
  const twelfth = rows.find((record) => record.trusted.row_day === '2026-01-12');
  assert.match(twelfth.statement, /^2026-01-12 APPLIED: Scheduler resize rolled out\./);
  assert.ok(twelfth.statement.includes('Workers 11 → 9'));
  assert.ok(!twelfth.statement.includes('bbbbbbbb'), 'a hash-to-hash arrow is not a value change');
  const fourteenth = rows.find((record) => record.trusted.row_day === '2026-01-14');
  assert.match(fourteenth.statement, /^2026-01-14 DEPLOY: Service B gets a 30% cap \(v3 → v4\)\./);
  // The stale section's own values are history, not trusted.
  const values = inbox.filter((record) => /^(Workers|Queue depth limit):/.test(record.statement));
  assert.equal(values.length, 2);
  // Phase 41.1b: "Workers" is touched by the 01-12 row (history); the untouched queue limit is carried.
  assert.ok(values.filter((record) => /^Workers:/.test(record.statement)).every((record) => !record.trusted && record.as_of === '2026-01-10'));
  assert.ok(values.filter((record) => /^Queue depth/.test(record.statement)).every((record) => record.trusted.carried === true));
  const report = result.docs.find((doc) => doc.path === STATE).trusted_sections[0];
  assert.equal(report.state, 'stale');
  assert.equal(report.change_row_facts, 2);
  assert.match(result.text, /2 change-row fact\(s\) served as current/);
});

test('auto-review accepts change-row facts with no AI call and search serves them', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  const run = await review(root);
  // The stale section's own values go through ordinary review; the rows must not.
  const requests = (await readFile(join(root, 'ai-requests.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  assert.ok(requests.length === run.ai_calls);
  // (Accepted rows may appear as related memory in a request; the proof they were not reviewed is their own stored decision.)
  assert.ok(requests.length > 0, 'the stale section\'s own values were reviewed');
  const ledger = await jsonl(root, 'events.jsonl');
  const rows = rowRecords(ledger);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((record) => record.status === 'accepted' && record.review.auto_review.ai === null && /trusted/.test(record.review.auto_review.reason)));
  assert.deepEqual(validateMemoryRecords(ledger), []);
  const found = await searchMemory(root, 'how many workers now', {});
  assert.ok(found.records.some((record) => record.trusted?.row_day === '2026-01-12' && record.statement.includes('Workers 11 → 9')));
});

test('auto-review: a change-row fact whose row is no longer applied is not accepted', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  // The 01-12 row is withdrawn in place (PENDING now); line numbers do not move.
  const text = (await readFile(join(root, STATE), 'utf8')).replace('| 2026-01-12 | APPLIED |', '| 2026-01-12 | PENDING |');
  await writeFile(join(root, STATE), text, 'utf8');
  await review(root);
  const rows = rowRecords(await jsonl(root, 'events.jsonl'));
  assert.deepEqual(rows.filter((record) => record.status === 'accepted').map((record) => record.trusted.row_day), ['2026-01-14']);
  assert.ok(!rows.some((record) => record.status === 'accepted' && record.trusted.row_day === '2026-01-12'));
});

test('demotion leaves change-row records trusted; a re-stamp retires them with the old group', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root);
  const entries = normalizeDocImportConfig({ trusted_sections: [{ doc: STATE }] }).trusted_sections;
  const demoted = await demoteStaleTrusted(root, [STATE], { trustedSections: entries });
  assert.equal(demoted.ok, true);
  assert.deepEqual(demoted.trusted_demoted, []);
  const before = rowRecords(await jsonl(root, 'events.jsonl')).filter((record) => record.status === 'accepted');
  assert.equal(before.length, 2);

  await writeFile(join(root, STATE), stateDoc({ at: '2026-01-15T09:00Z', id: 'f9e8d7c6' }), 'utf8');
  const result = await importDocs(root);
  assert.equal(result.trusted_retired.length, 1);
  const retired = result.trusted_retired[0].retired;
  for (const record of before) assert.ok(retired.includes(record.id), 'row records retire with the old stamp group');
  const found = await searchMemory(root, 'how many workers now', {});
  assert.ok(found.records.every((record) => !before.some((old) => old.id === record.id)));
  assert.deepEqual(rowRecords(await jsonl(root, 'inbox.jsonl')), [], 'the new stamp is current: no change-row facts');
});

test('validate: row_day is optional, a day, and nothing else', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  const [record] = rowRecords(await jsonl(root, 'inbox.jsonl'));
  assert.deepEqual(validateMemoryRecord(record), []);
  const bad = validateMemoryRecord({ ...record, trusted: { ...record.trusted, row_day: '2026-1-12' } });
  assert.ok(bad.some((item) => item.path.endsWith('trusted.row_day')));
  const unknown = validateMemoryRecord({ ...record, trusted: { ...record.trusted, extra: 'x' } });
  assert.ok(unknown.length > 0);
});

test('boot card: names a stale live-state section, and says nothing when current', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  await review(root);
  const stale = await loadBootCardInputs(root);
  assert.equal(stale.ok, true);
  assert.equal(stale.liveStateNotes.length, 1);
  assert.equal(stale.liveStateNotes[0], `Live-state section "1. Current state" in ${STATE} is stale since 2026-01-14 (stamp 2026-01-10): change rows after the stamp are served as current; re-verify.`);
  assert.match(buildBootCard({ notes: stale.liveStateNotes }), /Live-state section "1\. Current state"/);

  const current = await fixtureProject(stateDoc({ rows: ['| 2026-01-08 | APPLIED | Queue depth limit 400 → 500. |'] }));
  await importDocs(current);
  await review(current);
  assert.deepEqual((await loadBootCardInputs(current)).liveStateNotes, []);
});

test('import: the first status word decides a row; prose naming other work does not', async () => {
  const root = await fixtureProject(stateDoc({ rows: [
    '| 2026-01-12 | APPLIED | **Service C gets a 20% cap.** A follow-up fix is staged for later. |',
    '| 2026-01-13 | PENDING | **Service D gets a 40% cap.** It will be applied after review. |',
  ] }));
  await importDocs(root);
  const rows = rowRecords(await jsonl(root, 'inbox.jsonl'));
  assert.deepEqual(rows.map((record) => record.trusted.row_day), ['2026-01-12']);
  assert.match(rows[0].statement, /Service C gets a 20% cap/);
});

test('import: a doc read at an older rules version is read again once, by rules only', async () => {
  const root = await fixtureProject();
  await importDocs(root);
  const coveragePath = join(root, '.mnema', 'doc-coverage.json');
  const coverage = JSON.parse(await readFile(coveragePath, 'utf8'));
  assert.equal(typeof coverage.docs[STATE].rules.version, 'number');
  delete coverage.docs[STATE].rules.version;
  await writeFile(coveragePath, JSON.stringify(coverage), 'utf8');
  const again = await importDocs(root);
  assert.equal(again.docs.find((doc) => doc.path === STATE).state, 'extracted');
  const third = await importDocs(root);
  assert.equal(third.docs.find((doc) => doc.path === STATE).state, 'unchanged');
  assert.equal(await requestCount(root), 0);
});

test('ranking: a change-row record has no era and no dated-row penalty; it keeps the trusted boost', async () => {
  const { recordEra } = await import('../lib/memory/era.mjs');
  const { recordMultipliers } = await import('../lib/memory/currency-rank.mjs');
  const currency = { trusted: 1.3, era: 0.6, dated_row_only: 0.7, archive: 0.5, inventory: 0.5 };
  const evidence = [{ kind: 'file', ref: `${STATE}:14`, quote: '2026-01-14 | DEPLOY | Service B gets a 30% cap' }];
  const trusted = { doc: STATE, heading: 'h', stamp: 'a1b2c3d4', verified_at: '2026-01-10T08:00:00Z' };
  const row = { id: 'r', statement: 's', evidence, trusted: { ...trusted, row_day: '2026-01-14' } };
  assert.equal(recordEra(row), '');
  assert.deepEqual(recordMultipliers(row, currency).map((item) => item.name), ['trusted']);
  // The same dated quote without row_day is still history: dated, and penalised as a dated row.
  const plain = { id: 'p', statement: 's', evidence };
  assert.equal(recordEra(plain), '2026-01-14');
  assert.deepEqual(recordMultipliers(plain, currency).map((item) => item.name), ['era', 'dated_row_only']);
});

test('import: in a table, a short kind cell decides the status; prose saying "live" does not', async () => {
  const root = await fixtureProject(stateDoc({ rows: [
    '| 2026-01-12 | OPS | **Weekly live read started (read-only, no config change).** |',
    '| 2026-01-13 | APPLIED, then CRASHED | **Service E gets a 10% cap.** |',
    '| 2026-01-14 | APPLIED (recovery) | **Service F restarted at 2 workers.** |',
  ] }));
  await importDocs(root);
  const rows = rowRecords(await jsonl(root, 'inbox.jsonl'));
  assert.deepEqual(rows.map((record) => record.trusted.row_day).sort(), ['2026-01-13', '2026-01-14']);
});
