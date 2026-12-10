// Which project memory the CLI uses when --root is not given: the nearest
// .mnema up to the git toplevel, else the main checkout, never a new
// store inside a subfolder or a linked worktree.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import { resolveHookTarget } from '../lib/memory/hooks.mjs';
import { isStore, resolveCliRoot } from '../lib/memory/memory-root.mjs';

const cliPath = fromRepoRoot('bin', 'mnema.mjs');

function run(args, { cwd }) {
  return new Promise((resolve) => {
    const env = { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.MNEMA_BIN;
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end('');
  });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

// A git repo with one commit; `withMemory` also initialises .mnema.
async function repo({ withMemory = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-')));
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  if (withMemory) assert.equal((await run(['init', '--root', root], { cwd: root })).code, 0);
  return root;
}

async function worktreeOf(main, name = 'wt') {
  const path = join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-wt-'))), name);
  git(main, 'worktree', 'add', '-q', '-b', `b-${name}`, path);
  return path;
}

// A worktree's own store counts as the project's only when git tracks it;
// an untracked one is stray and the main checkout's store wins.
function trackStore(wt) {
  git(wt, 'add', '-f', '.mnema/events.jsonl');
  git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'track store');
}

async function ledger(root) {
  return readFile(join(root, '.mnema', 'events.jsonl'), 'utf8');
}

test('a linked worktree without memory writes the main checkout', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  const result = await run(['attempt', 'try wide spread', '--thread', 't1', '--verdict', 'running'], { cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /try wide spread/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
  assert.match(result.stderr, /mnema: using project memory at .* \(main-checkout\)/);
  assert.doesNotMatch(result.stdout, /using project memory/);
});

test('a subfolder writes the toplevel memory', async () => {
  const main = await repo();
  const sub = join(main, 'a', 'b');
  await mkdir(sub, { recursive: true });
  const result = await run(['attempt', 'try sub idea', '--thread', 't1', '--verdict', 'running'], { cwd: sub });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /try sub idea/);
  assert.equal(existsSync(join(sub, '.mnema')), false);
});

test('a worktree with its own memory uses it', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  assert.equal((await run(['init', '--root', wt], { cwd: wt })).code, 0);
  trackStore(wt);
  const result = await run(['attempt', 'own store idea', '--thread', 't1', '--verdict', 'running'], { cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(wt), /own store idea/);
  assert.doesNotMatch(await ledger(main), /own store idea/);
  assert.doesNotMatch(result.stderr, /using project memory/);
});

test('a non-git directory keeps cwd', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-plain-')));
  const resolved = await resolveCliRoot({ cwd: dir, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, dir);
});

test('a git repo with no memory anywhere resolves to the main checkout, not the worktree', async () => {
  const main = await repo({ withMemory: false });
  const wt = await worktreeOf(main);
  const resolved = await resolveCliRoot({ cwd: wt, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, main);
  const sub = join(main, 'x');
  await mkdir(sub);
  assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'attempt' })).root, main);
});

test('--root is honoured unchanged', async () => {
  const main = await repo();
  const other = await repo();
  const result = await run(['attempt', 'explicit root idea', '--thread', 't1', '--verdict', 'running', '--root', other], { cwd: main });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(other), /explicit root idea/);
  assert.doesNotMatch(await ledger(main), /explicit root idea/);
  const resolved = await resolveCliRoot({ cwd: main, explicitRoot: other, command: 'attempt' });
  assert.equal(resolved.root, other);
});

test('init, scaffold, hooks, schedule and ai keep cwd', async () => {
  const main = await repo();
  const sub = join(main, 'pkg');
  await mkdir(sub);
  for (const command of ['init', 'scaffold', 'hooks', 'schedule', 'ai']) {
    assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command })).root, sub, command);
  }
});

test('search from a subfolder finds records', async () => {
  const main = await repo();
  const sub = join(main, 'deep');
  await mkdir(sub);
  assert.equal((await run(['stage', 'quasar flux invariants hold'], { cwd: main })).code, 0);
  const found = await run(['search', 'quasar flux', '--json'], { cwd: sub });
  assert.equal(found.code, 0, found.stderr);
  assert.match(found.stdout, /quasar/);
  assert.equal(existsSync(join(sub, '.mnema')), false);
});

test('stage from a worktree writes the main checkout', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  const result = await run(['stage', 'quasar stage from worktree'], { cwd: wt });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /quasar stage from worktree/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
});

// ---------------------------------------------------------------------------
// Round 2: stray stores, submodules, bare repos, refusals, evidence commit.

