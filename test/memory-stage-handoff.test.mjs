import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { foldSupersession } from '../lib/memory/latest-wins.mjs';
import { currentHandoff, currentStage } from '../lib/memory/stage-handoff.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args, { input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env: { ...process.env, MNEMA_SCHEDULE: 'off' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-stage-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  return root;
}

// The ledger as readers see it: re-records are append-only, so the
// supersession backlinks are folded in at read time.
async function ledger(root) {
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  return foldSupersession(text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

test('stage writes and reads back, with json shapes', async () => {
  const root = await project();
  assert.match((await run(['stage', '--root', root])).stdout, /No stage recorded\./);
  assert.deepEqual(JSON.parse((await run(['stage', '--root', root, '--json'])).stdout), { ok: true, stage: null });

  const written = JSON.parse((await run(['stage', 'Phase 2 of the rollout', '--root', root, '--json'])).stdout);
  assert.equal(written.ok, true);
  assert.equal(written.changed, true);
  assert.equal(written.stage.text, 'Phase 2 of the rollout');
  assert.match(written.stage.created_at, /^\d{4}-\d\d-\d\dT/);

  const shown = await run(['stage', '--root', root]);
  assert.match(shown.stdout, /Phase 2 of the rollout/);
  assert.match(shown.stdout, /\d{4}-\d\d-\d\dT/);
  assert.deepEqual(await currentStage(root), { id: written.stage.id, text: 'Phase 2 of the rollout', created_at: written.stage.created_at });

  const [record] = await ledger(root);
  assert.equal(record.type, 'state');
  assert.equal(record.status, 'accepted');
  assert.equal(record.review.state, 'reviewed');
  assert.equal(record.review.reviewed_by, 'auto');
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('stage rejects empty and over-long text', async () => {
  const root = await project();
  assert.notEqual((await run(['stage', '   ', '--root', root])).code, 0);
  const tooLong = await run(['stage', 'x'.repeat(501), '--root', root]);
  assert.notEqual(tooLong.code, 0);
  assert.match(tooLong.stderr, /limit is 500/);
  assert.equal((await run(['stage', 'x'.repeat(500), '--root', root])).code, 0);
});

test('handoff accepts text, --file and --stdin and prints the latest', async () => {
  const root = await project();
  assert.match((await run(['handoff', '--root', root])).stdout, /No handoff recorded\./);
  assert.equal((await run(['handoff', 'From text', '--root', root])).code, 0);
  assert.match((await run(['handoff', '--root', root])).stdout, /From text/);

  const file = join(root, 'handoff.txt');
  await writeFile(file, 'From a file\nsecond line\n', 'utf8');
  assert.equal((await run(['handoff', '--file', file, '--root', root])).code, 0);
  assert.equal((await currentHandoff(root)).text, 'From a file\nsecond line');

  const piped = JSON.parse((await run(['handoff', '--stdin', '--root', root, '--json'], { input: 'From stdin\n' })).stdout);
  assert.equal(piped.handoff.text, 'From stdin');
  assert.deepEqual(JSON.parse((await run(['handoff', '--root', root, '--json'])).stdout).handoff, piped.handoff);
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('handoff enforces the character and line limits', async () => {
  const root = await project();
  const chars = await run(['handoff', '--stdin', '--root', root], { input: 'y'.repeat(6001) });
  assert.notEqual(chars.code, 0);
  assert.match(chars.stderr, /limit is 6000/);
  const lines = await run(['handoff', '--stdin', '--root', root], { input: Array.from({ length: 81 }, (_, i) => `l${i}`).join('\n') });
  assert.notEqual(lines.code, 0);
  assert.match(lines.stderr, /limit is 80/);
  assert.equal((await run(['handoff', '--stdin', '--root', root], { input: Array.from({ length: 80 }, (_, i) => `l${i}`).join('\n') })).code, 0);
  assert.notEqual((await run(['handoff', '--stdin', '--root', root], { input: '  \n' })).code, 0);
});

test('a second write supersedes the first and the latest is current', async () => {
  const root = await project();
  await run(['stage', 'one', '--root', root]);
  await run(['stage', 'two', '--root', root]);
  await run(['handoff', 'h1', '--root', root]);
  const third = JSON.parse((await run(['stage', 'three', '--root', root, '--json'])).stdout);

  const records = (await ledger(root)).filter((record) => record.type === 'state');
  assert.deepEqual(records.map((record) => record.status), ['superseded', 'superseded', 'accepted']);
  assert.deepEqual(records[0].superseded_by, [records[1].id]);
  assert.deepEqual(records[1].superseded_by, [records[2].id]);
  assert.deepEqual(records[2].supersedes, [records[1].id]);
  assert.equal(third.superseded, records[1].id);
  assert.equal((await currentStage(root)).text, 'three');
  assert.equal((await currentHandoff(root)).text, 'h1');
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('an identical re-write is a no-op', async () => {
  const root = await project();
  await run(['handoff', 'same', '--root', root]);
  const before = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  const again = JSON.parse((await run(['handoff', ' same ', '--root', root, '--json'])).stdout);
  assert.equal(again.changed, false);
  assert.equal(await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8'), before);
});

test('secrets are redacted before they are stored', async () => {
  const root = await project();
  const fake = `sk-${'a1'.repeat(15)}`;
  await run(['stage', `deploying with ${fake}`, '--root', root]);
  await run(['handoff', `key ${fake} is set`, '--root', root]);
  const text = await readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
  assert.ok(!text.includes(fake));
  assert.match((await currentStage(root)).text, /\[redacted\]/);
  assert.equal((await run(['validate', '--root', root])).code, 0);
});

test('they never enter the inbox, and close-session does not propose them', async () => {
  const root = await project();
  await run(['stage', 'a stage', '--root', root]);
  await run(['handoff', 'a handoff', '--root', root]);
  const closed = await run(['close-session', '--decision', 'We chose option B for the cache layer.', '--root', root, '--json']);
  assert.equal(closed.code, 0);
  const inbox = (await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(inbox.length > 0);
  assert.ok(inbox.every((record) => record.type !== 'state' && record.type !== 'handoff'));
  assert.ok(!closed.stdout.includes('a handoff') && !closed.stdout.includes('a stage'));
});
