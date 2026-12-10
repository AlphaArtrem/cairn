import { execFile as execFileCallback, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_IDS } from '../lib/memory/setup-detect.mjs';
import {
  appConnected, defaultChoices, normalizeSetupFlags, parseSetupFlag, planSetup, runSetup, wantsPrompts, wantsWizard,
} from '../lib/memory/setup-wizard.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

const execFile = promisify(execFileCallback);
const cli = fromRepoRoot('bin', 'mnema.mjs');

// ---------------------------------------------------------------------------
// Fixtures: a temp project and a temp home, never the real ones.

async function sandbox(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mnema-wizard-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const home = join(base, 'home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  await execFile('git', ['init', '-q'], { cwd: root });
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), CODEX_HOME: join(home, '.codex'),
    MNEMA_DISCOVERY: 'off', NO_COLOR: '1',
  };
  return { base, root, home, env };
}

// What detection would report; `found` lists the apps that count as installed.
function fakeDetected(found = [], existing = {}) {
  const apps = {};
  for (const id of APP_IDS) {
    const here = found.includes(id);
    apps[id] = { label: id, cli: { found: here, path: null }, desktop: { found: false, path: null }, detected: here };
  }
  return {
    platform: 'linux', apps, localModels: { lmstudio: { reachable: false }, ollama: { reachable: false } }, apiKeys: {},
    aiClis: { claude: { found: false }, codex: { found: false }, agy: { found: false } },
    existing: { store: false, hooks: null, mcp: {}, ...existing },
  };
}

function emptyCurrent(overrides = {}) {
  return { store: true, hooks: {}, mcp: {}, schedule: false, ai: null, embeddings: null, configProblem: null, ...overrides };
}

// Keeps schedulers from touching the machine: every scheduler binary fails.
const SCHEDULE_CONTEXT = { bins: { launchctl: '/usr/bin/false', crontab: '/usr/bin/false', systemctl: '/usr/bin/false' } };

function collect(stream) {
  let text = '';
  stream.on('data', (chunk) => { text += chunk; });
  return () => text;
}

async function run(sb, flags, { answers = null, detect } = {}) {
  const output = new PassThrough();
  const read = collect(output);
  let input;
  if (answers) {
    input = new PassThrough();
    input.end(`${answers.join('\n')}\n`);
  }
  const result = await runSetup({
    root: sb.root, flags: normalizeSetupFlags(flags.raw ?? {}, flags.shared ?? {}), input, output, env: sb.env, home: sb.home,
    prompts: Boolean(answers), detect, scheduleContext: SCHEDULE_CONTEXT,
  });
  return { result, text: read() };
}

async function snapshot(dir) {
  const out = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) await walk(path);
      else out.push(`${path}:${(await stat(path)).size}`);
    }
  }
  await walk(dir);
  return out.sort();
}

const exists = (path) => stat(path).then(() => true, () => false);
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

// ---------------------------------------------------------------------------
// Pure planner

const FIRST_RUN = { createStore: true, apps: ['claude-code', 'cursor'], hooks: true, mcp: true, git: true, schedule: null, ai: 'auto', embeddings: 'auto', scope: 'project' };
const keyOf = (action) => `${action.kind}:${action.target ?? action.client ?? ''}:${action.op}`;

test('first run plans store, hooks, MCP and git for the chosen apps, and nothing to remove', () => {
  const actions = planSetup({ detected: fakeDetected(), current: emptyCurrent({ store: false }), choices: FIRST_RUN });
  assert.deepEqual(actions.map(keyOf), [
    'store::install', 'hooks:claude:install', 'mcp:claude-code:install', 'hooks:cursor:install', 'mcp:cursor:install', 'git:git:install',
  ].map((key) => key.replace('git:git', 'git:')));
  assert.ok(actions.every((action) => !action.destructive && !action.already));
});

test('re-run marks what is already connected as kept and plans no removal or settings change', () => {
  const current = emptyCurrent({
    hooks: { claude: true, cursor: true, git: true },
    mcp: { 'claude-code': { project: true, user: false }, cursor: { project: true, user: false } },
  });
  const actions = planSetup({ detected: fakeDetected(), current, choices: { ...FIRST_RUN, createStore: false }, allowRemove: true });
  assert.ok(actions.length > 0);
  assert.ok(actions.every((action) => action.already && action.op === 'install'), JSON.stringify(actions));
});

