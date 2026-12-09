// Phase 35.1: policy doc classes `archive` and `transient`.
//
// A pilot adopted memory on a project with about 60 human docs and got 6,610
// candidates, mostly table rows from dated reports and session handoff notes.
// `doc_import.classes` lets a project say which docs are never reviewed:
// `transient` docs (handoff notes) are skipped, `archive` docs (reports,
// history) are selected but never extracted into candidates. Archive docs are
// only tagged and counted in this slice; the archive chunk index is 35.2.
// See website/docs/project-memory/design/adoption-and-ranking.md.
//
// Hermetic: discovery off, temp projects only, no network, no model.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initMemoryProject } from '../lib/memory/store.mjs';
import { runDocImport } from '../lib/memory/doc-import.mjs';
import { docClass, selectDocFiles } from '../lib/memory/doc-scan.mjs';
import { normalizeDocImportConfig, validateDocImportConfig } from '../lib/memory/doc-import-config.mjs';
import { parsePolicyText, renderPolicyFile, defaultPolicy, validatePolicy } from '../lib/memory/policy.mjs';
import { DOC_EXTENSIONS } from '../lib/memory/importers/docs.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const NOW = new Date('2026-10-08T10:00:00Z');

function cleanEnv() {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.MNEMA_BIN;
  delete env.ANTHROPIC_API_KEY;
  delete env.MNEMA_AI_PROVIDER;
  return env;
}

const TRAPS = [
  '# Operations',
  '',
  '- Never restart the primary replica during a backup window.',
  '- Always page the owner before changing a limit.',
  '',
].join('\n');

const HANDOFF = [
  '# Handoff',
  '',
  '- Never delete the staging bucket before the next session reads this note.',
  '',
].join('\n');

const REPORT = [
  '# Benchmark report',
  '',
  '- Never compare runs from different machines in this report.',
  '',
].join('\n');

async function fixtureProject({ files, docImport } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-p35-classes-'));
  await initMemoryProject(root, { now: NOW });
  const policy = { ...defaultPolicy(), ...(docImport ? { doc_import: docImport } : {}) };
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  for (const [path, text] of Object.entries(files ?? {
    'docs/traps.md': TRAPS,
    'docs/handoff.md': HANDOFF,
    'reports/2025-benchmark.md': REPORT,
    'outputs/archive-2025.md': REPORT,
    'archive/old.md': REPORT,
  })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, 'utf8');
  }
  return root;
}

async function importDocs(root, options = {}) {
  const result = await runDocImport(root, { ai: 'off', now: NOW, env: cleanEnv(), ...options });
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result;
}

async function inboxIds(root) {
  const text = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line).id).sort();
}

async function inboxDocs(root) {
  const text = await readFile(join(root, '.mnema', 'inbox.jsonl'), 'utf8').catch(() => '');
  return new Set(text.split('\n').filter(Boolean).flatMap((line) => JSON.parse(line).evidence.map((item) => item.ref.replace(/:\d+(-\d+)?$/, ''))));
}

// ---------------------------------------------------------------------------
// docClass

test('docClass: no classes means every doc is default', () => {
  assert.equal(docClass('docs/a.md', undefined), 'default');
  assert.equal(docClass('docs/a.md', {}), 'default');
  assert.equal(docClass('docs/a.md', { archive: [], transient: [] }), 'default');
});

test('docClass: a doc is archive or transient by its globs, and transient wins', () => {
  const classes = { archive: ['reports/**', '**/history*.md', 'docs/both.md'], transient: ['**/handoff*.md', 'docs/both.md'] };
  assert.equal(docClass('reports/2025-12-benchmark.md', classes), 'archive');
  assert.equal(docClass('docs/history-2025.md', classes), 'archive');
  assert.equal(docClass('docs/handoff.md', classes), 'transient');
  assert.equal(docClass('docs/deep/handoff-notes.md', classes), 'transient');
  assert.equal(docClass('docs/both.md', classes), 'transient', 'transient beats archive');
  assert.equal(docClass('docs/traps.md', classes), 'default');
});

test('docClass: a leading **/ glob also matches a doc at the project root', () => {
  assert.equal(docClass('handoff.md', { transient: ['**/handoff*.md'] }), 'transient');
  assert.equal(docClass('notes/handoff.md', { transient: ['**/handoff*.md'] }), 'transient');
  assert.equal(docClass('handoff-old.txt', { transient: ['**/handoff*.md'] }), 'default');
});

// ---------------------------------------------------------------------------
// Policy validation

test('doc_import.classes: accepted shapes validate and normalize', () => {
  assert.deepEqual(validateDocImportConfig({ classes: { archive: ['reports/**'], transient: ['**/handoff*.md'] } }, 'p'), []);
  assert.deepEqual(validateDocImportConfig({ classes: {} }, 'p'), []);
  assert.deepEqual(validateDocImportConfig({ classes: { archive: [] } }, 'p'), []);
  assert.deepEqual(normalizeDocImportConfig(undefined).classes, { archive: [], transient: [] });
  assert.deepEqual(normalizeDocImportConfig({}).classes, { archive: [], transient: [] });
  assert.deepEqual(normalizeDocImportConfig({ classes: { transient: ['a.md'] } }).classes, { archive: [], transient: ['a.md'] });
  const once = normalizeDocImportConfig({ classes: { archive: ['x/**'] } });
  assert.deepEqual(normalizeDocImportConfig(once), once, 'normalization is idempotent');
});

