// A spooled candidate whose id is already in the cold archive must not come
// back into the inbox when the spool drains (retention moved it there).
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { drainSpool, projectWriteTarget, spoolInboxRecords } from '../lib/memory/write-layer.mjs';

test('draining the spool skips ids that live in events.archive.jsonl', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mnema-spool-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = projectWriteTarget(root);
  await mkdir(join(root, '.mnema'), { recursive: true });
  await writeFile(target.events, '');
  await writeFile(target.inbox, '');
  const archived = { id: 'mem_archived_0001', type: 'decision' };
  await writeFile(join(root, '.mnema', 'events.archive.jsonl'), `${JSON.stringify(archived)}\n`);
  await spoolInboxRecords(target, [archived]);

  const results = await drainSpool(target);

  assert.equal(results[0].skipped, 1, 'the archived id is counted as already known');
  assert.equal(results[0].appended, 0);
  assert.equal(await readFile(target.inbox, 'utf8'), '', 'nothing is appended to the inbox');
});
