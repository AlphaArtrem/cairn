// Binary vector store behind the embeddings cache (embeddings.mjs).
//
// Per provider, two files in .mnema/cache/embeddings/:
//
//   <provider>.vec       16-byte header (magic "AWEV", version u32, dimension
//                        u32, generation u32), then little-endian rows of `dim`
//                        numbers each: IEEE 754 half precision in version 2
//                        (written today), Float32 in version 1 (still read; a
//                        compaction or `embeddings warm` converts it, and an
//                        append keeps a file's format, never mixing). Reads
//                        return Float32Arrays either way. Rows are only appended; a prune
//                        marks rows dead in the index, and a compaction rewrites
//                        the file with the live rows.
//   <provider>.idx.json  { schema, provider, dim, generation, rows, garbage,
//                          slots: { <entryKey>: <row> }, archive: { <chunkId>:
//                          <entryKey> } }. `rows` is the authoritative row
//                        count (bytes past it are a torn append and ignored),
//                        `garbage` counts dead rows.
//
// The index is written after the vector bytes, so a crash leaves either the old
// index (still valid, the extra bytes are truncated by the next append) or the
// new one. A compaction or reset gives both files a new `generation`; an index
// and a vector file that disagree on it are a corrupt store, read as empty (the
// cache is disposable).
//
// Writers hold the embeddings cache lock (the caller's job). Readers take no
// lock: the parsed store is memoized per process by path, mtime, and size of
// both files, so repeated reads in one run cost two stat calls.
import { randomInt } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { atomicWriteFile } from '../atomic-file.mjs';

export const CACHE_SCHEMA = 'project-memory.embeddings.v2';
export const STORE_SCHEMA = 'project-memory.embeddings-store.v1';
const MAGIC = 'AWEV';
const STORE_VERSION = 2;
const FLOAT32_VERSION = 1;
export const HEADER_BYTES = 16;
const FLOAT_BYTES = 4;
const HALF_BYTES = 2;
const bytesPerValue = (version) => (version === FLOAT32_VERSION ? FLOAT_BYTES : HALF_BYTES);

// IEEE 754 half precision (Float16Array is not in every supported Node).
const bitsView = new Uint32Array(1);
const floatView = new Float32Array(bitsView.buffer);

// Float -> 16 half-precision bits, round to nearest even; overflow is infinity,
// tiny values are subnormal halves or zero, NaN stays NaN.
export function floatToHalf(value) {
  floatView[0] = value;
  const bits = bitsView[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  const mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | (mantissa ? 0x7e00 : 0x7c00);
  const unbiased = exponent - 127 + 15;
  if (unbiased >= 31) return sign | 0x7c00;
  if (unbiased <= 0) {
    if (unbiased < -10) return sign;
    const full = mantissa | 0x800000;
    const shift = 14 - unbiased;
    let half = full >>> shift;
    const rest = full & ((1 << shift) - 1);
    const middle = 1 << (shift - 1);
    if (rest > middle || (rest === middle && (half & 1))) half += 1;
    return sign | half;
  }
  let half = (unbiased << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1))) half += 1;
  return sign | half;
}

// 16 half-precision bits -> number (exact).
export function halfToFloat(half) {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const mantissa = half & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa ? NaN : sign * Infinity;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

let halfTable = null;
const halfLookup = () => {
  if (!halfTable) halfTable = Float32Array.from({ length: 65536 }, (_, bits) => halfToFloat(bits));
  return halfTable;
};

export const storePaths = (base) => ({ vec: `${base}.vec`, idx: `${base}.idx.json`, json: `${base}.json` });

// Observable write counters, so a test can prove a run batched its writes.
const writeStats = { appends: 0, rewrites: 0 };
export const embeddingStoreWriteStats = () => ({ ...writeStats });

// Observable read counters: how many times a vector file was read and parsed
// (not served from the memo), so a test can prove two callers shared one read.
const readStats = { parses: 0 };
export const embeddingStoreReadStats = () => ({ ...readStats });

// path -> { signature, promise }. The promise is memoized while the read is
// still in flight, so a second caller arriving mid-read (the embeddings
// prefetch and the search itself, Phase 42.8) waits for it instead of reading
// and parsing the same file again.
const memo = new Map();

export async function binaryStoreExists(base) {
  return (await statOrNull(storePaths(base).idx)) !== null;
}

export const emptyStore = () => ({ vectors: new Map(), archive: new Map() });

// Thrown for a store that is unreadable on its own terms (not a missing file).
class CorruptStore extends Error {}

function encodeHeader(dim, generation) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write(MAGIC, 0, 'latin1');
  header.writeUInt32LE(STORE_VERSION, 4);
  header.writeUInt32LE(dim, 8);
  header.writeUInt32LE(generation, 12);
  return header;
}