async function evidenceRefs(root) {
  return (await ledger(root)).trim().split('\n').map((line) => JSON.parse(line)).flatMap((record) => record.evidence ?? []).map((item) => item.ref);
}

test('a nested store wins over the toplevel store, with a notice on stderr', async () => {
  const main = await repo();
  const nested = join(main, 'pkg');
  await mkdir(nested);
  assert.equal((await run(['init', '--root', nested], { cwd: nested })).code, 0);
  const resolved = await resolveCliRoot({ cwd: nested, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, nested);
  assert.equal(resolved.shadowedTop, main);
  const result = await run(['attempt', 'nested store idea', '--thread', 't1', '--verdict', 'running'], { cwd: nested });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(nested), /nested store idea/);
  assert.match(result.stderr, /mnema: using nested store .*pkg; the toplevel .* also has memory/);
});

test('a cache-only .mnema is not a store and is never adopted', async () => {
  const main = await repo();
  const sub = join(main, 'pkg');
  await mkdir(join(sub, '.mnema', 'cache'), { recursive: true });
  const resolved = await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' });
  assert.equal(resolved.root, main);
  assert.equal(await isStore(join(sub)), false);
  assert.equal(await isStore(main), true);
});

test('a nested store is used when the toplevel has none', async () => {
  const main = await repo({ withMemory: false });
  const nested = join(main, 'pkg');
  await mkdir(join(nested, 'src'), { recursive: true });
  assert.equal((await run(['init', '--root', nested], { cwd: nested })).code, 0);
  const resolved = await resolveCliRoot({ cwd: join(nested, 'src'), explicitRoot: null, command: 'search' });
  assert.equal(resolved.root, nested);
});

test('a submodule uses the superproject memory', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const sub = join(main, 'vendor', 'lib');
  const resolved = await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'attempt' });
  assert.equal(resolved.root, main);
  assert.equal(resolved.reason, 'superproject');
  const result = await run(['attempt', 'submodule idea', '--thread', 't1', '--verdict', 'running'], { cwd: sub });
  assert.equal(result.code, 0, result.stderr);
  assert.match(await ledger(main), /submodule idea/);
  assert.equal(existsSync(join(sub, '.mnema')), false);
});

async function bareWorktree() {
  const bare = join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-bare-'))), 'r.git');
  git(tmpdir(), 'init', '-q', '--bare', bare);
  const seed = await repo({ withMemory: false });
  git(seed, 'push', '-q', bare, 'HEAD:refs/heads/main');
  const wt = join(await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-barewt-'))), 'wt');
  git(bare, 'worktree', 'add', '-q', wt, 'main');
  return wt;
}

test('a bare-repo worktree without memory refuses writes naming --root and lets reads proceed', async () => {
  const wt = await bareWorktree();
  const write = await run(['attempt', 'bare idea', '--thread', 't1', '--verdict', 'running'], { cwd: wt });
  assert.equal(write.code, 1);
  assert.match(write.stderr, /--root/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
  const read = await run(['search', 'anything'], { cwd: wt });
  assert.equal(existsSync(join(wt, '.mnema')), false);
  assert.doesNotMatch(read.stderr, /--root/);
});

test('a linked worktree refuses only close-session and instructions, with the changes-not-merged message', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  for (const args of [['close-session'], ['instructions', 'propose']]) {
    const result = await run(args, { cwd: wt });
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, /captures this checkout's own changes, but this linked worktree has no project memory of its own and its changes do not exist in the main checkout yet\. Run it in the main checkout after merging\./);
    assert.doesNotMatch(result.stderr, /--root/);
  }
  assert.equal(existsSync(join(wt, '.mnema')), false);
  // Everything else runs on the main checkout's store.
  for (const args of [['list'], ['freshness', 'status'], ['handoff'], ['review', 'list'], ['instructions', 'status']]) {
    const result = await run(args, { cwd: wt });
    assert.doesNotMatch(result.stderr, /captures this checkout/, args.join(' '));
  }
  const recorded = await run(['record', 'fact', '--subject', 'wt-fact', '--statement', 'recorded from a worktree', '--evidence', 'file:a'], { cwd: wt });
  assert.doesNotMatch(recorded.stderr, /captures this checkout/);
  assert.equal(existsSync(join(wt, '.mnema')), false);
});

test('a submodule refusal names the submodule', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const result = await run(['close-session', '--file', 'x'], { cwd: join(main, 'vendor', 'lib') });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /but this submodule has no project memory of its own/);
});

