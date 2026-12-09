// Validated snapshot: `.mnema/cache/validated-snapshot.json`.
//
// Validating the ledger, the freshness log, and the redaction scan, and finding
// disputed facts, cost every process hundreds of milliseconds on a large store
// even when nothing had changed since the last process. The snapshot records
// that a given state of the files already validated clean, and the dispute
// labels computed from it, so the next process still parses the JSONL (the
// records are needed) but skips the validation.
//
// A snapshot is trusted only when
//   - its VALIDATION_VERSION equals this process's (a hash of the source of
//     every module whose rules decide validity or disputes), and
//   - the fingerprint (size, mtime, inode of events, inbox, freshness) it was
//     written for equals the fingerprint taken BEFORE the files were read and
//     the one taken AFTER they were parsed, so a file written during the read
//     is never trusted.
// A snapshot is written only after a clean validation; a failed validation
// removes it. A corrupt or foreign file is ignored, never an error: the cache
// only ever costs one full validation.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from './atomic-file.mjs';
import { memoryPaths } from './store.mjs';

export const SNAPSHOT_FILENAME = 'validated-snapshot.json';
const SNAPSHOT_FORMAT = 1;

// Modules whose rules decide whether data is valid or which records are
// disputed. A change to any of them invalidates every snapshot.
const RULE_MODULES = Object.freeze([
  'validate.mjs',
  'redaction.mjs',
  'schema.mjs',
  'projections.mjs',
  'dispute-gate.mjs',
  'value-claims.mjs',
  'era.mjs',
  'since-currency.mjs',
  'change-log.mjs',
  'doc-placeholder.mjs',
  'freshness-state.mjs',
  'search.mjs',
  'evidence-verify.mjs',
  'validated-snapshot.mjs',
]);

const stats = { hits: 0, misses: 0 };
export const snapshotStats = () => ({ ...stats });

let validationVersion = null;

// Read once per process: the sha256 of the rule modules' source text.
export async function validationVersionOf() {
  if (validationVersion === null) {
    const dir = dirname(fileURLToPath(import.meta.url));
    const hash = createHash('sha256');
    for (const name of RULE_MODULES) {
      hash.update(name).update('\0').update(await readFile(join(dir, name)));
    }
    validationVersion = hash.digest('hex');
  }
  return validationVersion;
}

async function fileState(path) {
  try {
    const info = await stat(path);
    return { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// The state of every file the validated loads read. Missing file -> null.
export async function ledgerFingerprint(root) {
  const paths = memoryPaths(root);
  const [events, inbox, freshness] = await Promise.all([fileState(paths.events), fileState(paths.inbox), fileState(paths.freshness)]);
  return { events, inbox, freshness, validation_version: await validationVersionOf() };
}

const sameFingerprint = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function snapshotPath(root) {
  return join(memoryPaths(root).cache, SNAPSHOT_FILENAME);
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The stored snapshot, or null when it is missing, corrupt, or foreign.
export async function readSnapshot(root) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(snapshotPath(root), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!isObject(parsed) || parsed.format !== SNAPSHOT_FORMAT || !isObject(parsed.fingerprint) || !isObject(parsed.sections)) return null;
  if (parsed.fingerprint.validation_version !== await validationVersionOf()) return null;
  return parsed;
}

export async function writeSnapshot(root, payload) {
  await mkdir(memoryPaths(root).cache, { recursive: true });
  await atomicWriteFile(snapshotPath(root), `${JSON.stringify({ format: SNAPSHOT_FORMAT, ...payload })}\n`, { fsync: false });
}

export async function removeSnapshot(root) {
  await rm(snapshotPath(root), { force: true });
}

// One load's view of the snapshot. Open it BEFORE reading the files.
//   trusts(name)  after parsing the files the section covers: true when the
//                 snapshot holds `name` for exactly the fingerprint taken at
//                 open and the one taken now. Counts a hit or a miss.
//   section(name) the cached value of a trusted section.
//   remember(name, value) buffers a section computed by a full validation.
//   flush()       writes the buffered sections (only if the files are still
//                 the ones this load read).
//   discard()     a validation failed: remove the snapshot.
export async function openSnapshot(root) {
  const fingerprint = await ledgerFingerprint(root);
  const stored = await readSnapshot(root);
  const usable = stored !== null && sameFingerprint(stored.fingerprint, fingerprint) ? stored : null;
  const pending = {};
  let discarded = false;

  return {
    async trusts(name) {
      const trusted = usable !== null && !discarded && Object.hasOwn(usable.sections, name)
        && sameFingerprint(await ledgerFingerprint(root), fingerprint);
      stats[trusted ? 'hits' : 'misses'] += 1;
      return trusted;
    },
    section(name) {
      return usable.sections[name];
    },
    remember(name, value) {
      pending[name] = value;
    },
    async flush() {
      if (discarded || Object.keys(pending).length === 0) return false;
      if (!sameFingerprint(await ledgerFingerprint(root), fingerprint)) return false;
      try {
        await writeSnapshot(root, { fingerprint, sections: { ...(usable?.sections ?? {}), ...pending } });
        return true;
      } catch {
        // The snapshot is a cache: a failed write only costs one full
        // validation next time, so it is reported as "not written".
        return false;
      }
    },
    async discard() {
      discarded = true;
      await removeSnapshot(root);
    },
  };
}
