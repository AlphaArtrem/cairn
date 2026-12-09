// Freshness configuration: the optional `freshness` section of
// .mnema/policy.yaml. Validation is strict like the rest of the policy.
//
// {
//   "freshness": {
//     "enabled": true,
//     "trigger": ["post-commit"],
//     "auto_recheck": true,
//     "max_age_days": 90,
//     "limit": 50,
//     "timeout_ms": 60000
//   }
// }
//
// Without the section, freshness checks run when called (`mnema freshness
// check`, `maintain`) and possibly stale records are labeled, but no hook
// starts a check (trigger []) and nothing is rechecked automatically. The
// scaffold writes the section with the post-commit trigger and auto_recheck.

export const FRESHNESS_TRIGGERS = Object.freeze(['post-commit']);

const FRESHNESS_FIELDS = Object.freeze(['enabled', 'trigger', 'auto_recheck', 'max_age_days', 'limit', 'timeout_ms']);

export function defaultFreshnessConfig() {
  return {
    enabled: true,
    trigger: [],
    auto_recheck: false,
    max_age_days: 90,
    limit: 50,
    timeout_ms: 60000,
  };
}

// The section the scaffold writes: commits start a background incremental
// check, and records it flags are rechecked in the same run.
export function scaffoldFreshnessSection() {
  return { trigger: [...FRESHNESS_TRIGGERS], auto_recheck: true };
}

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkInteger(diagnostics, value, path, min, max) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    diagnostics.push(diagnostic('policy.range', path, `must be an integer from ${min} to ${max}`));
  }
}

function checkBoolean(diagnostics, value, path) {
  if (value !== undefined && typeof value !== 'boolean') diagnostics.push(diagnostic('policy.type', path, 'must be a boolean'));
}

// Returns policy-style diagnostics for the `freshness` section.
export function validateFreshnessConfig(raw, path) {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) return [diagnostic('policy.type', path, `must be an object with any of: ${FRESHNESS_FIELDS.join(', ')}`)];

  const diagnostics = [];
  for (const key of Object.keys(raw)) {
    if (!FRESHNESS_FIELDS.includes(key)) {
      diagnostics.push(diagnostic('policy.unknown_field', `${path}.${key}`, `is not a freshness field; allowed fields: ${FRESHNESS_FIELDS.join(', ')}`));
    }
  }
  checkBoolean(diagnostics, raw.enabled, `${path}.enabled`);
  checkBoolean(diagnostics, raw.auto_recheck, `${path}.auto_recheck`);
  if (raw.trigger !== undefined) {
    if (!Array.isArray(raw.trigger)) {
      diagnostics.push(diagnostic('policy.type', `${path}.trigger`, `must be an array of: ${FRESHNESS_TRIGGERS.join(', ')}`));
    } else {
      const seen = new Set();
      raw.trigger.forEach((item, index) => {
        if (!FRESHNESS_TRIGGERS.includes(item)) {
          diagnostics.push(diagnostic('policy.enum', `${path}.trigger[${index}]`, `must be one of: ${FRESHNESS_TRIGGERS.join(', ')} (got ${JSON.stringify(item)})`));
        } else if (seen.has(item)) {
          diagnostics.push(diagnostic('policy.duplicate', `${path}.trigger[${index}]`, `duplicates ${JSON.stringify(item)}`));
        }
        seen.add(item);
      });
    }
  }
  checkInteger(diagnostics, raw.max_age_days, `${path}.max_age_days`, 1, 3650);
  checkInteger(diagnostics, raw.limit, `${path}.limit`, 1, 500);
  checkInteger(diagnostics, raw.timeout_ms, `${path}.timeout_ms`, 1000, 600000);
  return diagnostics;
}

// Effective settings: defaults with the validated section applied.
export function normalizeFreshnessConfig(raw) {
  const config = defaultFreshnessConfig();
  if (raw === undefined) return config;
  for (const field of ['enabled', 'auto_recheck', 'max_age_days', 'limit', 'timeout_ms']) {
    if (raw[field] !== undefined) config[field] = raw[field];
  }
  if (raw.trigger !== undefined) config.trigger = [...raw.trigger];
  return config;
}
