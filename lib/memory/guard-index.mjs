// Guard index: `.mnema/cache/guard-index.json`.
//
// The pre-tool-use hook runs the guard before every Bash, Edit, and Write
// call. Loading the whole validated corpus for it meant that after any store
// write (a stage, an attempt, a Stop capture, a freshness check) the next tool
// call re-validated, re-annotated, and re-searched for disputes across every
// record: about 2.4 s on a 20k-record store, against 0.15 s warm.
//
// The guard only ever reads a small slice of memory: records of the types it
// can act on (guard.mjs RECORD_RULE_BY_TYPE plus retirable scripts and
// workflows) that are accepted and current, retired, or candidates. This
// module builds that slice from the raw store, validates only those records
// and the freshness events that cite them, applies the read-time labels the
// guard shows (possibly stale, pending correction, disputed) computed within
// the slice, and caches the result.
//
// The cache is keyed like the records snapshot (records-snapshot.mjs): the
// fingerprint (size, mtime, inode of events, inbox, freshness) and the code
// version. Anything wrong with the file means "absent", so the cache only ever
// costs one rebuild. MNEMA_RECORDS_SNAPSHOT=off disables it as well.
//
// Trade-offs, on purpose:
// - A malformed or invalid record the guard cannot use no longer fails the
//   guard; only parse errors and invalid guard-relevant records do.
// - Pending-correction and dispute labels are computed among guard-relevant
//   records only. They are display labels and never change an outcome.
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { annotateFreshness, foldFreshness } from './freshness-state.mjs';
import { annotateDisputes, annotatePendingCorrections } from './projections.mjs';
import { codeVersionOf, recordsSnapshotEnabled } from './records-snapshot.mjs';
import { hasNoSupersession, isStillValid } from './search.mjs';
import { memoryPaths, readJsonlFile, readMemoryCorpus } from './store.mjs';
import { validateFreshnessEvents, validateMemoryRecord } from './validate.mjs';
import { ledgerFingerprint } from './validated-snapshot.mjs';

export const GUARD_INDEX_FILE = 'guard-index.json';
const GUARD_INDEX_FORMAT = 1;
const GUARD_TYPES = new Set(['trap', 'failure', 'invariant', 'open_question', 'operator_action', 'script', 'workflow']);

const stats = { hits: 0, misses: 0, writes: 0, writeFailures: 0, lastWriteError: null };
export const guardIndexStats = () => ({ ...stats });

const indexPath = (root) => join(memoryPaths(root).cache, GUARD_INDEX_FILE);
const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// True when guard.mjs could ever use the record: a candidate of a guard type
// (reported as a note), or an accepted or retired one that is still current.
// Rejected, superseded, and expired records can never change a guard result.
export function isGuardRelevant(record) {
  if (record === null || typeof record !== 'object' || !GUARD_TYPES.has(record.type)) return false;
  if (record.status === 'candidate') return true;
  if (record.status !== 'accepted' && record.status !== 'retired') return false;
  return hasNoSupersession(record) && isStillValid(record);
}

function isClassifiable(record) {
  return record !== null && typeof record === 'object' && !Array.isArray(record)
    && typeof record.id === 'string' && typeof record.type === 'string' && typeof record.status === 'string';
}

function failure(diagnostics) {
  return { ok: false, diagnostics };
}

function duplicateIdIssues(records) {
  const seen = new Set();
  const issues = [];
  for (const record of records) {
    if (seen.has(record.id)) issues.push({ code: 'ledger.duplicate_id', path: `guard[${record.id}]`, message: 'duplicates another record id' });
    seen.add(record.id);
  }
  return issues;
}

