// The hard stop for detached `--background` runs: a step that never returns must
// not keep the job (or the child it is waiting on) alive. The end-to-end case
// runs the real CLI detached, as the hook triggers do, with a fake `git` on
// PATH that never exits. Every process the test starts carries the test's own
// temp dir in its command line; only those are counted and killed.
import { execFile as execFileCallback, spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { initMemoryProject } from '../lib/memory/store.mjs';
import {
  BACKGROUND_HARD_STOP_DEFAULT_S,
  armBackgroundHardStop,
  backgroundHardStopSeconds,
  hardStopProcess,
} from '../lib/memory/background-hard-stop.mjs';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processesWith(marker) {
  const ps = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout ?? '';
  return ps.split('\n')
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match && match[2].includes(marker) && !/\bps -axo\b/.test(match[2]))
    .map((match) => Number(match[1]));
}

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
}

test('the hard stop defaults above every policy budget and reads MNEMA_BACKGROUND_MAX_S', () => {
  // upkeep.time_budget_s allows up to 3600 s; the stop must never cut a healthy run short
  assert.ok(BACKGROUND_HARD_STOP_DEFAULT_S > 3600);
  assert.equal(backgroundHardStopSeconds({}), BACKGROUND_HARD_STOP_DEFAULT_S);
  assert.equal(backgroundHardStopSeconds({ MNEMA_BACKGROUND_MAX_S: '5' }), 5);
  for (const bad of ['0', '-3', '1.5', 'abc', '', '86401']) {
    assert.equal(backgroundHardStopSeconds({ MNEMA_BACKGROUND_MAX_S: bad }), BACKGROUND_HARD_STOP_DEFAULT_S, `"${bad}" falls back to the default`);
  }
});

test('armBackgroundHardStop schedules the stop without keeping the process alive', () => {
  const calls = [];
  let unrefCalled = false;
  const setTimer = (fn, ms) => {
    calls.push({ fn, ms });
    return { unref: () => { unrefCalled = true; } };
  };
  let stopped = 0;
  armBackgroundHardStop({ seconds: 7, onStop: () => { stopped += 1; }, setTimer });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ms, 7000);
  assert.ok(unrefCalled, 'a finished run must still exit on its own');
  calls[0].fn();
  assert.equal(stopped, 1);
});

test('hardStopProcess kills the process group, or only the run when it leads no group', () => {
  const leader = [];
  hardStopProcess({ pid: 4242, kill: (target, signal) => leader.push([target, signal]) });
  assert.deepEqual(leader, [[-4242, 'SIGKILL']]);

  const byHand = [];
  hardStopProcess({
    pid: 4242,
    kill: (target, signal) => {
      byHand.push([target, signal]);
      if (target < 0) throw Object.assign(new Error('no such process group'), { code: 'ESRCH' });
    },
  });
  assert.deepEqual(byHand, [[-4242, 'SIGKILL'], [4242, 'SIGKILL']]);
});

test('a detached --background run stuck on a child that never returns is stopped with that child', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mnema-hard-stop-')));
  let job = null;
  t.after(async () => {
    if (job && job.exitCode === null && job.signalCode === null) {
      try { process.kill(-job.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    for (const pid of processesWith(base)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await rm(base, { recursive: true, force: true });
  });

  const root = join(base, 'project');
  await mkdir(root);
  await execFile('git', ['init', '-q', '-b', 'main'], { cwd: root });
  await initMemoryProject(root);

  // A `git` that never exits and ignores SIGTERM. The per-call git timeout only
  // sends SIGTERM and then waits for the child to close, so the run waits forever.
  const bin = join(base, 'bin');
  await mkdir(bin);
  const fakeGit = join(bin, 'git');
  await writeFile(fakeGit, `#!${process.execPath}\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`, 'utf8');
  await chmod(fakeGit, 0o755);

  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, MNEMA_BACKGROUND_MAX_S: '2' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  // the same shape as the post-commit trigger: detached, no stdio
  job = spawn(process.execPath, [cliPath, 'freshness', 'check', '--root', root, '--head', '--background'], { env, detached: true, stdio: 'ignore' });

  assert.ok(await waitFor(() => processesWith(fakeGit).length > 0, 10_000), 'the run never reached the hanging git');
  const exited = await waitFor(() => job.exitCode !== null || job.signalCode !== null, 10_000);
  assert.ok(exited, 'the background run outlived its hard stop');
  const gone = await waitFor(() => processesWith(base).length === 0, 3_000);
  assert.ok(gone, `processes outlived the hard stop: ${processesWith(base).join(', ')}`);
  const log = await readFile(join(root, '.mnema', 'cache', 'hook.log'), 'utf8');
  assert.match(log, /freshness error stopped by the 2 s hard stop for background runs/);
});