// Validates the header and returns the file's row format version.
function checkHeader(buffer, dim, generation) {
  if (buffer.length < HEADER_BYTES || buffer.toString('latin1', 0, 4) !== MAGIC) throw new CorruptStore('bad vector file header');
  const version = buffer.readUInt32LE(4);
  if (version !== STORE_VERSION && version !== FLOAT32_VERSION) throw new CorruptStore('unknown vector file version');
  if (buffer.readUInt32LE(8) !== dim) throw new CorruptStore('vector file dimension does not match the index');
  if (buffer.readUInt32LE(12) !== generation) throw new CorruptStore('vector file and index are from different writes');
  return version;
}

// Encodes rows (arrays or typed arrays, all of length `dim`) in the row format
// of `version`, little-endian.
function encodeRows(rows, dim, version = STORE_VERSION) {
  const width = bytesPerValue(version);
  const out = Buffer.alloc(rows.length * dim * width);
  let offset = 0;
  for (const row of rows) {
    for (let index = 0; index < dim; index += 1) {
      if (version === FLOAT32_VERSION) out.writeFloatLE(row[index], offset);
      else out.writeUInt16LE(floatToHalf(row[index]), offset);
      offset += width;
    }
  }
  return out;
}

// A read-only Map of entry key -> Float32Array whose rows are decoded on first
// `get` and kept. The store usually holds far more rows than one search scores
// (the pilot: about 14,000 rows, 6,300 used), and decoding every row on read
// was most of the embeddings adapter's time (Phase 42.6). Callers must not
// mutate it; it offers the read side of a Map only.
class LazyVectors {
  #rows;
  #decode;
  #decoded = new Map();

  constructor(rows, decode) {
    this.#rows = rows;
    this.#decode = decode;
  }

  get size() {
    return this.#rows.size;
  }

  has(key) {
    return this.#rows.has(key);
  }

  get(key) {
    let vector = this.#decoded.get(key);
    if (vector === undefined) {
      const row = this.#rows.get(key);
      if (row === undefined) return undefined;
      vector = this.#decode(row);
      this.#decoded.set(key, vector);
    }
    return vector;
  }

  keys() {
    return this.#rows.keys();
  }

