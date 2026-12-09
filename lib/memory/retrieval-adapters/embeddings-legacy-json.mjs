// The pre-binary embeddings cache: one JSON file per provider,
// `<provider>.json` = { schema, provider, vectors: { key: [floats] }, archive }.
// It is read only to migrate it to the binary store (embeddings-store.mjs), and
// kept readable and writable as the fallback when a conversion fails, so a
// cache that cannot be converted is never lost.
import { readFile, rm, stat } from 'node:fs/promises';
import { atomicWriteFile } from '../atomic-file.mjs';
import { CACHE_SCHEMA, createBinaryStore, storePaths } from './embeddings-store.mjs';

const byKey = ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0);

export async function legacyJsonExists(base) {
  try {
    await stat(storePaths(base).json);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// { vectors, archive } of the JSON file: a missing, foreign, or corrupt file is
// empty (and noted).
export async function readLegacyJson(base, providerKey, notes) {
  const empty = () => ({ vectors: new Map(), archive: new Map() });
  let text;
  try {
    text = await readFile(storePaths(base).json, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') notes.push(`embedding cache unreadable (${error.code ?? error.message}); recomputing`);
    return empty();
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed.schema !== CACHE_SCHEMA || parsed.provider !== providerKey || typeof parsed.vectors !== 'object') {
      notes.push('embedding cache has a different format, provider, or model; recomputing');
      return empty();
    }
    const archive = parsed.archive !== null && typeof parsed.archive === 'object' && !Array.isArray(parsed.archive) ? parsed.archive : {};
    return { vectors: new Map(Object.entries(parsed.vectors)), archive: new Map(Object.entries(archive).filter(([, key]) => typeof key === 'string')) };
  } catch (error) {
    notes.push(`embedding cache is not valid JSON (${error.message}); recomputing`);
    return empty();
  }
}

// Rewrites the JSON file (the fallback writer): merges `entries`, applies the
// archive map and the entry cap like the binary store does. Returns the number
// of archive vectors pruned. The caller holds the cache lock.
export async function updateLegacyJson(base, providerKey, entries, { keep = null, archive = null, maxEntries = Infinity } = {}) {
  const current = await readLegacyJson(base, providerKey, []);
  const merged = current.vectors;
  for (const [key, vector] of entries) merged.set(key, Array.from(vector));
  let pruned = 0;
  const nextArchive = archive ?? current.archive;
  if (archive) {
    const live = new Set(archive.values());
    for (const key of new Set(current.archive.values())) {
      if (!live.has(key) && merged.delete(key)) pruned += 1;
    }
  }
  const archiveKeys = new Set(nextArchive.values());
  const kept = keep && merged.size > maxEntries ? [...merged].filter(([key]) => keep.has(key) || archiveKeys.has(key)) : [...merged];
  const archiveField = nextArchive.size > 0 ? { archive: Object.fromEntries([...nextArchive].sort(byKey)) } : {};
  await atomicWriteFile(storePaths(base).json, `${JSON.stringify({ schema: CACHE_SCHEMA, provider: providerKey, vectors: Object.fromEntries(kept.sort(byKey)), ...archiveField })}\n`, { fsync: false });
  return pruned;
}

// Converts the JSON file to the binary store and deletes it, under the cache
// lock the caller holds. Returns 'migrated', or 'failed' (the JSON is kept and a
// note says why). A JSON file with nothing usable (corrupt, an old schema, no
// vectors) is a disposable cache: it is removed, not converted.
export async function convertLegacyJson(base, notes) {
  const { json } = storePaths(base);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(json, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return 'none';
    if (error instanceof SyntaxError) {
      notes.push(`embedding cache is not valid JSON (${error.message}); recomputing`);
      await rm(json, { force: true });
      return 'none';
    }
    notes.push(`embedding cache conversion failed (${error.code ?? error.message}); using the JSON cache`);
    return 'failed';
  }
  const vectors = parsed?.vectors;
  if (parsed?.schema !== CACHE_SCHEMA || typeof parsed.provider !== 'string' || vectors === null || typeof vectors !== 'object' || Object.keys(vectors).length === 0) {
    await rm(json, { force: true });
    return 'none';
  }
  const archive = parsed.archive !== null && typeof parsed.archive === 'object' && !Array.isArray(parsed.archive) ? parsed.archive : {};
  try {
    await createBinaryStore(base, parsed.provider, new Map(Object.entries(vectors)), new Map(Object.entries(archive).filter(([, key]) => typeof key === 'string')));
  } catch (error) {
    notes.push(`embedding cache conversion failed (${error.code ?? error.message}); using the JSON cache`);
    return 'failed';
  }
  await rm(json, { force: true });
  notes.push(`embedding cache converted to the binary format (${Object.keys(vectors).length} vector(s))`);
  return 'migrated';
}