// Possibly-stale labels from the freshness events that cite these records.
// Events about other records are neither validated nor folded.
async function withFreshness(root, records) {
  const ledger = records.filter((record) => record.status !== 'candidate');
  const ids = new Set(ledger.map((record) => record.id));
  const log = await readJsonlFile(memoryPaths(root).freshness);
  if (log.diagnostics.length > 0) return failure(log.diagnostics);
  const events = log.records.filter((event) => ids.has(event?.record_id));
  if (events.length === 0) return { ok: true, records };
  const issues = validateFreshnessEvents(events, ledger);
  if (issues.length > 0) return failure(issues);
  return { ok: true, records: annotateFreshness(records, foldFreshness(ledger, events)) };
}

// Builds the guard slice from the raw store, without the cache.
export async function buildGuardRecords(root, { recover = true } = {}) {
  const corpus = await readMemoryCorpus(root, { recover });
  if (corpus.diagnostics.length > 0) return failure(corpus.diagnostics);
  const records = corpus.records.filter(isGuardRelevant);
  // A line that cannot even be classified (not an object, or no string id,
  // type, or status) could be a guard record, so it fails the guard as it
  // did when the whole corpus was validated.
  const unclassified = corpus.records.filter((record) => !isClassifiable(record));
  const issues = [
    ...unclassified.flatMap((record, index) => validateMemoryRecord(record, { path: `unclassified[${index}]` })),
    ...records.flatMap((record) => validateMemoryRecord(record, { path: `guard[${record.id}]` })),
    ...duplicateIdIssues(records),
  ];
  if (issues.length > 0) return failure(issues);
  const fresh = await withFreshness(root, records);
  if (!fresh.ok) return fresh;
  return { ok: true, records: annotateDisputes(annotatePendingCorrections(fresh.records)) };
}

// The cached records when the file matches `fingerprint` and this code, else null.
async function readIndex(root, fingerprint, codeVersion) {
  let text;
  try {
    text = await readFile(indexPath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A truncated or foreign file is "absent" by contract; the caller rebuilds
    // and rewrites it.
    return null;
  }
  const usable = parsed?.format === GUARD_INDEX_FORMAT
    && parsed.code_version === codeVersion
    && sameJson(parsed.fingerprint, fingerprint)
    && Array.isArray(parsed.records);
  return usable ? parsed.records : null;
}

async function writeIndex(root, fingerprint, codeVersion, records) {
  await mkdir(memoryPaths(root).cache, { recursive: true });
  const body = JSON.stringify({ format: GUARD_INDEX_FORMAT, fingerprint, code_version: codeVersion, records });
  await atomicWriteFile(indexPath(root), `${body}\n`, { fsync: false });
}

// The guard slice: `{ ok: true, records }` or a failure with diagnostics.
// The fingerprint is taken before anything is read; a rebuilt slice is written
// only if the store did not change while it was being built.
//
// recover: false (Codex user-scope hooks, which may run in untrusted
// projects) neither reads nor writes the cache: like loadValidatedCorpus it
// builds from the store on every call, so a pending journal is refused each
// time and no cached file from the project is trusted.
export async function loadGuardRecords(root, { recover = true } = {}) {
  if (!recover) return buildGuardRecords(root, { recover });
  if (!recordsSnapshotEnabled()) return buildGuardRecords(root);
  const fingerprint = await ledgerFingerprint(root);
  const codeVersion = await codeVersionOf();
  const cached = await readIndex(root, fingerprint, codeVersion);
  if (cached !== null) {
    stats.hits += 1;
    return { ok: true, records: cached };
  }
  stats.misses += 1;
  const built = await buildGuardRecords(root);
  if (!built.ok) {
    await rm(indexPath(root), { force: true });
    return built;
  }
  if (sameJson(await ledgerFingerprint(root), fingerprint)) {
    try {
      await writeIndex(root, fingerprint, codeVersion, built.records);
      stats.writes += 1;
    } catch (error) {
      // A disposable cache: a failed write costs one rebuild next time. It is
      // counted for diagnosis (guardIndexStats) instead of failing the guard.
      stats.writeFailures += 1;
      stats.lastWriteError = `${error.code ?? 'error'}: ${String(error.message).split('\n')[0]}`.slice(0, 200);
    }
  }
  return built;
}
