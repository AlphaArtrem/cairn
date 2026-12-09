// How recent is the document a candidate was read from? Review order uses it
// to put the newest source doc first within a tier (auto-review-config.mjs,
// reviewPriorityKey): the pilot's review went oldest-first and the facts about
// current state sat at queue positions 1,599-6,536 of 6,591.
//
// A doc's time is its last git commit time, from one `git log` for all the
// docs of a run (evidence-verify.mjs, lastCommitTimes). A doc git does not
// know (untracked, or the project is not a git repository, or git failed)
// falls back to the file mtime. A candidate that cites no readable file has no
// doc time; the caller then uses its created_at.
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseFileRef } from './evidence-verify.mjs';

// The distinct project-relative paths a candidate cites as file evidence.
export function candidateDocPaths(candidate) {
  const paths = [];
  for (const entry of candidate.evidence ?? []) {
    if (entry.kind !== 'file') continue;
    const parsed = parseFileRef(entry.ref);
    if (parsed && !paths.includes(parsed.path)) paths.push(parsed.path);
  }
  return paths;
}

async function mtimeMs(root, path) {
  try {
    return (await stat(resolve(root, path))).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// Returns a Map of candidate id -> the newest time (epoch ms) among the docs
// it cites; ids of candidates citing no readable doc are absent.
export async function loadCandidateRecency(root, candidates, git) {
  const byCandidate = new Map(candidates.map((candidate) => [candidate.id, candidateDocPaths(candidate)]));
  const paths = [...new Set([...byCandidate.values()].flat())];
  const times = new Map(await git.lastCommitTimes(paths));
  for (const path of paths) {
    if (times.has(path)) continue;
    const mtime = await mtimeMs(root, path);
    if (mtime !== null) times.set(path, mtime);
  }
  const recency = new Map();
  for (const [id, docs] of byCandidate) {
    const known = docs.map((path) => times.get(path)).filter((time) => time !== undefined);
    if (known.length > 0) recency.set(id, Math.max(...known));
  }
  return recency;
}
