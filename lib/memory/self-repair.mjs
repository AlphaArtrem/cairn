// Self-repair for project memory, run by `validate`, `doctor`, and `upkeep`
// (and, for the first three items, by every write that takes the memory lock;
// see write-layer.mjs):
//
//   journal     an interrupted multi-file operation is rolled forward or back
//   tail        a truncated last JSONL line is quarantined and cut off
//   spool       spooled hook captures are drained into the inbox
//   lingering   an inbox candidate whose id is already in the ledger (its
//               review outcome landed, the inbox rewrite did not) is removed;
//               an exact duplicate inbox line is removed
//   orphan      temp and backup files a crashed writer left are deleted
//
// Nothing is silently discarded: removed inbox lines and truncated bytes are
// copied to `.mnema/cache/quarantine/` with a JSON report first. Every
// repair is appended to `.mnema/cache/recovery.jsonl`. Orphan temp files
// are only copies of data that was never committed, so they are deleted and
// reported, not quarantined.
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveStoreLayout } from './layout.mjs';
import { atomicWriteFile, TEMP_MARKER } from './atomic-file.mjs';
import { BACKUP_MARKER } from './journal.mjs';
import { parseJsonl } from './jsonl.mjs';
import {
  listQuarantine,
  logRecovery,
  projectWriteTarget,
  QUARANTINE_DIRNAME,
  quarantineData,
  SPOOL_DIRNAME,
  withWriteLock,
} from './write-layer.mjs';

export const REPAIR_LIMITS = Object.freeze({
  // Temp files outside the lock-guarded memory directory may belong to a
  // writer that is still running; they count as orphans only after this.
  orphanMinAgeMs: 60_000,
});

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Removes inbox lines whose id is already in the ledger, and exact duplicate
// inbox lines. The caller holds the memory lock.
async function removeLingeringCandidates(target) {
  const [ledgerText, inboxText] = await Promise.all([readTextOrNull(target.events), readTextOrNull(target.inbox)]);
  if (ledgerText === null || inboxText === null || inboxText === '') return [];
  const ledger = parseJsonl(ledgerText);
  if (ledger.diagnostics.length > 0) return [];
  const ledgerIds = new Set(ledger.records.map((record) => record?.id));

  const kept = [];
  const removed = [];
  const seenLines = new Set();
  const lingering = [];
  const duplicates = [];
  for (const line of inboxText.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let id = null;
    try {
      id = JSON.parse(line)?.id ?? null;
    } catch {
      // A malformed inbox line is left for validate to report.
      kept.push(line);
      continue;
    }
    if (id !== null && ledgerIds.has(id)) {
      lingering.push(id);
      removed.push(line);
    } else if (seenLines.has(line)) {
      duplicates.push(id);
      removed.push(line);
    } else {
      seenLines.add(line);
      kept.push(line);
    }
  }
  if (removed.length === 0) return [];

  const quarantine = await quarantineData(target.stateDir, target.inbox, `${removed.join('\n')}\n`, {
    reason: 'reviewed candidates lingering in the inbox (their outcome is in the ledger) or duplicate inbox lines',
    lingering,
    duplicates,
  });
  await atomicWriteFile(target.inbox, kept.length > 0 ? `${kept.join('\n')}\n` : '');
  return [{ kind: 'lingering', action: 'removed', ids: lingering, duplicates, quarantine }];
}

function isTempName(name) {
  return name.includes(TEMP_MARKER) || name.includes(BACKUP_MARKER) || name.endsWith('.tmp') || name.startsWith('.tmp-');
}

async function orphansIn(dir, { minAgeMs, now }) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  const found = [];
  for (const name of names.filter(isTempName)) {
    const path = join(dir, name);
    const info = await lstat(path).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info || !info.isFile()) continue;
    if (now - info.mtimeMs >= minAgeMs) found.push({ path, bytes: info.size });
  }
  return found;
}

// Deletes temp and backup files crashed writers left behind. In the memory
// directory (guarded by the lock the caller holds, after journal recovery)
// every temp file is an orphan; in the cache, projections, and spool only old
// ones are.
async function removeOrphanTemps(root, target, { minAgeMs = REPAIR_LIMITS.orphanMinAgeMs, now = Date.now() } = {}) {
  const at = (...parts) => join(root, ...parts);
  const layout = resolveStoreLayout(root);
  const memoryDir = at(...layout.dir);
  const groups = [
    [memoryDir, 0],
    [target.stateDir, minAgeMs],
    [join(target.stateDir, 'embeddings'), minAgeMs],
    [join(target.stateDir, SPOOL_DIRNAME), minAgeMs],
    [at(...layout.projections), minAgeMs],
  ];
  const removed = [];
  for (const [dir, age] of groups) {
    for (const orphan of await orphansIn(dir, { minAgeMs: age, now })) {
      await rm(orphan.path, { force: true });
      removed.push(orphan);
    }
  }
  if (removed.length === 0) return [];
  return [{ kind: 'orphan', action: 'removed', files: removed.map((item) => item.path), bytes: removed.reduce((sum, item) => sum + item.bytes, 0) }];
}

// Runs every repair on a project under the memory lock. Returns
// { repairs, quarantine: { dir, items } }. A project without .mnema has
// nothing to repair. `orphanMinAgeMs` is for tests.
export async function repairMemory(root, { orphanMinAgeMs } = {}) {
  const target = projectWriteTarget(root);
  const layout = resolveStoreLayout(root);
  try {
    await lstat(join(root, ...layout.dir));
  } catch (error) {
    if (error.code === 'ENOENT') return { repairs: [], quarantine: { dir: join(target.stateDir, QUARANTINE_DIRNAME), items: [] } };
    throw error;
  }
  const repairs = [];
  await withWriteLock(target, async () => {
    const found = [
      ...await removeLingeringCandidates(target),
      ...await removeOrphanTemps(root, target, orphanMinAgeMs === undefined ? {} : { minAgeMs: orphanMinAgeMs }),
    ];
    for (const entry of found) await logRecovery(target.stateDir, entry);
    repairs.push(...found);
  }, { purpose: 'self-repair', collect: repairs });
  return { repairs, quarantine: { dir: join(target.stateDir, QUARANTINE_DIRNAME), items: await listQuarantine(target.stateDir) } };
}

// One line per repair, for CLI text output.
export function describeRepair(entry) {
  if (entry.kind === 'journal') return `interrupted ${entry.op ?? 'unknown'} operation ${entry.action}${entry.notes?.length ? ` (${entry.notes.join('; ')})` : ''}`;
  if (entry.kind === 'tail') {
    return entry.action === 'quarantined'
      ? `truncated last line of ${entry.file} quarantined (${entry.bytes} byte(s)) to ${entry.quarantine}`
      : `missing final newline added to ${entry.file}`;
  }
  if (entry.kind === 'spool') {
    if (entry.action === 'drained') return `spooled capture ${entry.file} drained: ${entry.appended} appended, ${entry.skipped} already present, ${entry.refused} quarantined`;
    return `spool ${entry.action}: ${entry.reason}`;
  }
  if (entry.kind === 'lingering') return `removed ${entry.ids.length} reviewed candidate(s) lingering in the inbox and ${entry.duplicates.length} duplicate line(s); copies in ${entry.quarantine}`;
  if (entry.kind === 'orphan') return `removed ${entry.files.length} orphan temp file(s)`;
  return `${entry.kind} ${entry.action}`;
}