test('deselecting a connected app removes only its own pieces, and only when removal is allowed', () => {
  const current = emptyCurrent({
    hooks: { claude: true, cursor: true },
    mcp: { 'claude-code': { project: true, user: false }, cursor: { project: true, user: false } },
  });
  const choices = { ...FIRST_RUN, apps: ['cursor'], git: false };
  const kept = planSetup({ detected: fakeDetected(), current, choices, allowRemove: false });
  assert.equal(kept.filter((action) => action.op === 'remove').length, 0);

  const removed = planSetup({ detected: fakeDetected(), current, choices, allowRemove: true });
  const removals = removed.filter((action) => action.op === 'remove');
  assert.deepEqual(removals.map(keyOf).sort(), ['hooks:claude:remove', 'mcp:claude-code:remove']);
  assert.ok(removals.every((action) => action.destructive));
});

test('unchecking hooks for a chosen app removes its hooks after confirmation, never without it', () => {
  const current = emptyCurrent({ hooks: { claude: true } });
  const choices = { ...FIRST_RUN, apps: ['claude-code'], hooks: false, mcp: false, git: false };
  assert.equal(planSetup({ detected: fakeDetected(), current, choices }).length, 0);
  assert.deepEqual(planSetup({ detected: fakeDetected(), current, choices, allowRemove: true }).map(keyOf), ['hooks:claude:remove']);
});

test('apps that share one config (Codex and ChatGPT desktop) plan it once, ChatGPT at user scope', () => {
  const choices = { ...FIRST_RUN, apps: ['codex', 'chatgpt-desktop'], hooks: false, git: false, scope: 'user' };
  const actions = planSetup({ detected: fakeDetected(), current: emptyCurrent(), choices });
  assert.deepEqual(actions.map((action) => `${action.client}:${action.scope}`), ['codex:user']);
  const projectScope = planSetup({ detected: fakeDetected(), current: emptyCurrent(), choices: { ...choices, scope: 'project' } });
  assert.deepEqual(projectScope.map((action) => `${action.client}:${action.scope}`).sort(), ['codex:project', 'codex:user']);
});

test('AI reviewer and embeddings are planned only when they differ from the current choice', () => {
  const current = emptyCurrent({ ai: 'none' });
  const choices = { ...FIRST_RUN, apps: [], git: false, ai: 'claude-cli', embeddings: 'auto' };
  const actions = planSetup({ detected: fakeDetected(), current, choices });
  assert.deepEqual(actions.map((action) => `${action.kind}:${action.provider}`), ['ai:claude-cli']);
});

test('vscode adds Copilot instructions and generic prints a config snippet', () => {
  const choices = { ...FIRST_RUN, apps: ['vscode', 'generic'], hooks: false, git: false };
  const kinds = planSetup({ detected: fakeDetected(), current: emptyCurrent(), choices }).map((action) => action.kind);
  assert.deepEqual(kinds, ['mcp', 'copilot', 'snippet']);
});

test('defaults: detected apps on first run, connected apps on re-run, flags override', () => {
  const detected = fakeDetected(['cursor', 'gemini-cli']);
  assert.deepEqual(defaultChoices({ detected, current: emptyCurrent() }).apps, ['gemini-cli', 'cursor']);
  const connected = emptyCurrent({ hooks: { claude: true } });
  const again = defaultChoices({ detected, current: connected });
  assert.deepEqual(again.apps, ['claude-code']);
  assert.equal(again.git, false, 'a re-run keeps git hooks off when they are off');
  const flagged = defaultChoices({ detected, current: emptyCurrent(), flags: { apps: ['vscode'], noHooks: true, noMcp: true, noGit: true, schedule: true, ai: 'none', scope: 'user' } });
  assert.deepEqual(
    { apps: flagged.apps, hooks: flagged.hooks, mcp: flagged.mcp, git: flagged.git, schedule: flagged.schedule, ai: flagged.ai, scope: flagged.scope },
    { apps: ['vscode'], hooks: false, mcp: false, git: false, schedule: true, ai: 'none', scope: 'user' },
  );
  assert.equal(appConnected('cursor', emptyCurrent({ mcp: { cursor: { project: false, user: true } } })), true);
});

