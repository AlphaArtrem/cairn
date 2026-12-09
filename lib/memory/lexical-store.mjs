// Persistent lexical document store: a disposable cache of tokenized documents
// (Phase 42.7). Tokenizing ~6,000 records dominates a cold `mnema search`
// (about 40% of its CPU), so a document's token sequences are kept on disk as
// integer ids into one shared vocabulary, keyed by a hash of the document's
// text. A changed text is a new key; a stale row is simply never asked for.
//
// One file, <cache>/lexical-store.bin, so a single atomic rename replaces it
// and an index and a data file can never disagree. Little-endian:
//
//   "AWLX"      4-byte magic
//   u32         format version (1)
//   u32         J, byte length of the JSON header
//   JSON        UTF-8 header, J bytes:
//               { schema, version, fields, vocab: [token, ...] (index = id),
//                 rows: { <key>: [offset, len_0 .. len_{fields-1}, rangesOffset, rangesCount] } }
//   padding     zero bytes up to a 4-byte boundary
//   Int32 data  per row, at `offset` (Int32 units into this section): the
//               `fields` token-id sequences back to back (lengths len_i), then
//               at `rangesOffset` (= offset + sum of len_i) `rangesCount`
//               integers (the caller's range list).
//
// `version` is the caller's opaque string (the next slice passes a hash of
// lexical.mjs), `fields` the sequences per document. A store that differs in
// either, or is corrupt, reads as empty plus one note; the cache is disposable
// so nothing here throws for file content. Parsed files are memoized per
// process by path + mtime + size; each open still gets its own session.
//
// Big-endian hosts never read or write the store (Int32 views would disagree
// with the little-endian file).
import { endianness } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { memoryPaths } from './store.mjs';
import { withCacheLock } from './write-layer.mjs';

export const LEXICAL_STORE_SCHEMA = 'project-memory.lexical-store.v1';
const MAGIC = 'AWLX';
const FORMAT_VERSION = 1;
const PREFIX_BYTES = 12;
const LOCK_NAME = 'lexical-store';
const DEFAULT_MAX_ROWS = 50_000;
// Stale rows (no record has the text any more) are only worth a rewrite once
// there are this many; below it a small store would be pruned on every edit.
const MIN_STALE_ROWS = 1_000;

const stats = { reads: 0, parses: 0, writes: 0 };
export const lexicalStoreStats = () => ({ ...stats });

const memo = new Map();

export const lexicalStoreKey = (text) => createHash('sha1').update(text).digest('base64url');
export const lexicalStorePath = (root) => join(memoryPaths(root).cache, 'lexical-store.bin');

// Thrown inside decoding for a file that is unreadable on its own terms.
class CorruptStore extends Error {}
// A well-formed file made for a different version or sequence count.
class ForeignStore extends Error {}

const emptyParsed = () => ({ vocab: [], rows: new Map(), data: new Int32Array(0), fields: 0 });
const signatureOf = (info) => (info ? `${info.mtimeMs}:${info.size}` : 'missing');

async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// ---- decode ---------------------------------------------------------------

function parseHeader(buffer) {
  if (buffer.length < PREFIX_BYTES || buffer.toString('latin1', 0, 4) !== MAGIC) throw new CorruptStore('bad file header');
  if (buffer.readUInt32LE(4) !== FORMAT_VERSION) throw new ForeignStore('format');
  const jsonLength = buffer.readUInt32LE(8);
  const jsonEnd = PREFIX_BYTES + jsonLength;
  if (jsonEnd > buffer.length) throw new CorruptStore('header runs past the end of the file');
  try {
    return { header: JSON.parse(buffer.toString('utf8', PREFIX_BYTES, jsonEnd)), dataStart: jsonEnd + ((4 - (jsonEnd % 4)) % 4) };
  } catch (error) {
    throw new CorruptStore(`header is not valid JSON (${error.message})`);
  }
}

// Checks one row's numbers against the data length; returns it as numbers.
function checkRow(row, fields, dataLength) {
  if (!Array.isArray(row) || row.length !== fields + 3 || !row.every((value) => Number.isInteger(value) && value >= 0)) throw new CorruptStore('a row is malformed');
  const offset = row[0];
  const sequencesEnd = offset + row.slice(1, 1 + fields).reduce((sum, length) => sum + length, 0);
  const [rangesOffset, rangesCount] = row.slice(1 + fields);
  if (rangesOffset !== sequencesEnd || rangesOffset + rangesCount > dataLength) throw new CorruptStore('a row points past the data');
  return row;
}

