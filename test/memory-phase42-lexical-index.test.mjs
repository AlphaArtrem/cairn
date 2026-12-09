// Phase 42: the SQLite lexical index is opt-in (`retrieval.lexical_index`).
import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runMaintenance, searchMemory } from '../lib/memory/operations.mjs';
import { runUpkeep } from '../lib/memory/upkeep.mjs';
import { parsePolicyText } from '../lib/memory/policy.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const fixture = fromRepoRoot('test', 'fixtures', 'evals', 'fixtures', 'research-heavy.events.jsonl');
const OFF_DETAIL = 'in-memory lexical scoring (index off: retrieval.lexical_index)';

async function hasSqlite3() {
  try {
    await execFile('sqlite3', ['-version']);
    return true;
  } catch {
    return false;
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function project(retrieval) {
  const root = await mkdtemp(join(tmpdir(), 'mnema-lexindex-'));
  await execFile(process.execPath, [cliPath, 'init', '--root', root]);
  const records = (await readFile(fixture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const jsonl = (list) => `${list.map((record) => JSON.stringify(record)).join('\n')}\n`;
  await writeFile(join(root, '.mnema', 'events.jsonl'), jsonl(records.filter((record) => record.status !== 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'inbox.jsonl'), jsonl(records.filter((record) => record.status === 'candidate')), 'utf8');
  await writeFile(join(root, '.mnema', 'policy.yaml'), `${JSON.stringify({ version: 1, retrieval }, null, 2)}\n`, 'utf8');
  return root;
}

const indexFile = (root) => join(root, '.mnema', 'cache', 'memory.sqlite');
const search = (root) => searchMemory(root, 'wallet qualification', { includeCandidates: true, explain: true, includeArchive: false, rerank: false });
const ids = (result) => result.records.map((record) => record.id);
const lexicalDetail = (result) => result.retrieval.adapters.find((adapter) => adapter.name === 'sqlite-fts').detail;

test('by default a search builds no index and ranks the same as with the index on', async () => {
  const off = await project({});
  const on = await project({ lexical_index: true });
  const offResult = await search(off);
  const onResult = await search(on);

  assert.equal(offResult.ok, true);
  assert.equal(await exists(indexFile(off)), false);
  assert.equal(lexicalDetail(offResult), OFF_DETAIL);
  assert.ok(ids(offResult).length > 0);
  assert.deepEqual(ids(offResult), ids(onResult));
});

test('lexical_index true builds the index and cross-checks as before', async (t) => {
  if (!(await hasSqlite3())) return t.skip('sqlite3 is not available');
  const root = await project({ lexical_index: true });
  const result = await search(root);

  assert.equal(await exists(indexFile(root)), true);
  assert.equal(lexicalDetail(result), 'FTS5 index rebuilt');
});

test('maintenance with the key off removes an existing index once and reports it', async () => {
  const root = await project({});
  const cache = join(root, '.mnema', 'cache');
  await mkdir(cache, { recursive: true });
  for (const suffix of ['', '-wal', '-shm', '-journal']) await writeFile(`${indexFile(root)}${suffix}`, 'x', 'utf8');

  const first = await runMaintenance(root);
  const step = first.steps.find((item) => item.name === 'index');
  assert.equal(step.detail, 'removed the unused lexical index (retrieval.lexical_index is off)');
  for (const suffix of ['', '-wal', '-shm', '-journal']) assert.equal(await exists(`${indexFile(root)}${suffix}`), false);

  const second = await runMaintenance(root);
  assert.notEqual(second.steps.find((item) => item.name === 'index').detail, step.detail);
});

test('upkeep with the key off removes the index; with it on the index is rebuilt', async (t) => {
  const off = await project({});
  await execFile(process.execPath, [cliPath, 'index', 'rebuild', '--root', off]).catch(() => {});
  const upkeepOff = await runUpkeep(off, { env: { ...process.env, MNEMA_DISCOVERY: 'off' } });
  assert.equal(upkeepOff.ok, true);
  assert.equal(await exists(indexFile(off)), false);

  if (!(await hasSqlite3())) return t.skip('sqlite3 is not available');
  const on = await project({ lexical_index: true });
  const maintained = await runMaintenance(on);
  assert.equal(maintained.steps.find((item) => item.name === 'index').status, 'rebuilt');
  assert.equal(await exists(indexFile(on)), true);
});

test('mnema index rebuild works with the key off and says search will not use it', async (t) => {
  if (!(await hasSqlite3())) return t.skip('sqlite3 is not available');
  const root = await project({});
  const { stdout } = await execFile(process.execPath, [cliPath, 'index', 'rebuild', '--root', root]);

  assert.equal(await exists(indexFile(root)), true);
  assert.match(stdout, /retrieval\.lexical_index is off/);
});

test('policy validation accepts booleans and rejects other values', () => {
  for (const value of [true, false]) {
    const parsed = parsePolicyText(JSON.stringify({ version: 1, retrieval: { lexical_index: value } }));
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(parsed.policy.retrieval.lexical_index, value);
  }
  for (const value of ['yes', 1, null]) {
    const parsed = parsePolicyText(JSON.stringify({ version: 1, retrieval: { lexical_index: value } }));
    assert.equal(parsed.diagnostics.length > 0, true);
    assert.ok(parsed.diagnostics.some((item) => item.path.endsWith('.retrieval.lexical_index')));
  }
});
