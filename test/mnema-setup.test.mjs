import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';

const execFile = promisify(execFileCallback);
const cli = fromRepoRoot('bin', 'mnema.mjs');

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-setup-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function runCli(args, cwd, env = {}) {
  return execFile(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, MNEMA_DISCOVERY: 'off', ...env },
  });
}

test('mnema init creates .mnema/ layout and team files by default', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  const { stdout } = await runCli(['init'], root);
  assert.match(stdout, /\.mnema/);
  await access(join(root, '.mnema', 'events.jsonl'));
  await access(join(root, '.mnema', 'policy.yaml'));
  await access(join(root, '.mnema', 'bin', 'mnema'));
  const attrs = await readFile(join(root, '.gitattributes'), 'utf8');
  assert.match(attrs, /\.mnema\/\*\.jsonl merge=mnema-ledger/);
});

test('mnema --help shows concise core commands; --help --all shows full reference', async () => {
  const shortHelp = (await runCli(['--help'], fromRepoRoot())).stdout;
  assert.match(shortHelp, /Core commands:/);
  assert.match(shortHelp, /mnema setup/);
  assert.match(shortHelp, /mnema --help --all/);
  assert.ok(shortHelp.split('\n').length <= 30);

  const fullHelp = (await runCli(['--help', '--all'], fromRepoRoot())).stdout;
  assert.ok(fullHelp.length > 10000);
  assert.match(fullHelp, /reconcile/);
  assert.match(fullHelp, /triage/);
});

test('mnema setup cursor installs hooks, MCP server config, and alwaysApply rule', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await runCli(['init'], root);

  const res = JSON.parse((await runCli(['setup', 'cursor', '--json'], root)).stdout);
  assert.deepEqual(res.targets, ['cursor']);
  assert.ok(Array.isArray(res.changes));
  const hooks = JSON.parse(await readFile(join(root, '.cursor', 'hooks.json'), 'utf8'));
  assert.ok(hooks.hooks.sessionStart);
  assert.ok(hooks.hooks.beforeShellExecution);
  assert.ok(hooks.hooks.preCompact);
  assert.ok(hooks.hooks.stop);

  const mcp = JSON.parse(await readFile(join(root, '.cursor', 'mcp.json'), 'utf8'));
  assert.ok(mcp.mcpServers.mnema);
  assert.match(mcp.mcpServers.mnema.args[0], /mnema-mcp\.mjs$/);

  const rule = await readFile(join(root, '.cursor', 'rules', 'mnema.mdc'), 'utf8');
  assert.match(rule, /alwaysApply: true/);
  assert.match(rule, /mnema attempt/);
});

test('mnema setup all wires claude, codex, cursor, antigravity, and git', async (t) => {
  const root = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  await runCli(['init'], root);
  const fakeHome = await fixture(t);

  const res = JSON.parse((await runCli(['setup', 'all', '--json'], root, { HOME: fakeHome, MNEMA_USER_SETTINGS: join(fakeHome, '.claude', 'settings.json') })).stdout);
  assert.deepEqual(res.targets, ['claude', 'codex', 'cursor', 'antigravity', 'git']);
  await access(join(root, '.claude', 'settings.json'));
  await access(join(root, '.codex', 'hooks.json'));
  await access(join(root, '.cursor', 'hooks.json'));
  await access(join(root, '.cursor', 'mcp.json'));
  await access(join(root, '.agents', 'hooks.json'));
  await access(join(root, '.git', 'hooks', 'post-commit'));
});

function setupEnv(base) {
  return { HOME: base, USERPROFILE: base, APPDATA: join(base, 'AppData'), CODEX_HOME: join(base, '.codex'), NO_COLOR: '1' };
}

test('mnema setup --help describes the guided setup and its flags', async () => {
  const { stdout } = await runCli(['setup', '--help'], fromRepoRoot());
  for (const flag of ['--yes', '--apps', '--status', '--dry-run', '--interactive', '--scope', '--ai', '--embeddings']) {
    assert.ok(stdout.includes(flag), `${flag} is documented`);
  }
});

test('mnema setup --apps --json connects the named apps and a second run changes nothing', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  const args = ['setup', '--apps', 'claude-code,vscode', '--no-git', '--json'];
  const first = JSON.parse((await runCli(args, root, setupEnv(home))).stdout);
  assert.equal(first.mode, 'apply');
  await access(join(root, '.mcp.json'));
  await access(join(root, '.vscode', 'mcp.json'));
  const second = JSON.parse((await runCli(args, root, setupEnv(home))).stdout);
  assert.deepEqual(second.results.filter((row) => !['unchanged', 'skipped'].includes(row.result)), []);
});

test('mnema setup --status --json writes nothing', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  const out = JSON.parse((await runCli(['setup', '--status', '--json'], root, setupEnv(home))).stdout);
  assert.equal(out.mode, 'status');
  await assert.rejects(access(join(root, '.mnema')));
  await assert.rejects(access(join(root, '.mcp.json')));
});

test('mnema setup with no arguments and no terminal keeps the old default and prints a hint', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  const { stdout, stderr } = await runCli(['setup', '--json'], root, setupEnv(home));
  assert.deepEqual(JSON.parse(stdout).targets, ['claude', 'git']);
  assert.match(stderr, /mnema setup --yes/);
});

test('mnema init --yes creates memory and then runs the guided setup', async (t) => {
  const root = await fixture(t);
  const home = await fixture(t);
  await execFile('git', ['init', '-q'], { cwd: root });
  const { stdout } = await runCli(['init', '--yes'], root, setupEnv(home));
  assert.match(stdout, /Initialized project memory/);
  assert.match(stdout, /Setup plan:/);
  await access(join(root, '.mnema', 'events.jsonl'));
});
