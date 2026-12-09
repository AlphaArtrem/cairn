// Verbatim rule facts (Phase 36.5): a fact the doc importer's rule pass read
// whose statement IS the cited doc text.
//
// The rule pass lifts a list item, a sentence or a live value out of a doc and
// cites its lines, so for most low-risk facts the statement is the cited text
// with its Markdown removed. A reviewer call on such a fact can add nothing a
// quote check does not: the machine already verified the quote, and this check
// shows the statement says no more than the lines do. A benchmark adoption had
// 1,047 of 1,602 candidates of exactly this kind.
//
// This module only answers "is it verbatim"; whether a fact may be accepted on
// that alone (low risk, verified evidence, auto_review.verbatim_without_ai) is
// decided by auto-review.mjs, and the adoption plan (doc-import-plan.mjs) uses
// the same answer to count the calls it saves. A fact an AI pass extracted
// never qualifies: its wording is the model's, so it is judged by a model.
import { parseFileRef } from './evidence-verify.mjs';

// Markdown the statement and the doc may differ by: emphasis, code spans,
// headings, block quotes and strikethrough markers go; table pipes are
// separators; links keep their text; a leading list bullet or checkbox goes.
// Whitespace collapses and case is ignored.
export function normalizeVerbatim(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/^\s*>\s?/, '')
    .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, '')
    .replace(/^\s*\[[ xX]\]\s+/, '')
    .replace(/[`*_~#>]/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// A candidate exactly as the doc importer's rule pass creates it: created by
// the importer under its `mem_import_doc_` id, tagged `rule-extract` and not
// `ai-extract`, with file evidence only. A fact an agent or human recorded
// never qualifies, whatever tags it carries.
export function isRuleExtractedDocFact(candidate) {
  return candidate.created_by === 'importer'
    && typeof candidate.id === 'string'
    && candidate.id.startsWith('mem_import_doc_')
    && Array.isArray(candidate.tags) && candidate.tags.includes('rule-extract') && !candidate.tags.includes('ai-extract')
    && Array.isArray(candidate.evidence) && candidate.evidence.length > 0
    && candidate.evidence.every((entry) => entry.kind === 'file');
}

// The paths of the doc ranges a candidate cites.
export function citedDocPaths(candidate) {
  return [...new Set((candidate.evidence ?? []).flatMap((entry) => {
    const ref = parseFileRef(entry.ref);
    return ref && ref.start !== null ? [ref.path] : [];
  }))];
}

// Whether the normalized statement is contained in the normalized cited lines
// of the candidate's evidence. `linesFor(path)` gives a doc's lines (an array)
// or null when it cannot be read. False when any entry cites no readable
// lines: nothing is then compared.
export function isVerbatimStatement(candidate, linesFor) {
  const needle = normalizeVerbatim(candidate.statement);
  if (needle === '') return false;
  const cited = [];
  for (const entry of candidate.evidence ?? []) {
    const ref = parseFileRef(entry.ref);
    const lines = ref && ref.start !== null ? linesFor(ref.path) : null;
    if (!lines || ref.start > lines.length) return false;
    const end = Math.min(ref.end ?? ref.start, lines.length);
    cited.push(...lines.slice(ref.start - 1, end).map(normalizeVerbatim));
  }
  return cited.join(' ').replace(/\s+/g, ' ').includes(needle);
}