test('attempt input errors print one line, not the usage text', async () => {
  const main = await repo();
  const result = await run(['attempt', 'no verdict given'], { cwd: main });
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.stderr, /mnema init|Usage|mnema boot/i);
  assert.equal(result.stderr.trim().split('\n').length, 1);
});

test('without git the nearest real store is used, a cache-only parent is ignored, and none means cwd', async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'mnema-root-nogit-')));
  const sub = join(parent, 'a', 'b');
  await mkdir(join(parent, '.mnema', 'cache'), { recursive: true });
  await mkdir(sub, { recursive: true });
  assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' })).root, sub);
  assert.equal((await run(['init', '--root', parent], { cwd: parent })).code, 0);
  assert.equal((await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' })).root, parent);
});

// The hooks and the CLI must choose the same store for the same start.
async function hookRoot(start) {
  return (await resolveHookTarget({ root: null, input: {}, env: { CLAUDE_PROJECT_DIR: start }, cwd: start, event: 'session-start' })).root;
}

test('hooks and CLI choose the same store: project root, subfolder with store, submodule, linked worktree', async () => {
  const lib = await repo({ withMemory: false });
  const main = await repo();
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
  const subWithStore = join(main, 'pkg');
  await mkdir(subWithStore);
  assert.equal((await run(['init', '--root', subWithStore], { cwd: subWithStore })).code, 0);
  const plain = join(main, 'plain');
  await mkdir(plain);
  const wt = await worktreeOf(main);
  const own = await worktreeOf(main, 'own');
  assert.equal((await run(['init', '--root', own], { cwd: own })).code, 0);
  trackStore(own);
  const expected = [[main, main], [plain, main], [subWithStore, subWithStore], [join(main, 'vendor', 'lib'), main], [wt, main], [own, own]];
  for (const [start, root] of expected) {
    assert.equal(await hookRoot(start), root, `hook from ${start}`);
    assert.equal((await resolveCliRoot({ cwd: start, explicitRoot: null, command: 'search' })).root, root, `cli from ${start}`);
  }
});

test('hooks skip write events in a linked worktree or submodule without a store but allow read events', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  const skipped = await resolveHookTarget({ root: null, input: {}, env: {}, cwd: wt, event: 'stop' });
  assert.equal(skipped.root, null);
  assert.match(skipped.note.message, /skipped in linked worktree/);
  const read = await resolveHookTarget({ root: null, input: {}, env: {}, cwd: wt, event: 'session-start' });
  assert.equal(read.root, main);
});

test('attempt and stage from a worktree cite the worktree HEAD, not main', async () => {
  const main = await repo();
  const wt = await worktreeOf(main);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'wt work');
  const wtSha = git(wt, 'rev-parse', '--short', 'HEAD').trim();
  const mainSha = git(main, 'rev-parse', '--short', 'HEAD').trim();
  assert.notEqual(wtSha, mainSha);
  assert.equal((await run(['attempt', 'sha idea', '--thread', 't1', '--verdict', 'running'], { cwd: wt })).code, 0);
  assert.equal((await run(['stage', 'sha stage text'], { cwd: wt })).code, 0);
  const refs = (await evidenceRefs(main)).filter((ref) => ref.startsWith('cli:'));
  assert.ok(refs.length >= 2);
  for (const ref of refs) {
    assert.match(ref, new RegExp(`@ ${wtSha}`));
    assert.doesNotMatch(ref, new RegExp(`@ ${mainSha}`));
  }
});

test('MNEMA_STORE_DIR resolves custom store directory without --root', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mnema-store-dir-')));
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  const sub = join(root, 'nested', 'pkg');
  await mkdir(sub, { recursive: true });
  await mkdir(join(root, '.custom', 'store'), { recursive: true });

  const prev = process.env.MNEMA_STORE_DIR;
  process.env.MNEMA_STORE_DIR = '.custom/store';
  t.after(() => {
    if (prev === undefined) delete process.env.MNEMA_STORE_DIR;
    else process.env.MNEMA_STORE_DIR = prev;
  });

  const child = spawn(process.execPath, [cliPath, 'init', '--root', root], { env: { ...process.env, MNEMA_SCHEDULE: 'off', MNEMA_DISCOVERY: 'off' }, cwd: root });
  const initCode = await new Promise((done) => child.on('close', done));
  assert.equal(initCode, 0);

  assert.equal(await isStore(root), true);
  const resolved = await resolveCliRoot({ cwd: sub, explicitRoot: null, command: 'search' });
  assert.equal(resolved.root, root);
  assert.equal(resolved.reason, 'found');
});