  *values() {
    for (const key of this.#rows.keys()) yield this.get(key);
  }

  *entries() {
    for (const key of this.#rows.keys()) yield [key, this.get(key)];
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  forEach(callback, thisArg) {
    for (const [key, vector] of this.entries()) callback.call(thisArg, vector, key, this);
  }
}

// The Float32Array of the row `row`, decoded from `buffer` (a fresh copy).
function decodeRow(buffer, version, row, dim) {
  const width = bytesPerValue(version);
  const start = HEADER_BYTES + row * dim * width;
  const out = new Float32Array(dim);
  if (version === FLOAT32_VERSION) {
    for (let index = 0; index < dim; index += 1) out[index] = buffer.readFloatLE(start + index * width);
  } else {
    const table = halfLookup();
    for (let index = 0; index < dim; index += 1) out[index] = table[buffer.readUInt16LE(start + index * width)];
  }
  return out;
}

function parseIndex(text, providerKey) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CorruptStore(`index is not valid JSON (${error.message})`);
  }
  if (parsed?.schema !== STORE_SCHEMA || parsed.provider !== providerKey) return null;
  const { dim, rows, generation, slots } = parsed;
  const counts = [dim, rows, generation, parsed.garbage];
  if (!counts.every((value) => Number.isInteger(value) && value >= 0) || dim === 0 || slots === null || typeof slots !== 'object' || Array.isArray(slots)) {
    throw new CorruptStore('index fields are malformed');
  }
  return parsed;
}

const archiveMap = (archive) => new Map(Object.entries(archive !== null && typeof archive === 'object' && !Array.isArray(archive) ? archive : {}).filter(([, key]) => typeof key === 'string'));

async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Reads the binary store. Returns { state, store }: 'missing' (no index file),
// 'invalid' (foreign provider or corrupt; a note says why, the store is empty),
// or 'ok'.
export async function readBinaryStore(base, providerKey, notes) {
  const paths = storePaths(base);
  const indexStat = await statOrNull(paths.idx);
  if (!indexStat) return { state: 'missing', store: emptyStore() };
  const vecStat = await statOrNull(paths.vec);
  if (!vecStat) {
    notes.push('embedding cache is corrupt (vector file is missing); recomputing');
    return { state: 'invalid', store: emptyStore() };
  }
  const signature = `${providerKey}|${indexStat.mtimeMs}:${indexStat.size}|${vecStat.mtimeMs}:${vecStat.size}`;
  let entry = memo.get(paths.idx);
  if (entry?.signature !== signature) {
    const created = { signature, promise: loadBinaryStore(paths, providerKey) };
    entry = created;
    memo.set(paths.idx, created);
    // Only a good store stays memoized; a failed or invalid read is retried
    // by the next caller, as before.
    created.promise.then(
      (result) => { if (result.state !== 'ok' && memo.get(paths.idx) === created) memo.delete(paths.idx); },
      () => { if (memo.get(paths.idx) === created) memo.delete(paths.idx); },
    );
  }
  // Notes belong to the read, not to the caller that happened to start it.
  const { notes: readNotes, ...result } = await entry.promise;
  notes.push(...readNotes);
  return result;
}

async function loadBinaryStore(paths, providerKey) {
  const notes = [];
  readStats.parses += 1;
  try {
    const index = parseIndex(await readFile(paths.idx, 'utf8'), providerKey);
    if (!index) {
      notes.push('embedding cache has a different format, provider, or model; recomputing');
      return { state: 'invalid', store: emptyStore(), notes };
    }
    const buffer = await readFile(paths.vec);
    const version = checkHeader(buffer, index.dim, index.generation);
    if (buffer.length < HEADER_BYTES + index.rows * index.dim * bytesPerValue(version)) throw new CorruptStore('vector file is shorter than the index says');
    const rows = new Map();
    for (const [key, row] of Object.entries(index.slots)) {
      if (!Number.isInteger(row) || row < 0 || row >= index.rows) throw new CorruptStore('index points past the vector file');
      rows.set(key, row);
    }
    const store = { vectors: new LazyVectors(rows, (row) => decodeRow(buffer, version, row, index.dim)), archive: archiveMap(index.archive) };
    return { state: 'ok', store, notes };
  } catch (error) {
    if (!(error instanceof CorruptStore)) throw error;
    notes.push(`embedding cache is corrupt (${error.message}); recomputing`);
    return { state: 'invalid', store: emptyStore(), notes };
  }
}

// The writable state of the store under the lock: the index and the vector
// file's bytes when both are valid for `providerKey`, else null (a missing,
// foreign, or corrupt store is replaced).
async function loadForWrite(paths, providerKey) {
  try {
    const text = await readFile(paths.idx, 'utf8');
    const index = parseIndex(text, providerKey);
    if (!index) return null;
    const handle = await open(paths.vec, 'r');
    try {
      const header = Buffer.alloc(HEADER_BYTES);
      await handle.read(header, 0, HEADER_BYTES, 0);
      const version = checkHeader(header, index.dim, index.generation);
      const { size } = await handle.stat();
      if (size < HEADER_BYTES + index.rows * index.dim * bytesPerValue(version)) throw new CorruptStore('vector file is shorter than the index says');
      index.version = version;
    } finally {
      await handle.close();
    }
    return index;
  } catch (error) {
    if (error instanceof CorruptStore || error.code === 'ENOENT') return null;
    throw error;
  }
}

const byKey = ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0);

async function writeIndex(paths, providerKey, state) {
  const { dim, generation, rows, garbage, slots, archive } = state;
  const body = {
    schema: STORE_SCHEMA,
    provider: providerKey,
    dim,
    generation,
    rows,
    garbage,
    slots: Object.fromEntries([...slots].sort(byKey)),
    ...(archive.size > 0 ? { archive: Object.fromEntries([...archive].sort(byKey)) } : {}),
  };
  await atomicWriteFile(paths.idx, `${JSON.stringify(body)}\n`, { fsync: false });
}

// Writes a whole new vector file (reset or compaction): `rowsByKey` is the live
// vectors in row order. Returns the slots for the new numbering.
async function rewriteStore(paths, providerKey, { dim, rowsByKey, archive }) {
  const generation = randomInt(1, 0xffffffff);
  const body = Buffer.concat([encodeHeader(dim, generation), encodeRows(rowsByKey.map(([, row]) => row), dim)]);
  await atomicWriteFile(paths.vec, body, { fsync: false });
  const slots = new Map(rowsByKey.map(([key], row) => [key, row]));
  await writeIndex(paths, providerKey, { dim, generation, rows: rowsByKey.length, garbage: 0, slots, archive });
  writeStats.rewrites += 1;
}

// Truncates the vector file to the index's row count (dropping a torn append)
// and appends `newRows`.
async function appendRows(paths, index, newRows) {
  const handle = await open(paths.vec, 'r+');
  try {
    const width = bytesPerValue(index.version);
    const end = HEADER_BYTES + index.rows * index.dim * width;
    await handle.truncate(end);
    await handle.write(encodeRows(newRows, index.dim, index.version), 0, newRows.length * index.dim * width, end);
  } finally {
    await handle.close();
  }
  writeStats.appends += 1;
}

// The live rows of an existing store as [key, Float32Array] in row order.
async function liveRows(paths, index) {
  const buffer = await readFile(paths.vec);
  return [...Object.entries(index.slots)]
    .sort(([, left], [, right]) => left - right)
    .map(([key, row]) => [key, decodeRow(buffer, index.version, row, index.dim)]);
}

