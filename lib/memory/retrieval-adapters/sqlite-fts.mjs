// Lexical retrieval adapter. Scores candidates with the deterministic lexical
// scorer (lexical.mjs) and, when the sqlite3 command is available, checks that
// the generated FTS5 index (indexer.mjs) reproduces the same top results.
//
// The index is an accelerator and a cross-check, never a different answer: if
// sqlite3 is missing, the rebuild or query fails, or the FTS5 ranking differs,
// the in-memory ranking is returned. Results therefore never depend on whether
// SQLite is installed. This adapter always runs and always has weight 1.
import { indexedMemoryRecordIds, rebuildMemoryIndex } from '../indexer.mjs';
import { LEXICAL_FIELD_COUNT, lexicalStoreKeyOf, lexicalVersion, prepareCorpus, rankLexical } from '../lexical.mjs';
import { openLexicalStore } from '../lexical-store.mjs';
import { LEXICAL_ADAPTER } from './config.mjs';

function isCurrent(record) {
  const superseded = Array.isArray(record.superseded_by) && record.superseded_by.length > 0;
  return !superseded && (record.valid_until === null || record.valid_until === undefined);
}

// MNEMA_LEXICAL_STORE=off|0|false|no keeps tokenizing in memory and never
// reads or writes cache/lexical-store.bin.
const storeEnabled = () => !['off', '0', 'false', 'no'].includes(String(process.env.MNEMA_LEXICAL_STORE ?? '').trim().toLowerCase());

function sameIds(left, right) {
  return left.length === right.length && left.every((match, index) => match.record.id === right[index].record.id);
}

// `useIndex: false` skips the index entirely (CLI --no-index, and boot, which
// reads the ledger only and must not rewrite the corpus index).
// `indexEnabled` is the policy key `retrieval.lexical_index`; the default is
// true here so direct callers keep today's behaviour, while the configured
// path passes the policy value (false unless the project turns it on).
export function createSqliteFtsAdapter({ useIndex = true, indexEnabled = true } = {}) {
  let indexReady = false;
  // The persistent lexical document store (Phase 42.7): documents are loaded
  // from it instead of re-tokenized. Null when disabled or unusable; the store
  // is an accelerator, so a failure here never fails the adapter.
  let store = null;
  let storeNotes = [];
  let attemptedSize = -1;

  async function prepareStore(context) {
    store = null;
    if (!storeEnabled()) return;
    try {
      store = await openLexicalStore(context.root, { version: await lexicalVersion(), fields: LEXICAL_FIELD_COUNT, notes: storeNotes });
    } catch (error) {
      store = null;
      storeNotes.push(`lexical store unavailable: ${error.message.split('\n')[0]}`);
    }
  }

  // Persists documents added while ranking. Skipped when nothing was added
  // since the last attempt (a session ranks several groups); a busy or
  // changed file is not retried, the next search rebuilds what is missing.
  async function persistStore(context) {
    if (!store?.dirty || store.size === attemptedSize) return;
    // Only when a write will happen: mark every row a live record still has as
    // used, whatever filter this session ranked with, so a narrow search never
    // evicts rows a broader one needs. A lookup adds and tokenizes nothing.
    if (store.pruneDue && Array.isArray(context.corpus)) for (const record of context.corpus) store.lookup(lexicalStoreKeyOf(record));
    attemptedSize = store.size;
    const result = await store.persist();
    if (!result.written && !['clean', 'changed', 'busy'].includes(result.reason)) storeNotes.push(`lexical store not saved: ${result.reason}`);
  }

  async function prepareIndex(context) {
    if (!useIndex) return 'in-memory lexical scoring (index not used)';
    if (!indexEnabled) return 'in-memory lexical scoring (index off: retrieval.lexical_index)';
    try {
      const rebuild = await rebuildMemoryIndex(context.root, context.corpus);
      indexReady = rebuild.ok;
      return rebuild.ok ? 'FTS5 index rebuilt' : `in-memory lexical scoring (${rebuild.reason})`;
    } catch (error) {
      indexReady = false;
      return `in-memory lexical scoring (index rebuild failed: ${error.message.split('\n')[0]})`;
    }
  }

  // Returns 'fts5' when the index reproduces the in-memory top results.
  async function verifyWithIndex(context, query, candidates, ranked, limit) {
    if (!indexReady) return 'memory';
    const ids = await indexedMemoryRecordIds(context.root, query, {
      statuses: new Set(candidates.map((record) => record.status)),
      includeHistorical: candidates.some((record) => !isCurrent(record)),
      limit: Math.max(limit * 10, 100),
    });
    if (ids === null) return 'memory';

    const allowed = new Set(ids);
    const indexed = rankLexical(candidates.filter((record) => allowed.has(record.id)), query).slice(0, limit);
    return sameIds(indexed, ranked.slice(0, limit)) ? 'fts5' : 'memory';
  }

  return {
    name: LEXICAL_ADAPTER,
    kind: 'lexical',
    weight: 1,
    // Reads records only (lexical.mjs keeps its documents in a WeakMap), so the
    // session passes them without a copy.
    readOnly: true,
    async available(context) {
      await prepareStore(context);
      return { ok: true, detail: await prepareIndex(context) };
    },
    async search(query, candidates, { context, limit }) {
      const ranked = rankLexical(candidates, query, prepareCorpus(candidates, { store }));
      // The FTS5 index holds the corpus, not archive chunks (archive-index.mjs),
      // so the cross-check compares the corpus records alone. Without the index
      // there is no cross-check, so the corpus-only ranking is not built: it
      // was a second full ranking on every search (Phase 42.6).
      let source = 'memory';
      if (indexReady) {
        const corpusOnly = candidates.filter((record) => record.kind !== 'archive');
        const checked = corpusOnly.length === candidates.length ? ranked : rankLexical(corpusOnly, query, prepareCorpus(corpusOnly, { store }));
        source = await verifyWithIndex(context, query, corpusOnly, checked, limit);
      }
      // Awaited on purpose: a CLI process waits for pending writes before exiting anyway, and tests rely on the file existing after the first search.
      await persistStore(context);
      const notes = storeNotes;
      storeNotes = [];
      return {
        hits: ranked.map(({ record, score }) => ({ id: record.id, score, reason: `lexical score ${score}` })),
        // FTS5 requires every query term, so it often agrees on fewer
        // records; the answer is the in-memory ranking either way.
        notes: [...(indexReady && source !== 'fts5' ? ['FTS5 cross-check did not reproduce the top results; in-memory ranking returned'] : []), ...notes],
      };
    },
  };
}