test('doc_import.classes: bad shapes are reported at a precise path', () => {
  const codes = (classes) => validateDocImportConfig({ classes }, 'p').map((item) => `${item.code} ${item.path}`);
  assert.deepEqual(codes('reports/**'), ['policy.type p.classes']);
  assert.deepEqual(codes(['reports/**']), ['policy.type p.classes']);
  assert.deepEqual(codes({ history: ['a'] }), ['policy.unknown_field p.classes.history']);
  assert.deepEqual(codes({ archive: 'reports/**' }), ['policy.type p.classes.archive']);
  assert.deepEqual(codes({ archive: ['ok', ''] }), ['policy.type p.classes.archive[1]']);
  assert.deepEqual(codes({ transient: ['ok', 3] }), ['policy.type p.classes.transient[1]']);
  assert.deepEqual(codes({ archive: ['x'.repeat(201)] }), ['policy.type p.classes.archive[0]']);
  assert.deepEqual(codes({ transient: Array.from({ length: 101 }, (_, index) => `d${index}/**`) }), ['policy.too_many p.classes.transient']);
  assert.deepEqual(codes({ archive: ['x'.repeat(200)] }), []);
  assert.deepEqual(codes({ archive: Array.from({ length: 100 }, (_, index) => `d${index}/**`) }), []);
});

test('doc_import.classes: validated through the whole policy with the usual diagnostic path', () => {
  const diagnostics = validatePolicy({ version: 1, doc_import: { classes: { archive: [7] } } }, { file: 'policy.yaml' });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].path, 'policy.yaml:$.doc_import.classes.archive[0]');
});

test('the commented example in a rendered policy file parses and changes nothing', () => {
  const text = renderPolicyFile(defaultPolicy());
  assert.match(text, /^# .*"classes".*"archive".*"transient"/m, 'the example is a full-line comment');
  const parsed = parsePolicyText(text);
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.policy.doc_import, undefined, 'the example is not enforced');
});

// ---------------------------------------------------------------------------
// Selection

test('selection: archive globs reach a doc in a skipped directory, other skipped directories stay skipped', async () => {
  const root = await fixtureProject({
    files: {
      'docs/traps.md': TRAPS,
      'outputs/archive-2025.md': REPORT,
      'outputs/unrelated.md': REPORT,
      'archive/old.md': REPORT,
      'archive/node_modules/dep.md': REPORT,
      'worktrees/other/archive-copy.md': REPORT,
      'dist/archive-build.md': REPORT,
    },
  });
  const classes = { archive: ['outputs/archive-*.md', 'archive/**', '**/archive-*.md'], transient: [] };
  const selection = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'], classes });
  assert.equal(selection.ok, true);
  assert.deepEqual(selection.files, ['archive/old.md', 'docs/traps.md', 'outputs/archive-2025.md']);
  assert.deepEqual(selection.classes, { 'archive/old.md': 'archive', 'docs/traps.md': 'default', 'outputs/archive-2025.md': 'archive' });
  assert.ok(selection.skipped_dirs.includes('worktrees'));
  assert.ok(selection.skipped_dirs.includes('dist'));
});

test('selection: without archive globs a skipped directory is never entered (as before)', async () => {
  const root = await fixtureProject();
  const selection = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'] });
  assert.deepEqual(selection.files, ['docs/handoff.md', 'docs/traps.md']);
  assert.ok(selection.skipped_dirs.includes('outputs'));
  assert.ok(selection.skipped_dirs.includes('archive'));
});

test('selection: archive docs outside human_docs are selected, and archive and transient docs do not count as new docs', async () => {
  const root = await fixtureProject();
  const classes = { archive: ['reports/**'], transient: ['docs/handoff.md'] };
  const selection = await selectDocFiles(root, { extensions: DOC_EXTENSIONS, globs: ['docs/**'], classes, maxNewDocs: 1 });
  assert.equal(selection.ok, true, 'only docs/traps.md is a new default doc');
  assert.deepEqual(selection.files, ['docs/handoff.md', 'docs/traps.md', 'reports/2025-benchmark.md']);
  assert.equal(selection.new_docs, 1);
});

// ---------------------------------------------------------------------------
// Import

