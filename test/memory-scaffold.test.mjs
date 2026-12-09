import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromRepoRoot } from './helpers/paths.mjs';
import {
  PLACEHOLDER_NOTE,
  PROPOSAL_PATH,
  renderAgentProtocolSection,
} from '../lib/memory/scaffold.mjs';
import { PROJECTION_FILENAMES } from '../lib/memory/projections.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const templatePath = fromRepoRoot('docs', 'scaffold-template.md');

// Scaffold runs never install the user-level upkeep schedule from these tests
// (memory-upkeep.test.mjs covers it with a fake HOME and fake schedulers).
function withoutSchedule(args) {
  return args[0] === 'scaffold' && !args.includes('--schedule') ? [...args, '--schedule', 'none'] : args;
}

// Runs the CLI and returns stdout, stderr, and the exit code without throwing.
async function runCli(args) {
  try {
    const { stdout, stderr } = await execFile(process.execPath, [cliPath, ...withoutSchedule(args)], { cwd: fromRepoRoot() });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
}

async function scaffold(root, mode, extra = []) {
  const result = await runCli(['scaffold', mode, '--root', root, '--json', ...extra]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeFiles(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents, 'utf8');
  }
}

// Every file under the root with its bytes, except the generated query cache
// and git internals. A missing root is an empty snapshot.
async function snapshot(root) {
  const files = new Map();
  async function visit(relativeDir) {
    let entries;
    try {
      entries = await readdir(join(root, relativeDir), { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (path === '.git' || path === '.mnema/cache') continue;
      if (entry.isDirectory()) await visit(path);
      else files.set(path, await readFile(join(root, path)));
    }
  }
  await visit('');
  return files;
}

function assertSnapshotIncludes(after, before, message) {
  for (const [path, bytes] of before) {
    assert.ok(after.has(path), `${message}: ${path} still exists`);
    assert.ok(after.get(path).equals(bytes), `${message}: ${path} is byte-identical`);
  }
}

async function readJsonl(path) {
  const contents = await readFile(path, 'utf8');
  return contents.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function byPath(result) {
  return Object.fromEntries(result.plan.map((entry) => [entry.path, entry]));
}

async function gitAvailable() {
  try {
    await execFile('git', ['--version']);
    return true;
  } catch {
    return false;
  }
}

async function commitAll(root) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  await execFile('git', ['init', '-q'], { cwd: root, env });
  await execFile('git', ['add', '-A'], { cwd: root, env });
  await execFile('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Add the existing project'], { cwd: root, env });
}

// A larger existing project: docs-scaffold style docs, both instruction files
// without the memory protocol, scripts (one retired), tests, generated output,
// and a hand-edited block-capable policy.
const EXISTING_POLICY = [
  '# Hand-edited project policy.',
  JSON.stringify({ version: 1, mode: 'block-capable', human_only_commands: ['release *'], blocked_commands: ['scripts/old-export.sh*'] }, null, 2),
  '',
].join('\n');

const EXISTING_PROJECT = {
  'README.md': '# Existing Service\n\nA service with history.\n',
  'AGENTS.md': '# Agent Instructions\n\nRead docs/index.md first. Run `npm test` before finishing.\n',
  'CLAUDE.md': '# Claude Instructions\n\nFollow the repository conventions.\n',
  'docs/index.md': '# Docs Index\n\n- state.md\n- hazards.md\n- plan.md\n',
  'docs/state.md': '# State\n\nThe importer is live. Next action: add retries.\n',
  'docs/hazards.md': '# Hazards\n\n- The export job double-counts rows when rerun.\n',
  'docs/plan.md': '# Plan\n\n1. Retries.\n2. Metrics.\n',
  'scripts/export.mjs': '// Exports the report.\nconsole.log(process.env.EXPORT_TARGET_DIR);\n',
  'scripts/old-export.sh': '#!/bin/sh\n# Retired: use scripts/export.mjs instead.\necho legacy\n',
  'test/export.test.mjs': 'import test from "node:test";\ntest("exports", () => {});\n',
  'dist/bundle.js': 'console.log("generated");\n',
  '.mnema/policy.yaml': EXISTING_POLICY,
};

test('the reference template repeats the canonical agent protocol section', async () => {
  const template = await readFile(templatePath, 'utf8');
  const section = template.split('## Agent Instruction Patch')[1];
  assert.ok(section, 'template has an Agent Instruction Patch section');
  const fenced = /````markdown\n([\s\S]*?)\n````/.exec(section);
  assert.ok(fenced, 'the patch is in a four-backtick markdown fence');
  assert.equal(`${fenced[1]}\n`, renderAgentProtocolSection());
});

test('create-new scaffolds a small generic project that passes the memory commands', async () => {
  const root = join(await tempDir('mnema-scaffold-new-'), 'fresh-project');
  const result = await scaffold(root, 'create-new', ['--import', 'none']);
  const plan = byPath(result);

  assert.equal(result.mode, 'create-new');
  assert.equal(result.dry_run, false);
  for (const path of ['.mnema/events.jsonl', '.mnema/inbox.jsonl', '.mnema/policy.yaml', 'README.md', 'docs/state.md', 'docs/hazards.md', 'AGENTS.md', 'CLAUDE.md', '.gitignore']) {
    assert.equal(plan[path]?.result, 'created', `${path} created`);
  }
  for (const filename of Object.values(PROJECTION_FILENAMES)) {
    assert.equal(plan[`.mnema/projections/${filename}`]?.result, 'generated');
  }
  assert.equal(plan[PROPOSAL_PATH], undefined, 'nothing to propose when every instruction file was created');

  const agents = await readFile(join(root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.endsWith(renderAgentProtocolSection()), 'AGENTS.md ends with the canonical protocol');
  assert.match(await readFile(join(root, 'CLAUDE.md'), 'utf8'), /AGENTS\.md/);
  assert.match(await readFile(join(root, 'docs', 'state.md'), 'utf8'), /<!-- mnema:begin current-state -->\n_Generated/);
  assert.equal(await readFile(join(root, '.gitignore'), 'utf8'), '.mnema/cache/\n.mnema/bin/\n');
  // The policy carries the doc class example as a comment only (Phase 35.1).
  const createdPolicy = await readFile(join(root, '.mnema', 'policy.yaml'), 'utf8');
  assert.match(createdPolicy, /^#.*"classes".*"archive".*"transient"/m);
  assert.doesNotMatch(createdPolicy.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n'), /classes/);

  // Nothing accepted; the only candidate is the unanswered human-only question.
  assert.deepEqual(await readJsonl(join(root, '.mnema', 'events.jsonl')), []);
  assert.deepEqual(result.setup_questions.map((item) => [item.key, item.state]), [['human-only-commands', 'recorded']]);
  const inbox = await readJsonl(join(root, '.mnema', 'inbox.jsonl'));
  assert.deepEqual(inbox.map((record) => [record.type, record.status, record.review.state]), [['open_question', 'candidate', 'unreviewed']]);
  assert.deepEqual(result.imports, []);
  assert.ok(result.needs_review.some((item) => item.includes('workspace:project-docs-scaffold')));

  const validate = await runCli(['validate', '--root', root]);
  assert.equal(validate.code, 0, validate.stderr);
  assert.match(validate.stdout, /mode warn-only/);
  assert.equal((await runCli(['project', 'docs', '--check', '--root', root])).code, 0);
  assert.equal((await runCli(['project', 'docs', '--root', root])).code, 0);
  const boot = await runCli(['boot', '--task', 'add the first feature', '--root', root]);
  assert.equal(boot.code, 0, boot.stderr);
  assert.match(boot.stdout, /Project Memory Boot Context/);
  const guard = await runCli(['guard', '--cmd', 'rm -rf data', '--root', root, '--json']);
  assert.equal(guard.code, 0, guard.stderr);
  assert.equal(JSON.parse(guard.stdout).outcome, 'allow');
  const drift = await runCli(['docs', 'drift', '--root', root]);
  assert.equal(drift.code, 0, drift.stdout);
});

test('adopt-existing keeps every existing file byte-identical and imports candidates only', async (t) => {
  const root = await tempDir('mnema-scaffold-adopt-');
  await writeFiles(root, EXISTING_PROJECT);
  const withGit = await gitAvailable();
  if (withGit) await commitAll(root);
  const before = await snapshot(root);

  const result = await scaffold(root, 'adopt-existing', ['--import', 'docs,scripts,git', '--guard-mode', 'warn-only', '--human-only', 'deploy *']);
  const after = await snapshot(root);
  assertSnapshotIncludes(after, before, 'adopt-existing');

  const plan = byPath(result);
  assert.equal(plan['.mnema/policy.yaml'].result, 'kept');
  assert.equal(plan['AGENTS.md'].result, 'proposed');
  assert.equal(plan['CLAUDE.md'].result, 'proposed');
  assert.equal(plan[PROPOSAL_PATH].result, 'created');
  for (const path of ['README.md', 'docs/state.md', 'docs/hazards.md', '.gitignore']) {
    assert.equal(plan[path], undefined, `adopt-existing never plans ${path}`);
  }
  const proposal = await readFile(join(root, PROPOSAL_PATH), 'utf8');
  assert.match(proposal, /- `AGENTS\.md`: exists without the project memory protocol/);
  assert.match(proposal, /- `CLAUDE\.md`: exists without the project memory protocol/);
  assert.ok(proposal.includes(renderAgentProtocolSection().trimEnd()));

  // The kept policy wins over the requested flags, and the report says so.
  assert.equal(result.policy.mode, 'block-capable');
  assert.deepEqual(result.policy.human_only_commands, ['release *']);
  assert.ok(result.needs_review.some((item) => item.includes('existing policy.yaml was kept')));
  assert.ok(result.needs_review.some((item) => item.includes('.gitignore')));

  // Inventory sees the docs-scaffold layout, scripts, tests, and generated output.
  assert.deepEqual(result.inventory.script_dirs, ['scripts']);
  assert.equal(result.inventory.test_files, 1);
  assert.deepEqual(result.inventory.generated_dirs, ['dist']);
  assert.deepEqual(result.inventory.docs.filter((doc) => doc.roles.includes('traps')).map((doc) => doc.path), ['docs/hazards.md']);

  // Imports land in the inbox as unreviewed candidates; the ledger stays empty.
  const imports = Object.fromEntries(result.imports.map((item) => [item.source, item]));
  // Typed facts, not one placeholder per file: only docs/hazards.md states a
  // rule-like fact (a trap under a "Hazards" heading).
  assert.equal(imports.docs.candidates, 1);
  const trap = (await readJsonl(join(root, '.mnema', 'inbox.jsonl'))).find((record) => record.tags.includes('doc-fact'));
  assert.equal(trap.type, 'trap');
  assert.equal(trap.evidence[0].ref, 'docs/hazards.md:3');
  assert.equal(trap.evidence[0].quote, 'The export job double-counts rows when rerun.');
  // Coverage records each doc and its content hash for later runs.
  const coverage = JSON.parse(await readFile(join(root, '.mnema', 'doc-coverage.json'), 'utf8'));
  assert.equal(coverage.docs['docs/hazards.md'].fact_ids[0], trap.id);
  assert.match(coverage.docs['docs/hazards.md'].sha256, /^sha256:[0-9a-f]{64}$/);
  // Pilot bug B11: the cache and the shim are excluded for this clone only.
  if (withGit) {
    assert.match(await readFile(join(root, '.git', 'info', 'exclude'), 'utf8'), /^\.mnema\/cache\/\n\.mnema\/bin\/$/m);
    assert.equal(plan['.git/info/exclude'].result, 'updated');
  }
  assert.equal(imports.scripts.candidates, 2);
  if (withGit) assert.equal(imports.git.candidates, 1);
  else assert.equal(imports.git.state, 'skipped');
  assert.deepEqual(await readJsonl(join(root, '.mnema', 'events.jsonl')), []);
  const inbox = await readJsonl(join(root, '.mnema', 'inbox.jsonl'));
  assert.ok(inbox.length > 0);
  for (const record of inbox) {
    assert.equal(record.status, 'candidate', record.id);
    assert.equal(record.review.state, 'unreviewed', record.id);
    assert.ok(record.evidence.length > 0, record.id);
  }
  // Import scope was given and the policy has human-only commands, so only
  // the doc-boundary choice stays open.
  assert.deepEqual(result.setup_questions.map((item) => item.key), ['generated-doc-boundaries']);
  assert.match(result.setup_questions[0].question, /Generated output directories found: dist/);

  // The scaffolded project passes the memory commands, and imported
  // candidates neither reach boot context nor change a guard outcome.
  const validate = await runCli(['validate', '--root', root]);
  assert.equal(validate.code, 0, validate.stderr);
  assert.equal((await runCli(['project', 'docs', '--root', root])).code, 0);
  const boot = await runCli(['boot', '--task', 'change the export', '--root', root, '--json']);
  assert.equal(boot.code, 0, boot.stderr);
  assert.deepEqual(JSON.parse(boot.stdout), []);
  const retired = await runCli(['guard', '--cmd', 'sh scripts/export.mjs', '--root', root, '--json']);
  assert.equal(retired.code, 0, retired.stderr);
  assert.equal(JSON.parse(retired.stdout).outcome, 'allow');
  // The project's own block rule still applies, because the policy was kept.
  const blocked = await runCli(['guard', '--cmd', 'scripts/old-export.sh --all', '--root', root, '--json']);
  assert.equal(JSON.parse(blocked.stdout).outcome, 'block');
  t.diagnostic(`git import ${withGit ? 'ran' : 'skipped: git unavailable'}`);
});

test('guard blocks are opt-in: warn-only by default, block-capable only when asked', async () => {
  const defaults = await tempDir('mnema-scaffold-guard-');
  const result = await scaffold(defaults, 'create-new', ['--import', 'none', '--human-only', 'deploy *']);
  const policyText = await readFile(join(defaults, '.mnema', 'policy.yaml'), 'utf8');
  const policy = JSON.parse(policyText.split('\n').filter((line) => !line.startsWith('#')).join('\n'));
  assert.equal(policy.mode, 'warn-only');
  assert.deepEqual(policy.blocked_commands, []);
  assert.deepEqual(policy.human_only_commands, ['deploy *']);
  assert.deepEqual(result.setup_questions, [], 'human-only commands were answered');

  const human = await runCli(['guard', '--cmd', 'deploy production', '--root', defaults, '--json']);
  assert.equal(human.code, 2);
  assert.equal(JSON.parse(human.stdout).outcome, 'needs_human');
  const other = await runCli(['guard', '--cmd', 'npm test', '--root', defaults, '--json']);
  assert.equal(JSON.parse(other.stdout).outcome, 'allow');

  const blocking = await tempDir('mnema-scaffold-block-');
  await scaffold(blocking, 'create-new', ['--import', 'none', '--guard-mode', 'block-capable']);
  const validate = await runCli(['validate', '--root', blocking]);
  assert.match(validate.stdout, /mode block-capable/);
});

test('dry run writes nothing in either mode', async () => {
  const fresh = join(await tempDir('mnema-scaffold-dry-'), 'not-yet');
  const dryNew = await scaffold(fresh, 'create-new', ['--dry-run', '--import', 'none']);
  assert.equal(dryNew.dry_run, true);
  assert.ok(dryNew.plan.every((entry) => entry.result === 'planned'));
  assert.equal(byPath(dryNew)['AGENTS.md'].action, 'create');
  await assert.rejects(stat(fresh), { code: 'ENOENT' });

  const existing = await tempDir('mnema-scaffold-dry-adopt-');
  await writeFiles(existing, EXISTING_PROJECT);
  const before = await snapshot(existing);
  const dryAdopt = await scaffold(existing, 'adopt-existing', ['--dry-run', '--import', 'docs,scripts']);
  assert.deepEqual([...(await snapshot(existing)).keys()].sort(), [...before.keys()].sort());
  assertSnapshotIncludes(await snapshot(existing), before, 'dry run');
  const imports = Object.fromEntries(dryAdopt.imports.map((item) => [item.source, item]));
  assert.equal(imports.docs.state, 'planned');
  assert.equal(imports.docs.candidates, 1);
  assert.match((await runCli(['scaffold', 'adopt-existing', '--root', existing, '--dry-run'])).stdout, /Dry run: nothing was written/);
});

test('re-running either mode duplicates nothing and keeps local work', async () => {
  const fresh = await tempDir('mnema-scaffold-rerun-new-');
  await scaffold(fresh, 'create-new', ['--import', 'none']);
  const first = await snapshot(fresh);
  // A human rewrites the placeholder line of a created doc between runs.
  const hazardsPath = join(fresh, 'docs', 'hazards.md');
  await writeFile(hazardsPath, (await readFile(hazardsPath, 'utf8')).replace(PLACEHOLDER_NOTE, 'Rewritten by the team.'), 'utf8');
  const edited = await snapshot(fresh);
  const second = await scaffold(fresh, 'create-new', ['--import', 'none']);
  assertSnapshotIncludes(await snapshot(fresh), edited, 'create-new re-run');
  assert.deepEqual([...(await snapshot(fresh)).keys()].sort(), [...first.keys()].sort());
  assert.ok(second.plan.every((entry) => ['kept', 'generated'].includes(entry.result)), JSON.stringify(second.plan));
  assert.ok(second.setup_questions.every((item) => item.state === 'already_recorded'));

  const existing = await tempDir('mnema-scaffold-rerun-adopt-');
  await writeFiles(existing, EXISTING_PROJECT);
  const args = ['--import', 'docs,scripts'];
  const run1 = await scaffold(existing, 'adopt-existing', args);
  // A human edits the proposal; the re-run must keep the edit.
  await writeFile(join(existing, PROPOSAL_PATH), 'Edited proposal.\n', 'utf8');
  const afterEdit = await snapshot(existing);
  const run2 = await scaffold(existing, 'adopt-existing', args);
  const afterRerun = await snapshot(existing);
  assert.deepEqual([...afterRerun.keys()].sort(), [...afterEdit.keys()].sort());
  assertSnapshotIncludes(afterRerun, afterEdit, 'adopt-existing re-run');
  assert.equal(byPath(run2)[PROPOSAL_PATH].result, 'kept');
  for (const item of run2.imports) {
    assert.equal(item.candidates, 0, `${item.source} adds nothing on re-run`);
    assert.equal(item.duplicates, run1.imports.find((entry) => entry.source === item.source).candidates);
  }
});

test('create-new composes with an existing docs scaffold and instruction file', async () => {
  const root = await tempDir('mnema-scaffold-compose-');
  await writeFiles(root, {
    'README.md': '# Tool\n',
    'AGENTS.md': '# Agents\n\nConstraints live here.\n\n- Never edit generated files by hand.\n',
    'docs/tracker.md': '# Tracker\n',
    'docs/traps.md': '# Traps\n\n- The cache must be cleared after every dependency upgrade.\n',
  });
  const before = await snapshot(root);
  const result = await scaffold(root, 'create-new', ['--import', 'docs']);
  assertSnapshotIncludes(await snapshot(root), before, 'compose');

  const plan = byPath(result);
  assert.equal(plan['README.md'].result, 'kept');
  assert.equal(plan['docs/state.md'].result, 'skipped', 'an existing tracker owns state');
  assert.match(plan['docs/state.md'].reason, /docs\/tracker\.md/);
  assert.equal(plan['docs/hazards.md'].result, 'skipped');
  assert.equal(plan['AGENTS.md'].result, 'proposed', 'an existing instruction file is never edited');
  assert.equal(plan['CLAUDE.md'].result, 'created');
  assert.equal(plan[PROPOSAL_PATH].result, 'created');
  await assert.rejects(stat(join(root, 'docs', 'state.md')), { code: 'ENOENT' });

  // Only pre-existing docs are imported; the created CLAUDE.md placeholder is not.
  const imported = (await readJsonl(join(root, '.mnema', 'inbox.jsonl')))
    .filter((record) => record.tags.includes('imported'))
    .map((record) => record.evidence[0].ref)
    .sort();
  assert.deepEqual(imported, ['AGENTS.md:5', 'docs/traps.md:3']);
  assert.match(await readFile(join(root, 'CLAUDE.md'), 'utf8'), new RegExp(PLACEHOLDER_NOTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // A re-run with docs import skips the placeholder CLAUDE.md, so nothing is added.
  const rerun = await scaffold(root, 'create-new', ['--import', 'docs']);
  assert.equal(rerun.imports[0].candidates, 0);
});

test('invalid options fail with diagnostics and write nothing', async () => {
  const root = await tempDir('mnema-scaffold-invalid-');
  const cases = [
    [['scaffold', 'replace-everything'], /scaffold\.mode/],
    [['scaffold', 'create-new', '--import', 'docs,wiki'], /scaffold\.import/],
    [['scaffold', 'create-new', '--import', 'none,docs'], /scaffold\.import/],
    [['scaffold', 'create-new', '--guard-mode', 'strict'], /scaffold\.guard_mode/],
    [['scaffold', 'create-new', '--human-only', 'deploy\nprod'], /policy\.pattern/],
    [['scaffold', 'create-new', '--human-only', 'deploy --token=abcdefghijkl'], /redaction\.assignment_secret/],
  ];
  for (const [args, pattern] of cases) {
    const result = await runCli([...args, '--root', root]);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, pattern, args.join(' '));
    assert.doesNotMatch(result.stderr, /abcdefghijkl/, 'secret-looking values are not echoed');
  }
  assert.equal((await snapshot(root)).size, 0);

  const missing = await runCli(['scaffold', 'adopt-existing', '--root', join(root, 'absent')]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /scaffold\.root_missing/);

  // Existing invalid memory is refused before anything is added to it.
  await writeFiles(root, { '.mnema/events.jsonl': '{not json\n' });
  const broken = await runCli(['scaffold', 'adopt-existing', '--root', root]);
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /ledger\.malformed_jsonl/);
  assert.deepEqual([...(await snapshot(root)).keys()], ['.mnema/events.jsonl']);
});
