// Attempts in the hooks: an unreadable ledger is announced at session start
// (lite and full boot), and subagents get the ruled-out list.
import { spawn } from 'node:child_process';
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { writeAttempt } from '../lib/memory/attempts.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args, { input } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.MNEMA_BIN;
    const child = spawn(process.execPath, [cliPath, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mnema-attempts-hooks-'));
  assert.equal((await run(['init', '--root', root])).code, 0);
  return root;
}

async function setBoot(root, boot) {
  const policyPath = join(root, '.mnema', 'policy.yaml');
  const text = await readFile(policyPath, 'utf8');
  const comments = text.split('\n').filter((line) => line.startsWith('#'));
  const policy = JSON.parse(text.split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  await writeFile(policyPath, `${[...comments, JSON.stringify({ ...policy, context: { ...(policy.context ?? {}), boot } }, null, 2)].join('\n')}\n`);
}

const context = (stdout) => JSON.parse(stdout).hookSpecificOutput.additionalContext;

test('session-start says the memory is unreadable when the ledger is invalid, in lite and full boot', async () => {
  const root = await project();
  await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'slower' });
  await appendFile(join(root, '.mnema', 'events.jsonl'), '{"id": "broken"}\n');
  for (const boot of ['lite', 'full']) {
    await setBoot(root, boot);
    const result = await run(['hook', 'session-start', '--root', root], { input: JSON.stringify({ source: 'startup' }) });
    assert.equal(result.code, 0, result.stderr);
    const text = context(result.stdout);
    assert.match(text, /^Project memory is unreadable \(.+\): run `.+ validate`\./, boot);
    assert.match(text, /no project memory or attempts list until it is fixed; say so, do not guess\./);
  }
});

test('session-start on a fresh project is not reported as unreadable', async () => {
  const root = await project();
  const result = await run(['hook', 'session-start', '--root', root], { input: '{}' });
  assert.doesNotMatch(context(result.stdout), /unreadable/);
});

test('subagent-start adds the ruled-out ideas, and stays quiet when there are none', async () => {
  const root = await project();
  const quiet = await run(['hook', 'subagent-start', '--root', root], { input: '{}' });
  assert.doesNotMatch(quiet.stdout, /ruled out/);
  await writeAttempt(root, { thread: 'speed', idea: 'Jito bundle path', verdict: 'disproved', result: 'no gain' });
  const result = await run(['hook', 'subagent-start', '--root', root], { input: '{}' });
  assert.equal(result.code, 0, result.stderr);
  const text = context(result.stdout);
  assert.match(text, /\[ruled out\]/);
  assert.match(text, /Jito bundle path/);
  assert.match(text, /attempt/);
});

test('subagent-start says the memory is unreadable when the ledger is invalid', async () => {
  const root = await project();
  await writeAttempt(root, { thread: 'speed', idea: 'relay', verdict: 'disproved', result: 'slower' });
  await appendFile(join(root, '.mnema', 'events.jsonl'), '{"id": "broken"}\n');
  const result = await run(['hook', 'subagent-start', '--root', root], { input: '{}' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(context(result.stdout), /^Project memory is unreadable \(.+\): run `.+ validate`\./);
});