test('setup flags parse and validate', () => {
  const raw = {};
  assert.equal(parseSetupFlag(raw, '--apps', 'claude-code,cursor'), 1);
  assert.equal(parseSetupFlag(raw, '--schedule', '--json'), 0);
  assert.equal(parseSetupFlag(raw, '--no-hooks', undefined), 0);
  assert.equal(parseSetupFlag(raw, '--root', '/x'), null);
  assert.deepEqual(raw, { apps: ['claude-code', 'cursor'], schedule: true, noHooks: true });
  assert.throws(() => parseSetupFlag({}, '--ai', undefined), /requires/);
  assert.throws(() => normalizeSetupFlags({ ai: 'bogus' }), /--ai must be one of/);
  assert.throws(() => normalizeSetupFlags({ embeddings: 'bogus' }), /--embeddings must be one of/);
  assert.throws(() => normalizeSetupFlags({ scope: 'galaxy' }), /--scope/);
  assert.throws(() => normalizeSetupFlags({ apps: ['notepad'] }), /Unknown app/);
  assert.equal(normalizeSetupFlags({}, { user: true }).scope, 'user');
});

test('the wizard starts at a terminal or with flags, and asks questions only when someone can answer', () => {
  assert.equal(wantsWizard({}, {}, { tty: false }), false);
  assert.equal(wantsWizard({}, {}, { tty: true }), true);
  assert.equal(wantsWizard({}, { yes: true }, { tty: false }), true);
  assert.equal(wantsWizard({ status: true }, {}, { tty: false }), true);
  assert.equal(wantsPrompts({}, {}, { tty: true }), true);
  assert.equal(wantsPrompts({}, { yes: true }, { tty: true }), false);
  assert.equal(wantsPrompts({ apps: ['cursor'] }, {}, { tty: true }), false);
  assert.equal(wantsPrompts({ interactive: true }, {}, { tty: false }), true);
  assert.equal(wantsPrompts({}, {}, { tty: false }), false);
});

// ---------------------------------------------------------------------------
// Non-interactive runs

test('--yes connects the detected apps, creates project memory, and leaves other apps alone', async (t) => {
  const sb = await sandbox(t);
  const { result } = await run(sb, { shared: { yes: true } }, { detect: async () => fakeDetected(['cursor']) });
  assert.equal(result.ok, true);
  assert.ok(await exists(join(sb.root, '.mnema', 'events.jsonl')));
  assert.ok((await readJson(join(sb.root, '.cursor', 'mcp.json'))).mcpServers.mnema);
  assert.ok(await exists(join(sb.root, '.cursor', 'hooks.json')));
  assert.equal(await exists(join(sb.root, '.mcp.json')), false);
  assert.ok((await readdir(join(sb.root, '.git', 'hooks'))).some((name) => !name.endsWith('.sample')), 'git hooks installed');
});

test('--status reports detected and configured state and writes nothing', async (t) => {
  const sb = await sandbox(t);
  const before = [...await snapshot(sb.root), ...await snapshot(sb.home)];
  const { result, text } = await run(sb, { raw: { status: true } }, { detect: async () => fakeDetected(['cursor']) });
  assert.equal(result.mode, 'status');
  assert.match(text, /Project memory: not created yet/);
  assert.match(text, /cursor: not connected \(command line\)/);
  assert.deepEqual([...await snapshot(sb.root), ...await snapshot(sb.home)], before);
});

test('--dry-run shows the plan and writes nothing', async (t) => {
  const sb = await sandbox(t);
  const before = [...await snapshot(sb.root), ...await snapshot(sb.home)];
  const { result, text } = await run(sb, { raw: { apps: ['claude-code', 'cursor', 'claude-desktop'], ai: 'none' }, shared: { dryRun: true } });
  assert.equal(result.dry_run, true);
  assert.match(text, /would be created/);
  assert.deepEqual([...await snapshot(sb.root), ...await snapshot(sb.home)], before);
});

test('a second run reports every step unchanged', async (t) => {
  const sb = await sandbox(t);
  const flags = { raw: { apps: ['claude-code', 'gemini-cli', 'vscode', 'cursor', 'codex'], ai: 'none' }, shared: { yes: true } };
  const first = await run(sb, flags);
  assert.ok(first.result.results.some((row) => ['created', 'updated'].includes(row.result)));
  const second = await run(sb, flags);
  const changed = second.result.results.filter((row) => !['unchanged', 'skipped'].includes(row.result));
  assert.deepEqual(changed, []);
});

