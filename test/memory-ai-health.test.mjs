// Phase 34.3: a failing AI provider is not progress. The pure classification of
// a provider failure, the reset-time parser, and the cache file that remembers a
// provider is unavailable (ai-health.mjs). The reviewer gate and the callers
// that stop on it are tested with their providers in memory-ai-providers.test.mjs,
// memory-auto-review.test.mjs, and memory-doc-extract.test.mjs.
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_HEALTH_FILENAME,
  classifyAiFailure,
  clearAiProvider,
  parseResetTime,
  providerAvailability,
  readAiHealth,
  recordAiUnavailable,
} from '../lib/memory/ai-health.mjs';

const NOW = new Date('2026-10-08T12:00:00Z');

// ---------------------------------------------------------------------------
// classifyAiFailure

test('classifyAiFailure names the cause of a provider failure', () => {
  const cases = [
    // quota
    [{ stderr: "You've hit your usage limit. Try again in 2 hours 5 minutes.", exitCode: 1 }, 'quota'],
    [{ error: 'Claude Code returned an error (success)', stderr: 'Claude AI usage limit reached|1760000000', exitCode: 1 }, 'quota'],
    [{ error: 'status 429 (rate_limit_error) after 3 attempt(s)', status: 429 }, 'quota'],
    [{ status: 429, stderr: 'Too many requests, slow down' }, 'quota'],
    [{ status: 429, error: 'You exceeded your current quota, please check your plan' }, 'quota'],
    [{ status: 403, error: 'billing hard limit reached' }, 'quota'],
    [{ stderr: 'Your credit balance is too low to access the API', exitCode: 1 }, 'quota'],
    [{ stderr: 'monthly limit reached', exitCode: 1 }, 'quota'],
    // auth
    [{ error: 'AI reviewer unavailable: Claude Code is not logged in (run `claude auth login`)' }, 'auth'],
    [{ stderr: 'Please run /login', exitCode: 1 }, 'auth'],
    [{ status: 401, error: 'status 401 (authentication_error)' }, 'auth'],
    [{ status: 403, error: 'status 403 (permission_error)' }, 'auth'],
    [{ error: 'Invalid API key provided' }, 'auth'],
    [{ stderr: 'Unauthorized', exitCode: 1 }, 'auth'],
    // timeout
    [{ error: 'Codex CLI timed out after 120000ms' }, 'timeout'],
    [{ error: 'request timed out after 30000ms' }, 'timeout'],
    // failing: a CLI that exited non-zero and said nothing recognisable
    [{ error: 'Codex CLI exited with status 1', exitCode: 1 }, 'failing'],
    [{ error: 'Claude Code CLI exited with status 3' }, 'failing'],
    [{ error: 'my-stub exited with status 2', exitCode: 2 }, 'failing'],
    // other: not a provider problem
    [{ error: 'reviewer output is not valid JSON' }, 'other'],
    [{ error: 'verdict must have exactly verdict, confidence, and reason' }, 'other'],
    [{ error: 'Claude Code returned an error (error_max_turns)', exitCode: 0 }, 'other'],
    [{ error: 'request failed (network error)' }, 'other'],
    [{ status: 500, error: 'status 500 (api_error)' }, 'other'],
    [{ error: 'response stopped with refusal' }, 'other'],
    [{}, 'other'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(classifyAiFailure(input), expected, JSON.stringify(input));
  }
});

test('classifyAiFailure lets quota words win over a bare exit status, and a 403 without them is auth', () => {
  assert.equal(classifyAiFailure({ error: 'Codex CLI exited with status 1', stderr: 'usage limit reached', exitCode: 1 }), 'quota');
  assert.equal(classifyAiFailure({ status: 403, error: 'forbidden' }), 'auth');
  assert.equal(classifyAiFailure({ status: 403, error: 'quota exceeded for this project' }), 'quota');
});

test('classifyAiFailure reads stdout only when the process failed', () => {
  assert.equal(classifyAiFailure({ stdout: 'rate limit exceeded', exitCode: 0 }), 'other', 'a model answer that mentions a rate limit is not a failure');
  assert.equal(classifyAiFailure({ stdout: 'rate limit exceeded', exitCode: 1 }), 'quota');
});

// ---------------------------------------------------------------------------
// parseResetTime

test('parseResetTime reads an ISO timestamp', () => {
  assert.equal(parseResetTime('quota resets at 2026-10-09T03:30:00Z, sorry', NOW).toISOString(), '2026-10-09T03:30:00.000Z');
  assert.equal(parseResetTime('retry after 2026-10-08T14:00:00+02:00', NOW).toISOString(), '2026-10-08T12:00:00.000Z');
});

test('parseResetTime reads a relative wait', () => {
  const at = (ms) => new Date(NOW.getTime() + ms).toISOString();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  assert.equal(parseResetTime('Try again in 2 days 3 hours 5 minutes.', NOW).toISOString(), at(2 * day + 3 * hour + 5 * minute));
  assert.equal(parseResetTime('limit reached, resets in 2h 13m', NOW).toISOString(), at(2 * hour + 13 * minute));
  assert.equal(parseResetTime("You've hit your usage limit. Try again in 2 hours 5 minutes.", NOW).toISOString(), at(2 * hour + 5 * minute));
  assert.equal(parseResetTime('Please retry in 45 minutes', NOW).toISOString(), at(45 * minute));
  assert.equal(parseResetTime('try again in 30 seconds', NOW).toISOString(), at(30_000));
});

test('parseResetTime reads a clock time as the next occurrence in local time', () => {
  const local = new Date(2026, 9, 8, 10, 0, 0); // 10:00 local
  const sameDay = parseResetTime('Your limit resets 3pm', local);
  assert.deepEqual([sameDay.getFullYear(), sameDay.getMonth(), sameDay.getDate(), sameDay.getHours(), sameDay.getMinutes()], [2026, 9, 8, 15, 0]);
  const evening = parseResetTime('Try again at 6:12 PM', local);
  assert.deepEqual([evening.getDate(), evening.getHours(), evening.getMinutes()], [8, 18, 12]);
  const tomorrow = parseResetTime('resets 9am', local);
  assert.deepEqual([tomorrow.getDate(), tomorrow.getHours(), tomorrow.getMinutes()], [9, 9, 0], 'a time already past today means tomorrow');
  const midnight = parseResetTime('try again at 12am', local);
  assert.deepEqual([midnight.getDate(), midnight.getHours()], [9, 0]);
});

test('parseResetTime reads a ten-digit epoch after a pipe', () => {
  assert.equal(parseResetTime('Claude AI usage limit reached|1791460800', NOW).toISOString(), new Date(1791460800 * 1000).toISOString());
  assert.equal(parseResetTime('limit | 17914608', NOW), null, 'not ten digits');
});

test('parseResetTime returns null for anything it does not recognise', () => {
  for (const text of ['', 'something went wrong', 'in the beginning there was nothing', 'try again later', undefined, null, 42]) {
    assert.equal(parseResetTime(text, NOW), null, String(text));
  }
});

// ---------------------------------------------------------------------------
// The state file

async function cacheRoot() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-ai-health-'));
  await mkdir(join(root, '.mnema', 'cache'), { recursive: true });
  return root;
}

