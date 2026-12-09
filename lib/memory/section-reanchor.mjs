// Keeps the `section` metadata of imported facts current across a doc re-import.
//
// A fact's subject no longer carries its section heading (doc-rules.mjs); the
// heading path lives in `section`. When a doc is re-read, each existing record
// that cites it is located again by its quote and its current heading path is
// compared with the stored one:
//
//   - no stored section, or the heading was only renamed: the stored path is
//     replaced (re-anchored). Metadata only; nothing about the fact changes.
//   - both the old and the new heading carry a date or time stamp, and it
//     changed ("verified 2026-01-10T08:00Z" -> "verified 2026-02-01T09:30Z"):
//     the section was re-stamped, so what the fact says may describe an older
//     version of it. The stored path is left alone and the facts are reported
//     (`sections_restamped`) for a person or a later retirement step to judge.
//
// A record whose quote is no longer in the doc is not handled here: reconcile
// and auto-review already deal with that.
import { parseFileRef } from './evidence-verify.mjs';
import { locateQuoteLines } from './reanchor.mjs';
import { parseMarkdownDoc, sectionLabelAt } from './importers/doc-parse.mjs';
import { readProjectFile } from './importers/common.mjs';

// An ISO day, optionally with a time and zone: the stamps a heading carries
// when it says when it was verified or written.
const STAMP = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g;

// The date and time stamps in a heading path, in order, or '' when it has none.
export function headingStamp(label) {
  return (String(label ?? '').match(STAMP) ?? []).join(' ');
}

// Only a quote found as written (exactly, or once whitespace is collapsed)
// proves where the fact sits now; a fuzzy match could land in another section.
const SURE_MATCHES = new Set(['exact', 'normalized']);

// The first line-cited file evidence of `record` that points into `doc`.
function citationInto(record, doc) {
  for (const entry of record.evidence ?? []) {
    if (entry.kind !== 'file' || typeof entry.quote !== 'string' || entry.quote.trim() === '') continue;
    const parsed = parseFileRef(entry.ref);
    if (parsed && parsed.path === doc && parsed.start !== null) return { quote: entry.quote, line: parsed.start };
  }
  return null;
}

// Plans the section changes for `records` after `docs` (project-relative
// paths) were re-read. Read-only. Returns
// { updates: [{ id, doc, from, to }], restamped: [{ doc, from, to, facts }] }.
// Only candidates and current accepted records are considered.
export async function planSectionChanges(root, docs, records) {
  const current = records.filter((record) => record.status === 'candidate'
    || (record.status === 'accepted' && (record.superseded_by ?? []).length === 0));
  const updates = [];
  const groups = new Map();
  for (const doc of docs) {
    let text;
    try {
      text = await readProjectFile(root, doc);
    } catch (error) {
      // A doc that cannot be read now has nothing to re-anchor against.
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const parsed = parseMarkdownDoc(text);
    for (const record of current) {
      const cited = citationInto(record, doc);
      if (!cited) continue;
      const located = locateQuoteLines(parsed.lines, cited.quote, cited.line);
      if (!located || !SURE_MATCHES.has(located.how)) continue;
      const to = sectionLabelAt(parsed.sections, located.start);
      const from = record.section ?? '';
      if (to === '' || to === from) continue;
      const before = headingStamp(from);
      const after = headingStamp(to);
      if (before !== '' && after !== '' && before !== after) {
        const key = JSON.stringify([doc, from, to]);
        if (!groups.has(key)) groups.set(key, { doc, from, to, facts: [] });
        groups.get(key).facts.push(record.id);
      } else {
        updates.push({ id: record.id, doc, from, to });
      }
    }
  }
  return { updates, restamped: [...groups.values()] };
}