test('unrelated settings in existing config files survive', async (t) => {
  const sb = await sandbox(t);
  await mkdir(join(sb.root, '.gemini'), { recursive: true });
  await writeFile(join(sb.root, '.gemini', 'settings.json'), `${JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' } } })}\n`);
  await mkdir(join(sb.root, '.claude'), { recursive: true });
  await writeFile(join(sb.root, '.claude', 'settings.json'), `${JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } })}\n`);
  await mkdir(join(sb.home, '.mnema'), { recursive: true });
  await writeFile(join(sb.home, '.mnema', 'config.json'), `${JSON.stringify({ version: 1, ai: { codex_model: 'gpt-x' } })}\n`);

  await run(sb, { raw: { apps: ['gemini-cli', 'claude-code'], ai: 'claude-cli' }, shared: { yes: true } });

  const gemini = await readJson(join(sb.root, '.gemini', 'settings.json'));
  assert.equal(gemini.theme, 'dark');
  assert.deepEqual(Object.keys(gemini.mcpServers).sort(), ['mnema', 'other']);
  const claude = await readJson(join(sb.root, '.claude', 'settings.json'));
  assert.equal(claude.model, 'opus');
  assert.deepEqual(claude.permissions, { allow: ['Bash(ls)'] });
  assert.ok(claude.hooks);
  const config = await readJson(join(sb.home, '.mnema', 'config.json'));
  assert.deepEqual(config.ai, { codex_model: 'gpt-x', provider: 'claude-cli' });
});

test('an invalid settings file is reported and left untouched', async (t) => {
  const sb = await sandbox(t);
  await writeFile(join(sb.root, '.mcp.json'), '{ not json');
  const { result } = await run(sb, { raw: { apps: ['claude-code'] }, shared: { yes: true } });
  assert.equal(await readFile(join(sb.root, '.mcp.json'), 'utf8'), '{ not json');
  assert.ok(result.results.some((row) => row.result === 'skipped' && /MCP/.test(row.component)));
});

// ---------------------------------------------------------------------------
// Scripted interactive session

