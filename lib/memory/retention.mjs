// Retention: keeps the store from growing without bound. Three jobs, each
// safe to run at any time and run together by upkeep at most once a day
// (upkeep.mjs `retention` step):
//
//   archiveInactive   moves rejected and superseded records that have been
//                     inactive for a while out of events.jsonl into the cold
//                     archive `events.archive.jsonl` (append), with their
//                     freshness rows dropped
//   compactFreshness  rewrites freshness.jsonl to the rows that decide each
//                     record's folded state (freshness-state.mjs)
//   pruneCaches       removes old backup directories and embedding caches of
//                     providers no longer in use
//
// Data rewrites hold memory.lock and go through the journal (journal.mjs), so
// a crash at any point either rolls forward or back on the next lock; lines
// that stay are kept byte-for-byte. Hot loads never read the archive; archived
// ids still count as known (store.mjs readArchivedIds) and `findArchived`
// returns an archived record by id.
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { inactiveSince } from './compaction.mjs';
import { compactFreshnessEvents } from './freshness-state.mjs';
import { commitJournaled } from './journal.mjs';
import { parseJsonl } from './jsonl.mjs';
import { loadPolicy } from './policy.mjs';
import { normalizeRetrievalConfig } from './retrieval-adapters/config.mjs';
import { readAutoResolution } from './retrieval-adapters/embeddings.mjs';
import { ARCHIVE_FILENAME, archiveLineId, foldSupersession, memoryPaths, readArchivedIds } from './store.mjs';
import { validateMemoryRecords } from './validate.mjs';
import { withCacheLock, withMemoryLock } from './write-layer.mjs';

export { ARCHIVE_FILENAME, readArchivedIds };

const DAY_MS = 86_400_000;
export const RETENTION_DEFAULTS = Object.freeze({ archiveAfterDays: 30, cacheKeepDays: 14, intervalHours: 24 });
export const RETENTION_RECORD_FILENAME = 'retention-last.json';
const RETENTION_RECORD_SCHEMA = 'mnema.retention-run.v1';

// Backup directory prefixes under cache/. Only migrate-backup- is written by
// this code (migrate.mjs), so only it is pruned automatically; the others are
// hand- or session-made copies nobody agreed to delete, reported as
// `manual_candidates` instead.
export const AUTO_PRUNE_PREFIXES = Object.freeze(['migrate-backup-']);
export const BACKUP_PREFIXES = Object.freeze(['migrate-backup-', 'pre-switch-', 'pre-upgrade-', 'fastpath-sim-']);
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const EMBEDDING_FILE = /^([a-z0-9_-]+)\.(vec|idx\.json)$/;

async function readTextOrEmpty(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// Non-empty lines; parseJsonl skips the same blank lines, so index i of this
// array is the line record i was parsed from.
function nonEmptyLines(text) {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '');
}