// Decodes file bytes into { vocab, rows: Map, data: Int32Array, fields }.
// Throws CorruptStore / ForeignStore; the caller turns those into notes.
function decode(buffer, { version, fields }) {
  const { header, dataStart } = parseHeader(buffer);
  if (header?.schema !== LEXICAL_STORE_SCHEMA || header.version !== version || header.fields !== fields) throw new ForeignStore('version');
  const { vocab, rows } = header;
  if (!Array.isArray(vocab) || !vocab.every((token) => typeof token === 'string') || rows === null || typeof rows !== 'object' || Array.isArray(rows)) throw new CorruptStore('header fields are malformed');
  const dataBytes = buffer.length - dataStart;
  if (dataBytes < 0 || dataBytes % 4 !== 0) throw new CorruptStore('data section is cut off');
  // A fresh, aligned copy: the file buffer may sit at any byte offset.
  const copy = new ArrayBuffer(dataBytes);
  new Uint8Array(copy).set(buffer.subarray(dataStart));
  const data = new Int32Array(copy);
  const checked = new Map();
  for (const [key, row] of Object.entries(rows)) checked.set(key, checkRow(row, fields, data.length));
  return { vocab, rows: checked, data, fields };
}

// ---- encode ---------------------------------------------------------------

// Builds the file bytes from `docs`, an iterable of [key, { sequences: string[][], ranges }].
// The vocabulary is built from exactly these documents, so dropped rows leave
// no dead tokens behind.
function encode(docs, { version, fields }) {
  const vocab = [];
  const ids = new Map();
  const intern = (token) => {
    let id = ids.get(token);
    if (id === undefined) {
      id = vocab.length;
      vocab.push(token);
      ids.set(token, id);
    }
    return id;
  };
  const rows = {};
  const values = [];
  for (const [key, { sequences, ranges }] of docs) {
    const row = [values.length];
    for (const sequence of sequences) {
      row.push(sequence.length);
      for (const token of sequence) values.push(intern(token));
    }
    row.push(values.length, ranges.length);
    for (const value of ranges) values.push(value);
    rows[key] = row;
  }
  const json = Buffer.from(JSON.stringify({ schema: LEXICAL_STORE_SCHEMA, version, fields, vocab, rows }), 'utf8');
  const prefix = Buffer.alloc(PREFIX_BYTES + json.length + ((4 - ((PREFIX_BYTES + json.length) % 4)) % 4));
  prefix.write(MAGIC, 0, 'latin1');
  prefix.writeUInt32LE(FORMAT_VERSION, 4);
  prefix.writeUInt32LE(json.length, 8);
  json.copy(prefix, PREFIX_BYTES);
  const data = Buffer.from(Int32Array.from(values).buffer);
  return Buffer.concat([prefix, data]);
}

// ---- read -----------------------------------------------------------------

// Returns { parsed, signature }; pushes at most one note when the store is
// unusable. Only unexpected I/O errors propagate.
async function readParsed(path, options, notes) {
  const info = await statOrNull(path);
  const signature = signatureOf(info);
  if (!info) return { parsed: emptyParsed(), signature };
  const memoKey = `${options.version}|${options.fields}`;
  const hit = memo.get(path);
  if (hit?.signature === signature && hit.memoKey === memoKey) return { parsed: hit.parsed, signature };
  try {
    stats.reads += 1;
    const buffer = await readFile(path);
    stats.parses += 1;
    const parsed = decode(buffer, options);
    memo.set(path, { signature, memoKey, parsed });
    return { parsed, signature };
  } catch (error) {
    if (error instanceof ForeignStore) notes.push('lexical store built by another version; rebuilding');
    else if (error instanceof CorruptStore) notes.push(`lexical store is corrupt (${error.message}); rebuilding`);
    else if (error.code === 'ENOENT') return { parsed: emptyParsed(), signature: 'missing' };
    else throw error;
    return { parsed: emptyParsed(), signature };
  }
}

// ---- session --------------------------------------------------------------

class LexicalStore {
  #root;
  #path;
  #options;
  #parsed;
  #signature;
  #disabled;
  #baseIds = null;
  #extraVocab = [];
  #extraIds = new Map();
  #added = new Map();
  #used = new Set();

  constructor(root, options, parsed, signature, disabled) {
    this.#root = root;
    this.#path = lexicalStorePath(root);
    this.#options = options;
    this.#parsed = parsed;
    this.#signature = signature;
    this.#disabled = disabled;
  }

  get size() {
    return this.#parsed.rows.size + this.#added.size;
  }

  // More unused rows than used ones, and at least MIN_STALE_ROWS of them.
  get pruneDue() {
    return this.size - this.#used.size > Math.max(MIN_STALE_ROWS, this.#used.size);
  }

  get dirty() {
    return this.#added.size > 0;
  }

  get vocabSize() {
    return this.#parsed.vocab.length + this.#extraVocab.length;
  }

