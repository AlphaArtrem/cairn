import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMemoryIndexSql,
  indexedMemoryRecordIds,
  rebuildMemoryIndex,
} from '../lib/memory/indexer.mjs';
import {
  findToolRecords,
  findToolRecordsWithIndex,
  searchMemoryRecords,
  searchMemoryRecordsWithIndex,
} from '../lib/memory/search.mjs';
import { readMemoryCorpus } from '../lib/memory/store.mjs';
import { fromRepoRoot } from './helpers/paths.mjs';

// Hermetic: never discover AI CLIs, LM Studio, the user config, or the Keychain
// on the machine running the tests (ai-config.mjs). Tests that exercise
// discovery pass their own environment.
process.env.MNEMA_DISCOVERY = 'off';

const execFile = promisify(execFileCallback);
const cliPath = fromRepoRoot('bin', 'mnema.mjs');
const researchFixture = fromRepoRoot(
  'test',
  'fixtures',
  'evals',
  'fixtures',
  'research-heavy.events.jsonl',
);

async function tempProject() {
  return mkdtemp(join(tmpdir(), 'mnema-index-'));
}

async function runCli(args) {
  return execFile(process.execPath, [cliPath, ...args]);
}

async function loadFixtureRecords() {
  const contents = await readFile(researchFixture, 'utf8');
  return contents.trim().split('\n').map((line) => JSON.parse(line));
}

async function writeSplitCorpus(projectRoot, records) {
  await runCli(['init', '--root', projectRoot]);
  const events = records.filter((record) => record.status !== 'candidate');
  const inbox = records.filter((record) => record.status === 'candidate');
  await writeFile(
    join(projectRoot, '.mnema', 'events.jsonl'),
    `${events.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  await writeFile(
    join(projectRoot, '.mnema', 'inbox.jsonl'),
    `${inbox.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

test('memory index SQL is deterministic for the same ordered corpus', async () => {
  const records = await loadFixtureRecords();

  assert.equal(buildMemoryIndexSql(records), buildMemoryIndexSql(records));
  assert.match(buildMemoryIndexSql(records), /CREATE VIRTUAL TABLE memory_fts USING fts5/);
});

test('memory index rebuild includes events and inbox records for explicit candidate search', async () => {
  const projectRoot = await tempProject();
  await writeSplitCorpus(projectRoot, await loadFixtureRecords());

  const corpus = await readMemoryCorpus(projectRoot);
  const rebuild = await rebuildMemoryIndex(projectRoot, corpus.records);

  assert.equal(rebuild.ok, true);
  assert.equal(rebuild.records, 9);

  const candidateIds = await indexedMemoryRecordIds(projectRoot, 'production drift', {
    statuses: new Set(['candidate']),
    limit: 10,
  });
  assert.deepEqual(candidateIds, ['mem_research_0009']);
});

test('index-backed search and tool lookup preserve in-memory ranking parity', async () => {
  const projectRoot = await tempProject();
  await writeSplitCorpus(projectRoot, await loadFixtureRecords());
  const { records } = await readMemoryCorpus(projectRoot);

  const searchOptions = { includeCandidates: true, includeHistorical: true, limit: 10 };
  const indexedSearch = await searchMemoryRecordsWithIndex(projectRoot, records, 'wallet qualification', searchOptions);
  const memorySearch = searchMemoryRecords(records, 'wallet qualification', searchOptions);
  // The fused search puts a head before the record it superseded (Phase 36);
  // the in-memory ranking is relevance alone. Same records, head moved first.
  assert.deepEqual([...indexedSearch.map((record) => record.id)].sort(), memorySearch.map((record) => record.id).sort());
  const indexedIds = indexedSearch.map((record) => record.id);
  assert.ok(indexedIds.indexOf('mem_research_0007') < indexedIds.indexOf('mem_research_0001'));
  const currentOptions = { includeCandidates: true, limit: 10 };
  const currentIndexed = (await searchMemoryRecordsWithIndex(projectRoot, records, 'wallet qualification', currentOptions)).map((record) => record.id);
  const currentMemory = searchMemoryRecords(records, 'wallet qualification', currentOptions).map((record) => record.id);
  assert.deepEqual([...currentIndexed].sort(), [...currentMemory].sort());
  // `mem_research_0009` is an open_question candidate and currency-rank steps it below accepted/retired records.
  assert.deepEqual(currentIndexed.filter((id) => id !== 'mem_research_0009'), currentMemory.filter((id) => id !== 'mem_research_0009'));
  assert.ok(currentIndexed.indexOf('mem_research_0005') < currentIndexed.indexOf('mem_research_0009'));

  const toolOptions = { includeCandidates: true, limit: 5 };
  const indexedTools = await findToolRecordsWithIndex(projectRoot, records, 'legacy wallet', toolOptions);
  const memoryTools = findToolRecords(records, 'legacy wallet', toolOptions);
  assert.deepEqual(
    {
      current: indexedTools.current.map((record) => record.id),
      candidates: indexedTools.candidates.map((record) => record.id),
      retiredWarnings: indexedTools.retiredWarnings.map((record) => record.id),
    },
    {
      current: memoryTools.current.map((record) => record.id),
      candidates: memoryTools.candidates.map((record) => record.id),
      retiredWarnings: memoryTools.retiredWarnings.map((record) => record.id),
    },
  );
});