// Merges `entries` (Map key -> vector) into the store under the lock the caller
// holds. Options:
//   archive   Map chunk id -> entry key replacing the archive map (default: keep)
//   keep      Set of entry keys; past `maxEntries` only these and the archive's
//             vectors survive
//   compact   compact even when garbage is under half the rows
// Returns { pruned, dropped }: archive vectors dropped because their chunk left
// the map, and entries refused for a different dimension.
export async function updateBinaryStore(base, providerKey, entries, { archive = null, keep = null, maxEntries = Infinity, compact = false } = {}) {
  const paths = storePaths(base);
  const existing = await loadForWrite(paths, providerKey);
  const slots = new Map(existing ? Object.entries(existing.slots) : []);
  const currentArchive = existing ? archiveMap(existing.archive) : new Map();
  const nextArchive = archive ?? currentArchive;
  const dim = existing?.dim ?? [...entries.values()].find((vector) => vector.length > 0)?.length ?? 0;

  // Entries of another dimension cannot share the file; they are recomputed.
  const usable = new Map([...entries].filter(([, vector]) => vector.length === dim && dim > 0));
  const dropped = entries.size - usable.size;

  const dead = new Set();
  let pruned = 0;
  if (archive) {
    const live = new Set(archive.values());
    for (const key of new Set(currentArchive.values())) {
      if (!live.has(key) && slots.has(key)) {
        dead.add(key);
        pruned += 1;
      }
    }
  }
  const added = new Map([...usable].filter(([key]) => !slots.has(key)));
  const archiveKeys = new Set(nextArchive.values());
  const total = slots.size - dead.size + added.size;
  if (keep && total > maxEntries) {
    const survives = (key) => keep.has(key) || archiveKeys.has(key);
    for (const key of slots.keys()) if (!dead.has(key) && !survives(key)) dead.add(key);
    for (const key of [...added.keys()]) if (!survives(key)) added.delete(key);
  }

  const archiveChanged = archive !== null && !(archive.size === currentArchive.size && [...archive].every(([id, key]) => currentArchive.get(id) === key));
  if (dim === 0) return { pruned, dropped };
  if (existing && dead.size === 0 && added.size === 0 && !archiveChanged && !compact) return { pruned, dropped };
  if (!existing && added.size === 0 && nextArchive.size === 0) return { pruned, dropped };

  // A new or replaced store starts from nothing; so does a compaction.
  const garbage = (existing?.garbage ?? 0) + dead.size;
  const rowsAfter = (existing?.rows ?? 0) + added.size;
  const mustRewrite = !existing || garbage * 2 > rowsAfter || (compact && garbage > 0);
  if (mustRewrite) {
    const kept = existing ? (await liveRows(paths, existing)).filter(([key]) => !dead.has(key)) : [];
    await rewriteStore(paths, providerKey, { dim, rowsByKey: [...kept, ...added], archive: nextArchive });
    return { pruned, dropped, converted: existing?.version === FLOAT32_VERSION ? kept.length + added.size : 0 };
  }
  for (const key of dead) slots.delete(key);
  let row = existing.rows;
  for (const key of added.keys()) {
    slots.set(key, row);
    row += 1;
  }
  if (added.size > 0) await appendRows(paths, existing, [...added.values()]);
  await writeIndex(paths, providerKey, { dim, generation: existing.generation, rows: row, garbage, slots, archive: nextArchive });
  return { pruned, dropped };
}

// Rewrites a Float32 (version 1) store as half precision under the lock the
// caller holds. Returns the vector count converted, 0 when there was nothing to
// convert (missing, foreign, corrupt, or already version 2).
export async function convertBinaryStore(base, providerKey) {
  const paths = storePaths(base);
  const existing = await loadForWrite(paths, providerKey);
  if (existing?.version !== FLOAT32_VERSION) return 0;
  const rowsByKey = await liveRows(paths, existing);
  await rewriteStore(paths, providerKey, { dim: existing.dim, rowsByKey, archive: archiveMap(existing.archive) });
  return rowsByKey.length;
}

// Writes a brand-new store from a Map key -> vector of one dimension (used by
// the JSON migration). Throws when the vectors are ragged or not numeric.
export async function createBinaryStore(base, providerKey, vectors, archive) {
  const rows = [...vectors].sort(byKey);
  const dim = rows[0]?.[1]?.length ?? 0;
  for (const [key, vector] of rows) {
    if (!Array.isArray(vector) || vector.length !== dim || !vector.every(Number.isFinite)) throw new Error(`vector ${key.slice(0, 8)} is not ${dim} numbers`);
  }
  if (rows.length === 0) throw new Error('no vectors to convert');
  await rewriteStore(storePaths(base), providerKey, { dim, rowsByKey: rows, archive });
}