test('import: a transient doc is skipped, reported, and yields no candidates', async () => {
  const root = await fixtureProject({ docImport: { classes: { transient: ['docs/handoff.md'] } } });
  const result = await importDocs(root, { paths: ['docs'] });
  const entry = result.docs.find((doc) => doc.path === 'docs/handoff.md');
  assert.equal(entry.state, 'skipped');
  assert.equal(entry.reason, 'skipped: transient');
  assert.equal(entry.class, 'transient');
  assert.equal(result.totals.skipped_transient, 1);
  assert.match(result.text, /docs\/handoff\.md[^\n]*transient/);
  assert.match(result.text, /1 transient doc\(s\) skipped/);
  const docs = await inboxDocs(root);
  assert.ok(docs.has('docs/traps.md'));
  assert.ok(!docs.has('docs/handoff.md'));
});

test('import: an archive doc under a skipped directory name is selected and reported with no candidates', async () => {
  const root = await fixtureProject({ docImport: { classes: { archive: ['outputs/archive-*.md', 'archive/**', 'reports/**'] } } });
  const result = await importDocs(root, { include: ['docs/**', 'outputs/**', 'archive/**', 'reports/**'] });
  const archived = result.docs.filter((doc) => doc.class === 'archive').map((doc) => doc.path).sort();
  assert.deepEqual(archived, ['archive/old.md', 'outputs/archive-2025.md', 'reports/2025-benchmark.md']);
  for (const doc of result.docs.filter((item) => item.class === 'archive')) {
    assert.equal(doc.state, 'skipped');
    assert.equal(doc.reason, 'archive (indexed, not reviewed)');
  }
  assert.equal(result.totals.archive_docs, 3);
  assert.deepEqual([...result.archive_docs].sort(), archived, 'the report carries the archive docs for the chunk index (35.2)');
  assert.match(result.text, /3 archive doc\(s\)/);
  const docs = await inboxDocs(root);
  assert.deepEqual([...docs].sort(), ['docs/handoff.md', 'docs/traps.md'], 'only default docs produced candidates');
});

test('import: archive docs outside human_docs are picked up by a default run, a transient one is listed', async () => {
  const root = await fixtureProject({ docImport: { classes: { archive: ['reports/**'], transient: ['docs/handoff.md'] } } });
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify({
    ...defaultPolicy(),
    context: { human_docs: ['docs/**'] },
    doc_import: { classes: { archive: ['reports/**'], transient: ['docs/handoff.md'] } },
  }, null, 2)}\n`, 'utf8');
  const result = await importDocs(root);
  const byPath = Object.fromEntries(result.docs.map((doc) => [doc.path, doc.class]));
  assert.deepEqual(byPath, { 'docs/handoff.md': 'transient', 'docs/traps.md': 'default', 'reports/2025-benchmark.md': 'archive' });
});

test('import: a dry run names the class of each doc', async () => {
  const root = await fixtureProject({ docImport: { classes: { archive: ['reports/**'], transient: ['docs/handoff.md'] } } });
  const result = await importDocs(root, { paths: ['docs', 'reports'], dryRun: true });
  assert.match(result.text, /Would import:[\s\S]*`docs\/handoff\.md` \(transient\)/);
  assert.match(result.text, /`reports\/2025-benchmark\.md` \(archive\)/);
  assert.match(result.text, /`docs\/traps\.md`\n/, 'a default doc carries no label');
  assert.deepEqual(await inboxIds(root), [], 'a dry run writes nothing');
});

test('import: a policy without classes imports exactly as before', async () => {
  const plain = await fixtureProject();
  const empty = await fixtureProject({ docImport: { classes: { archive: [], transient: [] } } });
  const unmatched = await fixtureProject({ docImport: { classes: { archive: ['nothing/**'], transient: ['none.md'] } } });
  const options = { paths: ['docs', 'reports'] };
  const base = await importDocs(plain, options);
  const withEmpty = await importDocs(empty, options);
  const withUnmatched = await importDocs(unmatched, options);
  const ids = await inboxIds(plain);
  assert.ok(ids.length >= 4, `the fixture produces candidates: ${ids.length}`);
  assert.deepEqual(await inboxIds(empty), ids);
  assert.deepEqual(await inboxIds(unmatched), ids);
  for (const result of [base, withEmpty, withUnmatched]) {
    assert.equal(result.totals.skipped_transient ?? 0, 0);
    assert.equal(result.totals.archive_docs ?? 0, 0);
    assert.doesNotMatch(result.text, /transient|archive doc/);
  }
  assert.equal(base.docs.every((doc) => !('class' in doc)), true, 'no class is reported when none is configured');
});

test('import: a transient doc already in coverage keeps its candidates and adds no new ones', async () => {
  const root = await fixtureProject();
  await importDocs(root, { paths: ['docs'] });
  const before = await inboxIds(root);
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify({ ...defaultPolicy(), doc_import: { classes: { transient: ['docs/handoff.md'] } } }, null, 2)}\n`, 'utf8');
  await writeFile(join(root, 'docs', 'handoff.md'), `${HANDOFF}\n- Always rotate the staging key after every handoff.\n`, 'utf8');
  const result = await importDocs(root, { paths: ['docs'] });
  assert.equal(result.docs.find((doc) => doc.path === 'docs/handoff.md').state, 'skipped');
  assert.deepEqual(await inboxIds(root), before, 'nothing added, nothing removed');
});
