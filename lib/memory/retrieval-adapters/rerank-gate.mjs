// "Only when unsure": decides whether a rerank can change anything worth a
// model call (Phase 39).
//
// Fusion is often right on its own. The rerank pays for itself only when the
// top of the list is in doubt, so with `retrieval.rerank.when` = `ambiguous`
// (the default) the call is skipped when any of these holds:
//   - fewer than 4 candidates: there is nothing to put in order;
//   - the question names an exact id (`mem_...`) or a file path: lexical
//     matching already answers it;
//   - the fused #1 scores at least 1.5x the fused #2: a clear lead;
//   - the fused #1 is also #1 in every adapter that returned results, and at
//     least two did (lexical and embeddings agree).
// Otherwise the list is ambiguous and the model is asked. `always` never skips.
// Every decision carries a one-line reason that `--explain` shows either way.
export const GATE_LIMITS = Object.freeze({ minCandidates: 4, leadRatio: 1.5 });

const MEMORY_ID = /\bmem_[a-z0-9][a-z0-9_]*/i;
const FILE_EXTENSIONS = 'mjs|cjs|js|jsx|ts|tsx|json|jsonl|ya?ml|md|mdx|py|sh|toml|txt|lock|css|html|rs|go|rb|java|sql';
const BARE_FILE = new RegExp(`^[\\w@-][\\w@.-]*\\.(?:${FILE_EXTENSIONS})$`, 'i');
const PATH_FILE = new RegExp(`\\.(?:${FILE_EXTENSIONS})$`, 'i');

function isPathToken(token) {
  if (/^(?:\.{1,2}\/|\/)\S/.test(token)) return true;
  if (token.includes('/')) return PATH_FILE.test(token) || (token.match(/\//g) ?? []).length >= 2;
  return BARE_FILE.test(token);
}

// True when the question holds a record id or something that reads as a file
// path ("scripts/x.mjs", "./run.sh", "package.json"). "and/or" and "v1.2" are not.
export function namesIdOrPath(query) {
  const text = String(query ?? '');
  if (MEMORY_ID.test(text)) return true;
  return text
    .split(/[\s"'`(),;:?!]+/)
    .map((token) => token.replace(/\.+$/, ''))
    .some((token) => token !== '' && isPathToken(token));
}

function ratio(value) {
  return Number(value.toFixed(2));
}

// { rerank: boolean, reason: string }. `top` is the candidates in fused order
// ([{ record, fused }]); `runs` the adapters that returned hits, each
// ([{ name, hits: [{ id }] }], best first).
export function rerankGate({ query, top, runs = [], when = 'ambiguous' }) {
  if (when === 'always') return { rerank: true, reason: 'retrieval.rerank.when is always' };
  if (top.length < GATE_LIMITS.minCandidates) {
    return { rerank: false, reason: `fewer than ${GATE_LIMITS.minCandidates} candidates` };
  }
  if (namesIdOrPath(query)) return { rerank: false, reason: 'the question names an exact id or file path' };

  const first = top[0].fused;
  const second = top[1].fused;
  if (second <= 0 || first >= GATE_LIMITS.leadRatio * second) {
    return { rerank: false, reason: `the top result scores at least ${GATE_LIMITS.leadRatio}x the second (${second > 0 ? `${ratio(first / second)}x` : 'no second score'})` };
  }
  const names = runs.map((run) => run.name).join(' and ');
  if (runs.length >= 2) {
    const agree = runs.every((run) => run.hits[0]?.id === top[0].record.id);
    return agree
      ? { rerank: false, reason: `${names} agree on #1` }
      : { rerank: true, reason: `${names} disagree on #1` };
  }
  return { rerank: true, reason: `the top two scores are close (${ratio(first / second)}x)${runs.length === 1 ? `, and only ${names} ranked results` : ''}` };
}
