// Maintenance configuration: the optional `maintenance` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy, so
// a typo cannot silently change which docs are checked or which records age.
//
// {
//   "maintenance": {
//     "docs": ["README.md", "docs"],
//     "candidate_age_days": 14,
//     "open_question_age_days": 30,
//     "compact_after_days": 180
//   }
// }
//
// `docs` replaces the default doc set (README.md, AGENTS.md, CLAUDE.md, docs/)
// for the report and `mnema maintain`. Listed paths must exist.

import { DOC_FILE_LIMITS } from './doc-files.mjs';

const MAINTENANCE_FIELDS = Object.freeze(['docs', 'candidate_age_days', 'open_question_age_days', 'compact_after_days']);
const DAY_FIELDS = Object.freeze(['candidate_age_days', 'open_question_age_days', 'compact_after_days']);
const MAX_DAYS = 3650;

export function defaultMaintenanceConfig() {
  return {
    docs: null,
    candidate_age_days: 14,
    open_question_age_days: 30,
    compact_after_days: 180,
  };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateDocs(diagnostics, docs, path) {
  if (docs === undefined) return;
  if (!Array.isArray(docs) || docs.length === 0 || docs.length > DOC_FILE_LIMITS.paths) {
    diagnostics.push(diagnostic('policy.type', path, `must be a non-empty array of at most ${DOC_FILE_LIMITS.paths} doc paths`));
    return;
  }
  const seen = new Set();
  docs.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== 'string' || item.trim() === '' || item.length > DOC_FILE_LIMITS.path || /[\r\n\0]/.test(item)) {
      diagnostics.push(diagnostic('policy.pattern', itemPath, `must be one line of at most ${DOC_FILE_LIMITS.path} characters`));
      return;
    }
    if (seen.has(item)) diagnostics.push(diagnostic('policy.duplicate', itemPath, `duplicates ${JSON.stringify(item)}`));
    seen.add(item);
  });
}

export function validateMaintenanceConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${MAINTENANCE_FIELDS.join(', ')}`)];

  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!MAINTENANCE_FIELDS.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a maintenance field; allowed fields: ${MAINTENANCE_FIELDS.join(', ')}`));
    }
  }
  validateDocs(diagnostics, raw.docs, `${path}.docs`);
  for (const field of DAY_FIELDS) {
    const value = raw[field];
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_DAYS)) {
      diagnostics.push(diagnostic('policy.range', `${path}.${field}`, `must be an integer from 1 to ${MAX_DAYS}`));
    }
  }
  return diagnostics;
}

// Effective settings: defaults with the validated section applied.
export function normalizeMaintenanceConfig(raw) {
  const config = defaultMaintenanceConfig();
  if (raw === undefined) return config;
  if (raw.docs !== undefined) config.docs = [...raw.docs];
  for (const field of DAY_FIELDS) if (raw[field] !== undefined) config[field] = raw[field];
  return config;
}
