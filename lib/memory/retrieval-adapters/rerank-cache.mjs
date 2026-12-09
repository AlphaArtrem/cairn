// The rerank memory: rankings already paid for and how many calls were made
// today (Phase 39). One file, `.mnema/cache/rerank-cache.json`:
//
//   { version: 1,
//     entries: { <key>: { ranking: [n, ...], created_at, provider, model } },
//     days: { "<UTC day>": { calls, skipped_confident, cache_hits, failed } } }
//
// - key = sha256 of the provider, the model, the query (lowercased, whitespace
//   collapsed) and the ordered candidate ids, each with a hash of its subject
//   and statement. Same question over the same candidates, same text: same key,
//   so a changed statement is a new question. The file holds numbers and
//   hashes, never memory text.
// - entries live `cache_days` days (0 turns the cache off) and at most 2000 are
//   kept, oldest dropped first. Per-day counters older than 30 days are dropped.
// - writes are read-modify-write under the cache lock and atomic (a rename). A
//   missing, damaged, or wrongly shaped file reads as empty and is rebuilt by
//   the next write; this module never throws for a bad file. It is a cache:
//   losing it costs calls, not correctness.
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from '../atomic-file.mjs';
import { memoryPaths } from '../store.mjs';
import { withCacheLock } from '../write-layer.mjs';

export const RERANK_CACHE_FILENAME = 'rerank-cache.json';
export const RERANK_CACHE_LIMITS = Object.freeze({ maxEntries: 2000, keepDays: 30 });
export const COUNTER_FIELDS = Object.freeze(['calls', 'skipped_confident', 'cache_hits', 'failed']);

const DAY_MS = 86_400_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function normalizeQuery(query) {
  return String(query ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// A short hash of what the model would read of a record.
export function contentHash(record) {
  return sha256(`${record.subject ?? ''}\u0000${record.statement ?? ''}`).slice(0, 16);
}

export function cacheKey({ provider, model, query, records }) {
  return sha256(JSON.stringify([provider, model ?? null, normalizeQuery(query), records.map((record) => [record.id, contentHash(record)])]));
}

export function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function emptyCounters() {
  return { calls: 0, skipped_confident: 0, cache_hits: 0, failed: 0 };
}

export function emptyState() {
  return { version: 1, entries: {}, days: {} };
}

function cachePath(root) {
  return join(memoryPaths(root).cache, RERANK_CACHE_FILENAME);
}

function validRanking(ranking) {
  return Array.isArray(ranking) && ranking.length > 0 && ranking.every((value) => Number.isInteger(value) && value > 0);
}

// The file's content with malformed entries and counters dropped, or null when
// the file is not a cache at all.
function sanitize(parsed) {
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.entries) || !isPlainObject(parsed.days)) return null;
  const entries = {};
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (isPlainObject(entry) && validRanking(entry.ranking) && Number.isFinite(Date.parse(entry.created_at))) {
      entries[key] = { ranking: entry.ranking, created_at: entry.created_at, provider: entry.provider ?? null, model: entry.model ?? null };
    }
  }
  const days = {};
  for (const [day, counters] of Object.entries(parsed.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isPlainObject(counters)) continue;
    days[day] = Object.fromEntries(COUNTER_FIELDS.map((field) => [field, Number.isInteger(counters[field]) && counters[field] >= 0 ? counters[field] : 0]));
  }
  return { version: 1, entries, days };
}

// { state, corrupt }. A missing file is an empty state; a damaged one too, with
// `corrupt: true` so the caller can say it will be rebuilt. Never throws.
export async function readRerankState(root) {
  if (!root) return { state: emptyState(), corrupt: false };
  let text;
  try {
    text = await readFile(cachePath(root), 'utf8');
  } catch (error) {
    return { state: emptyState(), corrupt: error.code !== 'ENOENT' && error.code !== 'ENOTDIR' };
  }
  try {
    const state = sanitize(JSON.parse(text));
    return state ? { state, corrupt: false } : { state: emptyState(), corrupt: true };
  } catch {
    return { state: emptyState(), corrupt: true };
  }
}

// The cached ranking for `key` when it is younger than `cacheDays` days, else null.
export function lookupRanking(state, key, { cacheDays, now }) {
  if (cacheDays <= 0) return null;
  const entry = state.entries[key];
  if (!entry) return null;
  return now - Date.parse(entry.created_at) < cacheDays * DAY_MS ? entry.ranking : null;
}

export function countersFor(state, day) {
  return { ...emptyCounters(), ...(state.days[day] ?? {}) };
}

function prune(state, { cacheDays, now }) {
  const live = Object.entries(state.entries)
    .filter(([, entry]) => cacheDays > 0 && now - Date.parse(entry.created_at) < cacheDays * DAY_MS)
    .sort((left, right) => Date.parse(right[1].created_at) - Date.parse(left[1].created_at) || (left[0] < right[0] ? -1 : 1))
    .slice(0, RERANK_CACHE_LIMITS.maxEntries);
  state.entries = Object.fromEntries(live);
  const days = Object.keys(state.days).sort().slice(-RERANK_CACHE_LIMITS.keepDays);
  state.days = Object.fromEntries(days.map((day) => [day, state.days[day]]));
}

// Applies `change(state)` to the file's current content under the cache lock
// and writes the result atomically. Returns true when written, false when the
// lock stayed busy (the counters are only a cache; the call is not repeated).
// Write errors are thrown for the caller to report.
export async function updateRerankState(root, change, { cacheDays, now }) {
  if (!root) return false;
  await mkdir(memoryPaths(root).cache, { recursive: true });
  const written = await withCacheLock(root, 'rerank-cache', async () => {
    const { state } = await readRerankState(root);
    change(state);
    prune(state, { cacheDays, now });
    await atomicWriteFile(cachePath(root), `${JSON.stringify(state)}\n`, { fsync: false });
    return true;
  }, { onBusy: () => false });
  return written === true;
}

// Adds to today's counters.
export function bump(state, day, field, amount = 1) {
  state.days[day] = countersFor(state, day);
  state.days[day][field] += amount;
}