test('a missing or corrupt health file reads as healthy', async () => {
  const root = await cacheRoot();
  assert.deepEqual(await readAiHealth(root), { version: 1, providers: {} });
  await writeFile(join(root, '.mnema', 'cache', AI_HEALTH_FILENAME), '{ not json', 'utf8');
  assert.deepEqual(await readAiHealth(root), { version: 1, providers: {} });
  assert.deepEqual(providerAvailability(await readAiHealth(root), 'codex-cli', NOW), { available: true, until: null, class: null, reason: null });
});

test('recording an unavailable provider writes the documented shape and expires on its own', async () => {
  const root = await cacheRoot();
  const until = new Date(NOW.getTime() + 3600_000);
  const entry = await recordAiUnavailable(root, 'codex-cli', { class: 'quota', reason: 'usage limit reached', until, now: NOW });
  assert.equal(entry.state, 'unavailable');

  const onDisk = JSON.parse(await readFile(join(root, '.mnema', 'cache', AI_HEALTH_FILENAME), 'utf8'));
  assert.deepEqual(onDisk, {
    version: 1,
    providers: { 'codex-cli': { state: 'unavailable', class: 'quota', reason: 'usage limit reached', since: '2026-10-08T12:00:00Z', until: '2026-10-08T13:00:00Z', failures: 1 } },
  });

  const health = await readAiHealth(root);
  assert.deepEqual(providerAvailability(health, 'codex-cli', NOW), { available: false, until: '2026-10-08T13:00:00Z', class: 'quota', reason: 'usage limit reached' });
  assert.equal(providerAvailability(health, 'claude-cli', NOW).available, true, 'another provider is unaffected');
  assert.equal(providerAvailability(health, 'codex-cli', new Date('2026-10-08T13:00:00Z')).available, true, 'the entry is over at `until`');
  assert.equal(providerAvailability(health, 'codex-cli', until.getTime() + 1).available, true, 'a millisecond clock works too');
});

test('an expired entry is dropped on the next write and a success clears the provider', async () => {
  const root = await cacheRoot();
  await recordAiUnavailable(root, 'codex-cli', { class: 'quota', reason: 'usage limit', until: new Date(NOW.getTime() + 60_000), now: NOW });
  const later = new Date(NOW.getTime() + 3600_000);
  await recordAiUnavailable(root, 'claude-cli', { class: 'auth', reason: 'not logged in', until: new Date(later.getTime() + 60_000), now: later });
  const health = await readAiHealth(root);
  assert.deepEqual(Object.keys(health.providers), ['claude-cli'], 'the expired codex-cli entry was dropped');

  await clearAiProvider(root, 'claude-cli');
  assert.deepEqual((await readAiHealth(root)).providers, {});
  await clearAiProvider(root, 'claude-cli'); // clearing nothing is fine
});

test('failures accumulate across marks that no success has cleared', async () => {
  const root = await cacheRoot();
  await recordAiUnavailable(root, 'codex-cli', { class: 'quota', reason: 'usage limit', until: new Date(NOW.getTime() + 60_000), now: NOW });
  const later = new Date(NOW.getTime() + 120_000);
  const second = await recordAiUnavailable(root, 'codex-cli', { class: 'quota', reason: 'usage limit', until: new Date(later.getTime() + 60_000), now: later });
  assert.equal(second.failures, 2);
});

test('the stored reason is one short line with secrets redacted', async () => {
  const root = await cacheRoot();
  const key = 'sk-proj-HEALTHTESTKEYDONOTLEAK0123456789';
  const reason = `usage limit reached\nfor key ${key} and token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ${'x'.repeat(400)}`;
  const entry = await recordAiUnavailable(root, 'codex-cli', { class: 'quota', reason, until: new Date(NOW.getTime() + 60_000), now: NOW });
  assert.ok(entry.reason.length <= 200);
  assert.ok(!entry.reason.includes('\n'));
  const file = await readFile(join(root, '.mnema', 'cache', AI_HEALTH_FILENAME), 'utf8');
  assert.ok(!file.includes(key));
  assert.ok(!file.includes('ghp_abcdefghijklmnopqrstuvwxyz'));
  assert.match(entry.reason, /^usage limit reached/);
});
