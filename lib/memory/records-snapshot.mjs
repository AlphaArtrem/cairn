// Records snapshot: `.mnema/cache/corpus-records.bin` and `ledger-records.bin`.
//
// Even with a validated snapshot, every process re-read, re-parsed and
// re-annotated the whole JSONL store (about 0.25 s on a 12k-record store). This
// caches the FINAL annotated record array of each validated load, so an
// unchanged store costs one file read and a `v8.deserialize`.
//
// File layout: magic "AWRS" | u32 format | u32 header length | header JSON
// ({ fingerprint, code_version }) | v8.serialize(records).
//
// A file is used only when its fingerprint (size, mtime, inode of events,
// inbox, freshness, as validated-snapshot.mjs takes it) and its code version
// equal the current ones. The code version hashes every `.mjs` under
// scripts/lib/memory/, because annotations come from many modules. Anything
// wrong with a file (missing, truncated, foreign, undeserializable) means
// "absent": the cache only ever costs one full load. Each read deserializes
// afresh, so callers that mutate records never share objects.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { atomicWriteFile } from './atomic-file.mjs';
import { memoryPaths } from './store.mjs';
import { ledgerFingerprint } from './validated-snapshot.mjs';

export const RECORDS_SNAPSHOT_FILES = Object.freeze({
  corpus: 'corpus-records.bin',
  ledger: 'ledger-records.bin',
});
const MAGIC = Buffer.from('AWRS');
const FORMAT = 1;
const PREAMBLE_BYTES = MAGIC.length + 8;

const stats = { hits: 0, misses: 0, writes: 0, writeFailures: 0, lastWriteError: null };
export const recordsSnapshotStats = () => ({ ...stats });

// `off`/`0`/`false`/`no` disables reading and writing.
export const recordsSnapshotEnabled = () => !['off', '0', 'false', 'no'].includes(String(process.env.MNEMA_RECORDS_SNAPSHOT ?? '').trim().toLowerCase());

let codeVersion = null;
let codeVersionOverride = null;

// Test hook only: pretend the code version is `value` (null restores it).
export function setCodeVersionForTest(value) {
  codeVersionOverride = value;
}

async function sourceFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await sourceFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) found.push(path);
  }
  return found;
}

// Read once per process: sha256 over every `.mjs` source under this directory.
export async function codeVersionOf() {
  if (codeVersionOverride !== null) return codeVersionOverride;
  if (codeVersion === null) {
    const dir = dirname(fileURLToPath(import.meta.url));
    const files = (await sourceFiles(dir)).map((path) => relative(dir, path)).sort();
    const contents = await Promise.all(files.map((name) => readFile(join(dir, name))));
    const hash = createHash('sha256');
    files.forEach((name, index) => hash.update(name).update('\0').update(contents[index]));
    codeVersion = hash.digest('hex');
  }
  return codeVersion;
}

const snapshotPath = (root, kind) => join(memoryPaths(root).cache, RECORDS_SNAPSHOT_FILES[kind]);
const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// The stored records when the file matches `fingerprint` and this code, else null.
async function readRecords(root, kind, fingerprint) {
  let bytes;
  try {
    bytes = await readFile(snapshotPath(root, kind));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    if (bytes.length < PREAMBLE_BYTES || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) return null;
    if (bytes.readUInt32LE(MAGIC.length) !== FORMAT) return null;
    const headerEnd = PREAMBLE_BYTES + bytes.readUInt32LE(MAGIC.length + 4);
    if (headerEnd > bytes.length) return null;
    const header = JSON.parse(bytes.subarray(PREAMBLE_BYTES, headerEnd).toString('utf8'));
    if (!sameJson(header.fingerprint, fingerprint) || header.code_version !== await codeVersionOf()) return null;
    const records = deserialize(bytes.subarray(headerEnd));
    return Array.isArray(records) ? records : null;
  } catch {
    // Truncated or foreign content is "absent" by contract; the caller falls
    // back to the full load and rewrites the file.
    return null;
  }
}

async function writeRecords(root, kind, fingerprint, records) {
  const header = Buffer.from(JSON.stringify({ fingerprint, code_version: await codeVersionOf() }), 'utf8');
  const preamble = Buffer.alloc(PREAMBLE_BYTES);
  MAGIC.copy(preamble);
  preamble.writeUInt32LE(FORMAT, MAGIC.length);
  preamble.writeUInt32LE(header.length, MAGIC.length + 4);
  await mkdir(memoryPaths(root).cache, { recursive: true });
  await atomicWriteFile(snapshotPath(root, kind), Buffer.concat([preamble, header, serialize(records)]), { fsync: false });
}

export async function removeRecordsSnapshot(root, kind) {
  await rm(snapshotPath(root, kind), { force: true });
}

// Wraps a validated load (`load()` -> `{ ok, ... }`). The fingerprint is taken
// before anything is read; a stored file for it short-circuits the load, and a
// clean load writes the file only if the fingerprint is still the same.
export async function withRecordsSnapshot(root, kind, load) {
  if (!recordsSnapshotEnabled()) return load();
  const fingerprint = await ledgerFingerprint(root);
  const cached = await readRecords(root, kind, fingerprint);
  if (cached !== null) {
    stats.hits += 1;
    return { ok: true, records: cached };
  }
  stats.misses += 1;
  const result = await load();
  if (!result.ok) {
    await removeRecordsSnapshot(root, kind);
    return result;
  }
  if (JSON.stringify(await ledgerFingerprint(root)) === JSON.stringify(fingerprint)) {
    try {
      await writeRecords(root, kind, fingerprint, result.records);
      stats.writes += 1;
    } catch (error) {
      // The loaders have no channel for notes, and this file is a disposable
      // cache: a failed write only costs one full load next time. The failure
      // is counted and kept for diagnosis (recordsSnapshotStats) instead of
      // failing a load that succeeded.
      stats.writeFailures += 1;
      stats.lastWriteError = `${error.code ?? 'error'}: ${String(error.message).split('\n')[0]}`.slice(0, 200);
    }
  }
  return result;
}
