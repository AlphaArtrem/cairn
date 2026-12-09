// Pre-Phase-20 doc placeholder records: one `artifact` per imported doc file
// that only points at the doc and states no fact. A leaf module, so boot
// context (projections.mjs), the doc importer, and placeholder retirement
// (placeholder-retire.mjs) share one predicate without an import cycle.

export const PLACEHOLDER_STATEMENT_PREFIX = 'Review imported documentation from ';

export function isDocPlaceholder(record) {
  return record?.type === 'artifact'
    && typeof record.id === 'string' && record.id.startsWith('mem_import_doc_')
    && String(record.statement).startsWith(PLACEHOLDER_STATEMENT_PREFIX);
}

// The doc a placeholder points at (its first file evidence), or null.
export function placeholderDocPath(record) {
  const evidence = (record.evidence ?? []).find((entry) => entry.kind === 'file' && typeof entry.ref === 'string');
  return evidence ? evidence.ref.replace(/:\d+(?:-\d+)?$/, '') : null;
}