  token(id) {
    const base = this.#parsed.vocab.length;
    return id < base ? this.#parsed.vocab[id] : this.#extraVocab[id - base];
  }

  // The token -> id map of the loaded vocabulary, built on first use only
  // (a search that finds every document never needs it).
  #baseIdMap() {
    if (!this.#baseIds) this.#baseIds = new Map(this.#parsed.vocab.map((token, id) => [token, id]));
    return this.#baseIds;
  }

  tokenId(token) {
    return this.#baseIdMap().get(token) ?? this.#extraIds.get(token);
  }

  #intern(token) {
    let id = this.tokenId(token);
    if (id === undefined) {
      id = this.#parsed.vocab.length + this.#extraVocab.length;
      this.#extraVocab.push(token);
      this.#extraIds.set(token, id);
    }
    return id;
  }

  lookup(key) {
    const added = this.#added.get(key);
    if (added) {
      this.#used.add(key);
      return added;
    }
    const row = this.#parsed.rows.get(key);
    if (!row) return undefined;
    this.#used.add(key);
    const { data, fields } = this.#parsed;
    const sequences = [];
    let start = row[0];
    for (let field = 0; field < fields; field += 1) {
      sequences.push(data.subarray(start, start + row[1 + field]));
      start += row[1 + field];
    }
    return { sequences, ranges: data.subarray(row[1 + fields], row[1 + fields] + row[2 + fields]) };
  }

  add(key, sequences, ranges) {
    this.#used.add(key);
    if (this.#disabled || this.#added.has(key) || this.#parsed.rows.has(key)) return;
    this.#added.set(key, { sequences: sequences.map((tokens) => Int32Array.from(tokens, (token) => this.#intern(token))), ranges: Int32Array.from(ranges) });
  }

  // Rows to write, as [key, { sequences: string[][], ranges }] with tokens
  // spelled out so encode() can number them afresh.
  #keptDocs(maxRows) {
    const keys = [...this.#parsed.rows.keys(), ...this.#added.keys()];
    const kept = keys.length > maxRows || this.pruneDue ? keys.filter((key) => this.#used.has(key)) : keys;
    return kept.map((key) => {
      const { sequences, ranges } = this.lookup(key);
      return [key, { sequences: sequences.map((ids) => Array.from(ids, (id) => this.token(id))), ranges }];
    });
  }

  // Writes the store under the cache lock; never throws.
  //
  // If the file changed since this session opened it, another process wrote:
  // skip rather than merge. Merging means re-reading and re-parsing under the
  // lock for little gain; the next search rebuilds whatever is missing, and
  // every writer's rows are valid (keys hash their text), so no data is lost,
  // only some work repeats.
  //
  // Only rows used this session survive when the store passes `maxRows` or
  // when `pruneDue` (unused rows outnumber used ones, at least 1,000), so the
  // file follows the live corpus instead of growing with every edit. Pruning
  // cannot ping-pong: after it every row is used, so the next prune needs the
  // unused rows to outgrow the used ones again. The vocabulary is rebuilt from
  // the kept rows so dropped rows leave no dead tokens.
  async persist({ maxRows = DEFAULT_MAX_ROWS, lockWaitMs } = {}) {
    if (this.#disabled) return { written: false, rows: 0, reason: 'big-endian host' };
    if (!this.dirty) return { written: false, rows: 0, reason: 'clean' };
    try {
      await mkdir(memoryPaths(this.#root).cache, { recursive: true });
      return await withCacheLock(this.#root, LOCK_NAME, () => this.#writeLocked(maxRows), {
        ...(lockWaitMs === undefined ? {} : { waitMs: lockWaitMs }),
        onBusy: () => ({ written: false, rows: 0, reason: 'busy' }),
      });
    } catch (error) {
      return { written: false, rows: 0, reason: `write failed: ${error.message}` };
    }
  }

  async #writeLocked(maxRows) {
    if (signatureOf(await statOrNull(this.#path)) !== this.#signature) return { written: false, rows: 0, reason: 'changed' };
    const docs = this.#keptDocs(maxRows);
    await atomicWriteFile(this.#path, encode(docs, this.#options), { fsync: false });
    stats.writes += 1;
    return { written: true, rows: docs.length };
  }
}

export async function openLexicalStore(root, { version, fields, notes = [] }) {
  const options = { version, fields };
  if (endianness() !== 'LE') {
    notes.push('lexical store is unavailable on a big-endian host');
    return new LexicalStore(root, options, emptyParsed(), 'missing', true);
  }
  const { parsed, signature } = await readParsed(lexicalStorePath(root), options, notes);
  return new LexicalStore(root, options, { ...parsed, fields }, signature, false);
}