test('an interactive session asks each question, applies on confirmation, and keeps unrelated settings', async (t) => {
  const sb = await sandbox(t);
  await writeFile(join(sb.root, '.mcp.json'), `${JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: 1 })}\n`);
  // create memory, app 1 (Claude Code), hooks, MCP, git, no nightly upkeep, AI default, embeddings default, apply.
  const first = await run(sb, {}, { answers: ['y', '1', 'y', 'y', 'y', 'n', '', '', 'y'], detect: async () => fakeDetected() });
  assert.match(first.text, /Create project memory here\? \[Y\/n\]/);
  assert.match(first.text, /1\. claude-code/);
  assert.match(first.text, /Lifecycle hooks \(recommended\)/);
  assert.match(first.text, /MCP server/);
  assert.match(first.text, /Git hooks \+ merge driver \(recommended\)/);
  assert.match(first.text, /Nightly upkeep.*\[y\/N\]/);
  assert.match(first.text, /1\. auto \(recommended/);
  assert.match(first.text, /Apply\? \[Y\/n\]/);
  assert.match(first.text, /Run `mnema setup` again any time/);
  const mcp = await readJson(join(sb.root, '.mcp.json'));
  assert.ok(mcp.mcpServers.mnema && mcp.mcpServers.other);
  assert.equal(mcp.extra, 1);
  assert.ok((await readJson(join(sb.root, '.claude', 'settings.json'))).hooks);
});

test('deselecting a connected app removes it only after confirmation', async (t) => {
  const sb = await sandbox(t);
  await run(sb, { raw: { apps: ['claude-code'] }, shared: { yes: true } });
  const mcpPath = join(sb.root, '.mcp.json');
  assert.ok((await readJson(mcpPath)).mcpServers.mnema);

  // Choose no apps, keep git, no upkeep, AI and embeddings default, then decline.
  const declined = await run(sb, {}, { answers: ['none', 'y', 'n', '', '', 'n'] });
  assert.match(declined.text, /- remove\s+Claude Code: lifecycle hooks/);
  assert.match(declined.text, /Nothing was changed/);
  assert.ok((await readJson(mcpPath)).mcpServers.mnema);

  const accepted = await run(sb, {}, { answers: ['none', 'y', 'n', '', '', 'y'] });
  assert.equal(accepted.result.mode, 'apply');
  const after = await readFile(mcpPath, 'utf8').catch(() => '{"mcpServers":{}}');
  assert.equal(JSON.parse(after).mcpServers?.mnema, undefined);
  const settings = await readJson(join(sb.root, '.claude', 'settings.json')).catch(() => ({}));
  assert.equal(JSON.stringify(settings).includes('mnema'), false);
});

test('running out of input answers the remaining questions with their defaults', async (t) => {
  const sb = await sandbox(t);
  const { result } = await run(sb, {}, { answers: [], detect: async () => fakeDetected(['claude-code']) });
  assert.equal(result.mode, 'apply');
  assert.ok(await exists(join(sb.root, '.mcp.json')));
});

// ---------------------------------------------------------------------------
// Through the real CLI

test('mnema setup --interactive reads answers from piped input', async (t) => {
  const sb = await sandbox(t);
  const child = spawn(process.execPath, [cli, 'setup', '--interactive', '--root', sb.root], { cwd: sb.root, env: sb.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(['y', '1', 'y', 'y', 'y', 'n', '', '', 'y', ''].join('\n'));
  const code = await new Promise((resolveExit) => { child.on('close', resolveExit); });
  assert.equal(code, 0, stderr);
  assert.match(stderr, /Which apps should use Mnema\?/);
  assert.equal(stdout, '');
  assert.ok((await readJson(join(sb.root, '.mcp.json'))).mcpServers.mnema);
  assert.ok(await exists(join(sb.root, '.mnema', 'events.jsonl')));
});

// ---------------------------------------------------------------------------
// Report and menu text

import { renderResults } from '../lib/memory/setup-wizard.mjs';

test('text results show one line per step and shared files once, with all detail in JSON', async (t) => {
  const sb = await sandbox(t);
  const { result, text } = await run(sb, { raw: { apps: ['claude-code', 'codex', 'antigravity'] }, shared: { yes: true } });
  const body = text.slice(text.indexOf('Results:'));
  for (const label of ['Claude Code: lifecycle hooks', 'Codex: lifecycle hooks', 'Antigravity: lifecycle hooks', 'Git hooks and merge driver']) {
    assert.equal(body.split('\n').filter((line) => line.startsWith(`  ${label}:`)).length, 1, label);
  }
  assert.equal((body.match(/command shim/g) ?? []).length <= 1, true);
  assert.ok(result.results.length > body.split('\n').filter((line) => line.startsWith('  ')).length, 'JSON keeps every row');

  const verbose = renderResults(result.results, { dryRun: false, verbose: true });
  assert.equal(verbose.length, result.results.length);
});

test('a skipped row is always shown, even when the step also has a change', () => {
  const lines = renderResults([
    { component: 'A', result: 'created', reason: 'made it' },
    { component: 'A', result: 'skipped', reason: 'file is invalid' },
    { component: 'B', result: 'unchanged', reason: 'same' },
    { component: 'B', result: 'unchanged', reason: 'same again' },
    { component: 'B', path: 'shim', result: 'unchanged', reason: 'shim ok', shared: true },
  ], { dryRun: false });
  assert.deepEqual(lines, ['  A: created - made it', '  A: skipped - file is invalid', '  B: unchanged - same']);
});

test('every AI and embeddings option is annotated from detection', async (t) => {
  const sb = await sandbox(t);
  const detected = fakeDetected();
  detected.aiClis.claude = { found: true, path: '/x/claude' };
  detected.localModels.lmstudio = { reachable: true, models: ['a', 'b'] };
  detected.apiKeys = { OPENAI_API_KEY: true };
  const { text } = await run(sb, {}, { answers: ['none', 'y', 'n', '', '', 'n'], detect: async () => detected });
  for (const line of ['claude-cli (found)', 'agy-cli (not installed)', 'lmstudio (running, 2 models)', 'ollama (not running)',
    'openai (OPENAI_API_KEY set)', 'anthropic (needs an API key)', 'voyage (needs an API key)', 'local (built in)']) {
    assert.ok(text.includes(line), line);
  }
});

test('removal plans one step per config file and names the shared Codex file clearly', () => {
  const both = { project: true, user: true };
  const current = emptyCurrent({
    hooks: { codex: true, antigravity: true },
    mcp: { 'claude-desktop': both, antigravity: both, codex: both },
  });
  const choices = { ...FIRST_RUN, apps: [], git: false, scope: 'user' };
  const removals = planSetup({ detected: fakeDetected(), current, choices, allowRemove: true }).filter((a) => a.kind === 'mcp');
  const labels = removals.map((action) => action.label);
  assert.equal(new Set(labels).size, labels.length, `duplicate rows: ${labels.join(' | ')}`);
  assert.equal(removals.filter((a) => a.client === 'claude-desktop').length, 1);
  assert.equal(removals.filter((a) => a.client === 'antigravity').length, 1);
  assert.ok(labels.includes('Codex / ChatGPT desktop (your account): MCP server'), labels.join(' | '));
});

// ---------------------------------------------------------------------------
// Round 3

const OTHER_ROOT = resolve('/somewhere/else');
const foreignCurrent = () => emptyCurrent({ mcp: { 'claude-desktop': { project: true, user: true, points_at: OTHER_ROOT } } });

test('a desktop app pointing at another project is kept by default and never removed', () => {
  const detected = fakeDetected(['claude-desktop']);
  const defaults = defaultChoices({ detected, current: foreignCurrent(), root: '/p' });
  assert.deepEqual(defaults.apps, []);
  const plan = planSetup({ detected, current: foreignCurrent(), choices: { ...FIRST_RUN, apps: [], git: false }, allowRemove: true, root: '/p' });
  assert.deepEqual(plan.map((a) => `${a.kind}:${a.client}:${a.op}`), ['mcp:claude-desktop:keep']);
  assert.equal(plan[0].reason, `points at ${OTHER_ROOT}; run setup there or pick it to repoint`);
});

test('picking that app explicitly plans a repoint that names the old project', () => {
  const detected = fakeDetected(['claude-desktop']);
  const plan = planSetup({ detected, current: foreignCurrent(), choices: { ...FIRST_RUN, apps: ['claude-desktop'], hooks: false, git: false }, root: '/p' });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].repoint, true);
  assert.ok(plan[0].label.includes(`repoint from ${OTHER_ROOT}`));
});

test('--yes leaves another project\'s desktop entry alone and says why; --apps repoints it', async (t) => {
  const sb = await sandbox(t);
  const { applyMcp, mcpConfigPath } = await import('../lib/memory/mcp-install.mjs');
  const configPath = mcpConfigPath('claude-desktop', { root: sb.root, scope: 'user', env: sb.env, platform: process.platform, home: sb.home }).path;
  await applyMcp(OTHER_ROOT, { clients: ['claude-desktop'], scope: 'user', env: sb.env, platform: process.platform, home: sb.home });
  const before = await readFile(configPath, 'utf8');

  const kept = await run(sb, { shared: { yes: true } }, { detect: async () => ({ ...fakeDetected(['claude-desktop'], { mcp: { 'claude-desktop': { project: true, user: true, points_at: OTHER_ROOT } } }) }) });
  assert.equal(await readFile(configPath, 'utf8'), before);
  assert.ok(kept.result.results.some((row) => row.reason.includes(`points at ${OTHER_ROOT}`)));

  await run(sb, { raw: { apps: ['claude-desktop'] }, shared: { yes: true } }, { detect: async () => fakeDetected(['claude-desktop'], { mcp: { 'claude-desktop': { project: true, user: true, points_at: OTHER_ROOT } } }) });
  assert.equal((await readJson(configPath)).mcpServers.mnema.args.at(-1), sb.root);
});

test('Antigravity CLI is labelled as tool-capable and is never part of auto\'s description', async (t) => {
  const sb = await sandbox(t);
  const detected = fakeDetected();
  detected.aiClis.agy = { found: true, path: '/x/agy' };
  const { text } = await run(sb, {}, { answers: ['none', 'y', 'n', '', '', 'n'], detect: async () => detected });
  assert.match(text, /agy-cli \(found; only used when picked; it can read files\)/);
  assert.match(text, /auto \(recommended; no AI tool found/);
});

// ---------------------------------------------------------------------------
// Round 4

import { applyMcp } from '../lib/memory/mcp-install.mjs';

test('a warning or skipped step makes the run not ok, with the reason in the report', async (t) => {
  const sb = await sandbox(t);
  await writeFile(join(sb.root, '.mcp.json'), '{ not json');
  const { result, text } = await run(sb, { raw: { apps: ['claude-code'] }, shared: { yes: true } });
  assert.equal(result.ok, false);
  assert.match(text, /invalid JSON/);
  assert.match(text, /need attention/);
  // Guidance-only skips (Claude Code has no editable user file) are not failures.
  const user = await run(await sandbox(t), { raw: { apps: ['claude-code'], scope: 'user', noHooks: true, noGit: true }, shared: { yes: true } });
  assert.equal(user.result.ok, true);
});

test('when project memory cannot be created, hooks and MCP are not installed', async (t) => {
  const sb = await sandbox(t);
  await writeFile(join(sb.root, '.mnema'), 'in the way');
  const { result } = await run(sb, { raw: { apps: ['claude-code'] }, shared: { yes: true } });
  assert.equal(result.ok, false);
  assert.equal(await exists(join(sb.root, '.mcp.json')), false);
  assert.equal(await exists(join(sb.root, '.claude', 'settings.json')), false);
  assert.ok(result.results.some((row) => /not run/.test(row.reason)));
});

test('--yes on a re-run keeps each app\'s own state instead of re-adding what was removed', async (t) => {
  const sb = await sandbox(t);
  await run(sb, { raw: { apps: ['claude-code', 'codex'], noGit: true }, shared: { yes: true } });
  await applyMcp(sb.root, { clients: ['codex'], scope: 'project', action: 'uninstall', env: sb.env, home: sb.home });
  const codexFile = join(sb.root, '.codex', 'config.toml');
  assert.equal(await exists(codexFile), false);
  await run(sb, { raw: { noGit: true }, shared: { yes: true } });
  assert.equal(await exists(codexFile), false, 'codex MCP stays removed');
  assert.ok((await readJson(join(sb.root, '.mcp.json'))).mcpServers.mnema);
  assert.ok(await exists(join(sb.root, '.codex', 'hooks.json')), 'codex hooks are kept');
});

test('unticking at project scope leaves user-level CLI files alone; user scope removes them', () => {
  const both = { project: true, user: true, points_at: null };
  const current = emptyCurrent({ mcp: { codex: both, 'gemini-cli': both, 'claude-desktop': both } });
  const choices = { ...FIRST_RUN, apps: [], git: false };
  const projectScope = planSetup({ detected: fakeDetected(), current, choices, allowRemove: true, root: '/p' }).filter((a) => a.op === 'remove');
  assert.deepEqual(projectScope.map((a) => `${a.client}:${a.scope}`).sort(), ['claude-desktop:user', 'codex:project', 'gemini-cli:project']);
  const userScope = planSetup({ detected: fakeDetected(), current, choices: { ...choices, scope: 'user' }, allowRemove: true, root: '/p' }).filter((a) => a.op === 'remove');
  assert.deepEqual(userScope.map((a) => `${a.client}:${a.scope}`).sort(), ['claude-desktop:user', 'codex:project', 'codex:user', 'gemini-cli:project', 'gemini-cli:user']);
});

test('project paths compare without trailing separators, and case-insensitively on Windows', () => {
  const entry = (pointsAt) => emptyCurrent({ mcp: { 'claude-desktop': { project: true, user: true, points_at: pointsAt } } });
  const detected = fakeDetected(['claude-desktop']);
  assert.deepEqual(defaultChoices({ detected, current: entry('/p/'), root: '/p' }).apps, ['claude-desktop']);
  const windows = { ...detected, platform: 'win32' };
  assert.deepEqual(defaultChoices({ detected: windows, current: entry('c:\\proj\\'), root: 'C:\\Proj' }).apps, ['claude-desktop']);
  assert.deepEqual(defaultChoices({ detected, current: entry('/other'), root: '/p' }).apps, []);
});

test('with piped input and a non-terminal stdout, prompts go to stderr', async (t) => {
  const sb = await sandbox(t);
  const child = spawn(process.execPath, [cli, 'setup', '--interactive', '--root', sb.root], { cwd: sb.root, env: sb.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(['n', 'none', 'n', 'n', '', '', 'n', ''].join('\n'));
  await new Promise((resolveExit) => { child.on('close', resolveExit); });
  assert.equal(stdout, '');
  assert.match(stderr, /Which apps should use Mnema\?/);
});
