// Reconciliation configuration: the optional `reconcile` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy.
//
// {
//   "reconcile": {
//     "ai": "auto",
//     "max_checks_per_run": 25,
//     "max_gap_extractions": 5,
//     "max_docs_per_check": 3,
//     "max_doc_chars": 6000,
//     "ai_timeout_ms": 300000,
//     "applied_words": ["applied", "deployed", "rolled out"],
//     "pending_words": ["pending", "staged", "not yet applied"]
//   }
// }
//
// `applied_words` and `pending_words` are the change-log vocabulary
// (change-log.mjs): a dated entry that records a change as applied outranks a
// line elsewhere marked pending, whichever line is newer. Either list replaces
// its default, so a project that writes "rolled out" or "in flight" says so
// here rather than renaming its columns.
//
// The deterministic reconciliation pass (reconcile.mjs) always runs. `ai:
// auto` adds the live-state pass (reconcile-ai.mjs): for the current-value
// facts an agent would act on, it asks a model whether the documents still
// state that value, through the same provider chain as auto-review
// (ai-resolve.mjs). `off`, or a provider chain that resolves to `none`,
// leaves the deterministic checks alone and says so.
//
// Every cap bounds one run: `max_checks_per_run` facts are checked (one model
// call each), `max_gap_extractions` sections with no accepted fact are
// extracted (one call each), and one check shows at most `max_docs_per_check`
// documents of at most `max_doc_chars` characters in total.

import { DEFAULT_APPLIED_WORDS, DEFAULT_PENDING_WORDS } from './change-log.mjs';

export const RECONCILE_AI_MODES = Object.freeze(['auto', 'off']);

const FIELDS = Object.freeze(['ai', 'max_checks_per_run', 'max_gap_extractions', 'max_docs_per_check', 'max_doc_chars', 'ai_timeout_ms', 'applied_words', 'pending_words']);
const WORD_LISTS = Object.freeze(['applied_words', 'pending_words']);
const WORD_LIST_LIMITS = Object.freeze({ entries: 40, length: 40 });
const LIMITS = Object.freeze({
  max_checks_per_run: [0, 200],
  max_gap_extractions: [0, 50],
  max_docs_per_check: [1, 10],
  max_doc_chars: [1000, 30000],
  ai_timeout_ms: [10000, 900000],
});

export function defaultReconcileConfig() {
  return {
    ai: 'auto',
    // One check is one model call. 25 keeps a nightly upkeep run's live-state
    // pass in the same budget as one `review auto` trigger.
    max_checks_per_run: 25,
    max_gap_extractions: 5,
    max_docs_per_check: 3,
    max_doc_chars: 6000,
    // One answer is short, but a headless CLI call is slow to start; the doc
    // importer's timeout for the same reason.
    ai_timeout_ms: 300000,
    // The change-log vocabulary, from the module that uses it, so the words are
    // written down once (change-log.mjs).
    applied_words: [...DEFAULT_APPLIED_WORDS],
    pending_words: [...DEFAULT_PENDING_WORDS],
  };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateReconcileConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${FIELDS.join(', ')}`)];
  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!FIELDS.includes(key)) diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a reconcile field; allowed fields: ${FIELDS.join(', ')}`));
  }
  if (raw.ai !== undefined && !RECONCILE_AI_MODES.includes(raw.ai)) {
    diagnostics.push(diagnostic('policy.enum', `${path}.ai`, `must be one of: ${RECONCILE_AI_MODES.join(', ')}`));
  }
  for (const [field, [min, max]] of Object.entries(LIMITS)) {
    const value = raw[field];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      diagnostics.push(diagnostic('policy.range', `${path}.${field}`, `must be an integer from ${min} to ${max}`));
    }
  }
  for (const field of WORD_LISTS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length === 0 || value.length > WORD_LIST_LIMITS.entries) {
      diagnostics.push(diagnostic('policy.type', `${path}.${field}`, `must be an array of 1 to ${WORD_LIST_LIMITS.entries} words or phrases`));
      continue;
    }
    value.forEach((item, index) => {
      if (typeof item !== 'string' || item.trim() === '' || item.length > WORD_LIST_LIMITS.length || /[\r\n]/.test(item)) {
        diagnostics.push(diagnostic('policy.pattern', `${path}.${field}[${index}]`, `must be one word or phrase of at most ${WORD_LIST_LIMITS.length} characters`));
      }
    });
  }
  return diagnostics;
}

// Effective settings: defaults with the validated section applied. Idempotent.
export function normalizeReconcileConfig(raw) {
  const config = defaultReconcileConfig();
  if (raw === undefined) return config;
  for (const field of FIELDS) {
    if (raw[field] === undefined) continue;
    config[field] = Array.isArray(raw[field]) ? [...raw[field]] : raw[field];
  }
  return config;
}
