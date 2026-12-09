// The rerank, spent carefully (Phase 39): one entry point that decides whether
// a model call is worth making and, when it is not, says why.
//
//   1. inside a headless AI reviewer: never (it may only read memory);
//   2. the gate (rerank-gate.mjs): confident results are left alone;
//   3. the cache (rerank-cache.mjs): the same question over the same candidates
//      reuses its ranking;
//   4. the daily cap: `max_calls_per_day` real provider calls per UTC day;
//   5. the call (rerank.mjs), whose success is cached and whose calls are
//      counted. A failure is counted and never cached.
//
// The gate, the cache and the cap apply to every provider. Counters and rankings
// live in one file under `.mnema/cache`; a cache that cannot be read or
// written is reported in `notes` and never stops a search.
import { isHeadlessReviewer } from '../headless-guard.mjs';
import { rerankGate } from './rerank-gate.mjs';
import {
  bump,
  cacheKey,
  countersFor,
  lookupRanking,
  readRerankState,
  updateRerankState,
  utcDay,
} from './rerank-cache.mjs';
import { normalizeRanking, runRerank } from './rerank.mjs';

function errorText(error) {
  return String(error?.message ?? error).split('\n')[0].slice(0, 160);
}

// Reranks `top` ([{ record, fused }], fused order) for `query`. `runs` are the
// adapters that returned hits ([{ name, hits }]). Runtime: { root, env, now,
// fetchImpl, aiPolicy }.
//
// Returns
//   { ok: true, order, provider, model, cached, why, notes, latency_ms? }
// or
//   { ok: false, status: 'off' | 'skipped' | 'failed', provider, why?, note?, detail?, warning?, notes, model?, latency_ms? }
// `note` is the line --explain shows ("rerank skipped: confident (...)"),
// `warning` the line the search output carries (a failure, the cap).
export async function guardedRerank(settings, query, top, runs, runtime = {}) {
  const env = runtime.env ?? process.env;
  const now = runtime.now ?? Date.now;
  const root = runtime.root ?? null;
  const provider = settings.provider;
  const notes = [];

  if (isHeadlessReviewer(env)) {
    return { ok: false, status: 'off', provider, detail: 'not run inside a headless AI reviewer', notes };
  }

  const at = now();
  const day = utcDay(at);
  const store = { cacheDays: settings.cache_days, now: at };
  const save = async (change) => {
    try {
      await updateRerankState(root, change, store);
    } catch (error) {
      notes.push(`rerank cache not saved (${errorText(error)})`);
    }
  };

  const gate = rerankGate({ query, top, runs, when: settings.when });
  if (!gate.rerank) {
    await save((state) => bump(state, day, 'skipped_confident'));
    return { ok: false, status: 'skipped', provider, why: gate.reason, note: `rerank skipped: confident (${gate.reason})`, detail: `confident (${gate.reason})`, notes };
  }

  const records = top.map((entry) => entry.record);
  const { state, corrupt } = await readRerankState(root);
  if (corrupt) notes.push('rerank cache was unreadable; it is rebuilt');
  const key = cacheKey({ provider, model: settings.model, query, records });

  const cached = lookupRanking(state, key, store);
  if (cached) {
    try {
      const order = normalizeRanking(cached, records.length);
      await save((next) => bump(next, day, 'cache_hits'));
      return { ok: true, order, provider, model: settings.model ?? null, cached: true, why: gate.reason, note: 'rerank: cached', notes };
    } catch {
      notes.push('a cached ranking did not fit the candidates; asking again');
    }
  }

  const cap = settings.max_calls_per_day;
  if (countersFor(state, day).calls >= cap) {
    const note = `rerank: daily cap reached (${cap})`;
    return { ok: false, status: 'skipped', provider, why: gate.reason, note, detail: note.replace(/^rerank: /, ''), warning: note, notes };
  }

  const result = await runRerank(settings, query, records, runtime);
  const calls = result.calls ?? 0;
  if (calls > 0 || result.ok) {
    await save((next) => {
      if (calls > 0) bump(next, day, 'calls', calls);
      if (!result.ok && calls > 0) bump(next, day, 'failed');
      if (result.ok && settings.cache_days > 0) {
        next.entries[key] = { ranking: result.order, created_at: new Date(at).toISOString(), provider, model: settings.model ?? null };
      }
    });
  }
  if (!result.ok) {
    return { ok: false, status: result.skipped ? 'skipped' : 'failed', provider, model: result.model, why: gate.reason, detail: result.reason, latency_ms: result.latency_ms, notes };
  }
  return { ok: true, order: result.order, provider, model: result.model, cached: false, why: gate.reason, latency_ms: result.latency_ms, notes };
}