function joinLines(lines) {
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

// ---------------------------------------------------------------------------
// Cold archive

function links(record) {
  return [...(record?.supersedes ?? []), ...(record?.superseded_by ?? [])];
}

// Ids to archive: rejected and superseded ledger records inactive since before
// `cutoff` (epoch ms). Retired records stay: they drive retired-script
// warnings. A record that any record staying hot (ledger or inbox) links to
// stays too, repeated until nothing changes, so the hot ledger never holds a
// link to an archived id and every existing validator passes unchanged.
// `ledger` must be folded (foldSupersession).
export function planArchive(ledger, inbox, { cutoff }) {
  const archive = new Set();
  for (const record of ledger) {
    if (record.status !== 'rejected' && record.status !== 'superseded') continue;
    const since = Date.parse(inactiveSince(record) ?? '');
    if (Number.isFinite(since) && since <= cutoff) archive.add(record.id);
  }
  const all = [...ledger, ...inbox];
  let changed = archive.size > 0;
  while (changed) {
    changed = false;
    for (const record of all) {
      if (archive.has(record.id) && record.status !== 'candidate') continue;
      for (const id of links(record)) {
        if (archive.delete(id)) changed = true;
      }
    }
  }
  return archive;
}

// Moves inactive records to the cold archive. Options: olderThanDays (30),
// now, dryRun (plan only). Returns { ok, archived: [ids], freshness_dropped,
// bytes_before, bytes_after } or { ok: false, diagnostics } (nothing written).
export async function archiveInactive(root, { olderThanDays = RETENTION_DEFAULTS.archiveAfterDays, now = new Date(), dryRun = false } = {}) {
  const paths = memoryPaths(root);
  return withMemoryLock(root, async () => {
    const [ledgerText, inboxText, logText] = await Promise.all([paths.events, paths.inbox, paths.freshness].map(readTextOrEmpty));
    const parsedLedger = parseJsonl(ledgerText, { source: 'events.jsonl' });
    const inbox = parseJsonl(inboxText, { source: 'inbox.jsonl' });
    const log = parseJsonl(logText, { source: 'freshness.jsonl' });
    const readIssues = [...parsedLedger.diagnostics, ...inbox.diagnostics, ...log.diagnostics];
    if (readIssues.length > 0) return failure(readIssues);

    const ledger = foldSupersession(parsedLedger.records);
    const archive = planArchive(ledger, inbox.records, { cutoff: now.getTime() - olderThanDays * DAY_MS });
    const base = { ok: true, archived: [...archive], freshness_dropped: 0, bytes_before: Buffer.byteLength(ledgerText), bytes_after: Buffer.byteLength(ledgerText) };
    if (archive.size === 0) return base;

    const lines = nonEmptyLines(ledgerText);
    const hotLines = lines.filter((_line, index) => !archive.has(ledger[index].id));
    const coldLines = lines.filter((_line, index) => archive.has(ledger[index].id));
    const hotRecords = ledger.filter((record) => !archive.has(record.id));
    // Safety net: the hot ledger must validate on its own before anything moves.
    const issues = validateMemoryRecords(hotRecords);
    if (issues.length > 0) return failure(issues);

    const logLines = nonEmptyLines(logText);
    const keptLog = logLines.filter((_line, index) => !archive.has(log.records[index]?.record_id));
    const result = { ...base, freshness_dropped: logLines.length - keptLog.length, bytes_after: Buffer.byteLength(joinLines(hotLines)) };
    if (dryRun) return result;

    const archiveText = await readTextOrEmpty(paths.archive);
    const separator = archiveText === '' || archiveText.endsWith('\n') ? '' : '\n';
    // Archive first: a crash after it rolls forward (journal.mjs), so a record
    // is never only in the journal.
    const steps = [
      { path: paths.archive, append: `${separator}${joinLines(coldLines)}` },
      { path: paths.events, contents: joinLines(hotLines) },
    ];
    if (keptLog.length !== logLines.length) steps.push({ path: paths.freshness, contents: joinLines(keptLog) });
    await commitJournaled(paths.cache, 'retention-archive', steps);
    return result;
  }, { purpose: 'retention archive' });
}

// The archived record with `id`, or null. Reads the archive line by line and
// parses only the matching line.
export async function findArchived(root, id) {
  const text = await readTextOrEmpty(memoryPaths(root).archive);
  for (const line of text.split('\n')) {
    if (line.trim() === '' || archiveLineId(line) !== id) continue;
    return JSON.parse(line);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Freshness compaction

// Rewrites freshness.jsonl to the rows that decide the folded state (see
// compactFreshnessEvents) and drops rows for records not in the ledger. The
// folded state of every record is the same before and after. Options: dryRun.
// Returns { ok, before, after, bytes_before, bytes_after }.
export async function compactFreshness(root, { dryRun = false } = {}) {
  const paths = memoryPaths(root);
  return withMemoryLock(root, async () => {
    const [ledgerText, logText] = await Promise.all([readTextOrEmpty(paths.events), readTextOrEmpty(paths.freshness)]);
    const ledger = parseJsonl(ledgerText, { source: 'events.jsonl' });
    const log = parseJsonl(logText, { source: 'freshness.jsonl' });
    const readIssues = [...ledger.diagnostics, ...log.diagnostics];
    if (readIssues.length > 0) return failure(readIssues);

    const kept = new Set(compactFreshnessEvents(log.records, new Set(ledger.records.map((record) => record.id))));
    const lines = nonEmptyLines(logText);
    const keptLines = lines.filter((_line, index) => kept.has(log.records[index]));
    const contents = joinLines(keptLines);
    const result = { ok: true, before: lines.length, after: keptLines.length, bytes_before: Buffer.byteLength(logText), bytes_after: Buffer.byteLength(contents) };
    if (dryRun || keptLines.length === lines.length) return result;
    await commitJournaled(paths.cache, 'retention-freshness', [{ path: paths.freshness, contents }]);
    return result;
  }, { purpose: 'freshness compaction' });
}

// ---------------------------------------------------------------------------
// Cache pruning

// When a backup was taken, from its name (copies do not keep mtimes), or null.
export function backupStamp(name, prefix) {
  const rest = name.slice(prefix.length);
  let match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)(?:-(\d{3}))?Z$/.exec(rest);
  if (!match) match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(rest);
  if (!match) match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(rest);
  if (!match) return null;
  const [year, month, day, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map((value) => Number(value ?? 0));
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  return Number.isFinite(time) ? time : null;
}

// Bytes under `path`, without following symlinks.
async function treeBytes(path) {
  const info = await lstat(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await readdir(path)) total += await treeBytes(join(path, name));
  return total;
}

// Real directories (not symlinks) directly under cache/ whose name starts
// with a known backup prefix, with their time and prefix.
async function listBackups(cache) {
  const found = [];
  for (const name of await readdir(cache)) {
    const prefix = BACKUP_PREFIXES.find((item) => name.startsWith(item));
    if (!prefix || !SAFE_NAME.test(name) || name.includes('..')) continue;
    const path = join(cache, name);
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    found.push({ name, path, prefix, at: backupStamp(name, prefix) ?? info.mtimeMs });
  }
  return found;
}

// Providers whose embedding caches are in use. `local` always is: `auto`
// falls back to it whenever its chosen provider is unreachable. Null when the
// policy cannot be read (then nothing is pruned).
async function providersInUse(root) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return null;
  const settings = normalizeRetrievalConfig(policy.policy.retrieval).adapters.embeddings;
  const inUse = new Set(['local']);
  if (!settings.enabled) return inUse;
  if (settings.provider !== 'auto') inUse.add(settings.provider);
  else {
    const recorded = await readAutoResolution(root);
    if (recorded?.provider) inUse.add(recorded.provider);
  }
  return inUse;
}

async function removePath(path, { dryRun }) {
  const bytes = await treeBytes(path);
  // rm removes symlinks inside the tree, never their targets.
  if (!dryRun) await rm(path, { recursive: true, force: true });
  return bytes;
}

async function pruneEmbeddings(root, cache, { cutoff, dryRun }) {
  const dir = join(cache, 'embeddings');
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const inUse = await providersInUse(root);
  if (inUse === null) return [];
  const removed = [];
  for (const name of names) {
    const match = EMBEDDING_FILE.exec(name);
    if (!match || inUse.has(match[1])) continue;
    const path = join(dir, name);
    const info = await lstat(path);
    if (!info.isFile() || info.mtimeMs > cutoff) continue;
    removed.push({ name: `embeddings/${name}`, bytes: await removePath(path, { dryRun }) });
  }
  return removed;
}

// Removes migrate-backup directories older than keepDays (the newest stays
// when keepNewest) and embedding files of providers not in use that were not
// written for keepDays. Other known backup prefixes older than keepDays are
// only reported. Options: keepDays (14), keepNewest (true), now, dryRun.
// Returns { ok, removed: [{ name, bytes }], removed_bytes,
// manual_candidates: [{ name, bytes }] }.
export async function pruneCaches(root, { keepDays = RETENTION_DEFAULTS.cacheKeepDays, keepNewest = true, now = new Date(), dryRun = false } = {}) {
  const { cache } = memoryPaths(root);
  const cutoff = now.getTime() - keepDays * DAY_MS;
  const removed = [];
  const manual = [];
  let backups;
  try {
    backups = await listBackups(cache);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    backups = [];
  }
  for (const prefix of BACKUP_PREFIXES) {
    const group = backups.filter((item) => item.prefix === prefix).sort((left, right) => right.at - left.at);
    const automatic = AUTO_PRUNE_PREFIXES.includes(prefix);
    for (const [index, item] of group.entries()) {
      if (item.at > cutoff) continue;
      if (!automatic) {
        manual.push({ name: item.name, bytes: await treeBytes(item.path) });
        continue;
      }
      if (keepNewest && index === 0) continue;
      removed.push({ name: item.name, bytes: await removePath(item.path, { dryRun }) });
    }
  }
  // Under the embeddings cache lock, so a writer is never cut off; a busy
  // lock skips embeddings this time.
  const embeddings = await withCacheLock(root, 'embeddings', () => pruneEmbeddings(root, cache, { cutoff, dryRun }), { onBusy: () => [] });
  removed.push(...embeddings);
  return { ok: true, removed, removed_bytes: removed.reduce((sum, item) => sum + item.bytes, 0), manual_candidates: manual };
}

// ---------------------------------------------------------------------------
// Upkeep entry point

function recordPath(root) {
  return join(memoryPaths(root).cache, RETENTION_RECORD_FILENAME);
}

// True when retention has not run in the last 24 hours (or never ran).
export async function retentionIsDue(root, now = new Date()) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(recordPath(root), 'utf8'));
  } catch (error) {
    // Missing or unreadable: run (a corrupt stamp only means one extra run).
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return true;
    throw error;
  }
  const ranAt = Date.parse(parsed?.ran_at ?? '');
  return !Number.isFinite(ranAt) || now.getTime() - ranAt >= RETENTION_DEFAULTS.intervalHours * 3_600_000;
}

// Runs archive, freshness compaction and cache pruning, then stamps the run.
// Returns { ok, archived, freshness, caches } or the first failure.
export async function runRetention(root, { now = new Date(), dryRun = false } = {}) {
  const archive = await archiveInactive(root, { now, dryRun });
  if (!archive.ok) return archive;
  const freshness = await compactFreshness(root, { dryRun });
  if (!freshness.ok) return freshness;
  const caches = await pruneCaches(root, { now, dryRun });
  const result = { ok: true, archived: archive.archived.length, freshness_dropped: archive.freshness_dropped + freshness.before - freshness.after, ledger_bytes_saved: archive.bytes_before - archive.bytes_after, freshness_bytes_saved: freshness.bytes_before - freshness.bytes_after, removed_bytes: caches.removed_bytes, removed: caches.removed.map((item) => item.name), manual_candidates: caches.manual_candidates };
  if (!dryRun) {
    await atomicWriteFile(recordPath(root), `${JSON.stringify({ schema: RETENTION_RECORD_SCHEMA, ran_at: now.toISOString(), ...result, ok: undefined }, null, 2)}\n`);
  }
  return result;
}
