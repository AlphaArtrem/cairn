// Semantic judgement configuration: the optional `semantic` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy.
//
// {
//   "semantic": {
//     "enabled": true,
//     "duplicate_threshold": null,
//     "conflict_threshold": null,
//     "suggest_threshold": null,
//     "guard_threshold": null,
//     "lexical_agreement": 0.5,
//     "guard_top_k": 3,
//     "guard_budget_ms": 150,
//     "guard_ai_confirm": false,
//     "suggest_ai_confirm": false,
//     "close_questions": true,
//     "close_min_confidence": 0.9,
//     "max_ai_checks": 10
//   }
// }
//
// Semantic features (near-duplicate merge, semantic conflicts, path-less guard
// warnings, answered-question and paraphrased-drift suggestions, AI-confirmed
// question closing) run only when `retrieval.adapters.embeddings` is enabled
// and `semantic.enabled` is not false; they use the embeddings provider
// configured there. A threshold left null uses the default for the resolved
// provider: the offline local provider scores paraphrases lower than a model,
// so it gets its own table.

const FIELDS = Object.freeze([
  'enabled',
  'duplicate_threshold',
  'conflict_threshold',
  'suggest_threshold',
  'guard_threshold',
  'lexical_agreement',
  'guard_top_k',
  'guard_budget_ms',
  'guard_ai_confirm',
  'suggest_ai_confirm',
  'close_questions',
  'close_min_confidence',
  'max_ai_checks',
]);
const THRESHOLDS = Object.freeze(['duplicate_threshold', 'conflict_threshold', 'suggest_threshold', 'guard_threshold']);
const BOOLEANS = Object.freeze(['enabled', 'guard_ai_confirm', 'suggest_ai_confirm', 'close_questions']);

// Cosine thresholds by provider class. `model` covers ollama, voyage, and
// command providers.
export const DEFAULT_THRESHOLDS = Object.freeze({
  local: Object.freeze({ duplicate_threshold: 0.9, conflict_threshold: 0.75, suggest_threshold: 0.45, guard_threshold: 0.5 }),
  model: Object.freeze({ duplicate_threshold: 0.92, conflict_threshold: 0.85, suggest_threshold: 0.6, guard_threshold: 0.62 }),
});

export function defaultSemanticConfig() {
  return {
    enabled: true,
    duplicate_threshold: null,
    conflict_threshold: null,
    suggest_threshold: null,
    guard_threshold: null,
    lexical_agreement: 0.5,
    guard_top_k: 3,
    guard_budget_ms: 150,
    guard_ai_confirm: false,
    suggest_ai_confirm: false,
    close_questions: true,
    close_min_confidence: 0.9,
    max_ai_checks: 10,
  };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function checkNumber(diagnostics, value, path, min, max, { integer = false, nullable = false } = {}) {
  if (value === undefined || (nullable && value === null)) return;
  const typeOk = integer ? Number.isInteger(value) : typeof value === 'number' && Number.isFinite(value);
  if (!typeOk || value < min || value > max) {
    diagnostics.push(diagnostic('policy.range', path, `must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}${nullable ? ', or null for the provider default' : ''}`));
  }
}

// Returns policy-style diagnostics for the `semantic` section.
export function validateSemanticConfig(raw, path) {
  if (raw === undefined) return [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return [diagnostic('policy.type', path, `must be an object with any of: ${FIELDS.join(', ')}`)];
  }
  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!FIELDS.includes(key)) diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a semantic field; allowed fields: ${FIELDS.join(', ')}`));
  }
  for (const field of BOOLEANS) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') diagnostics.push(diagnostic('policy.type', `${path}.${field}`, 'must be a boolean'));
  }
  for (const field of THRESHOLDS) checkNumber(diagnostics, raw[field], `${path}.${field}`, 0.1, 1, { nullable: true });
  checkNumber(diagnostics, raw.lexical_agreement, `${path}.lexical_agreement`, 0, 1);
  checkNumber(diagnostics, raw.guard_top_k, `${path}.guard_top_k`, 1, 10, { integer: true });
  checkNumber(diagnostics, raw.guard_budget_ms, `${path}.guard_budget_ms`, 10, 2000, { integer: true });
  checkNumber(diagnostics, raw.close_min_confidence, `${path}.close_min_confidence`, 0.5, 1);
  checkNumber(diagnostics, raw.max_ai_checks, `${path}.max_ai_checks`, 0, 50, { integer: true });
  return diagnostics;
}

// Effective settings: defaults with the validated section applied.
export function normalizeSemanticConfig(raw) {
  const config = defaultSemanticConfig();
  if (raw === undefined) return config;
  for (const field of FIELDS) {
    if (raw[field] !== undefined) config[field] = raw[field];
  }
  return config;
}

// Thresholds for a resolved provider: explicit values win, null uses the table.
export function resolveThresholds(config, providerName) {
  const table = DEFAULT_THRESHOLDS[providerName === 'local' ? 'local' : 'model'];
  return Object.fromEntries(THRESHOLDS.map((field) => [field, config[field] ?? table[field]]));
}
