// Diversity: the last reordering before the limit cuts a ranked list.
//
// Ranking knows how well each result matches; it does not know that three
// results are the same passage or that one doc fills the whole top. Two rules
// move such results below the limit (never out of the list):
//
//   same lines   an entry that cites lines of the same file overlapping
//                those of an entry kept above it restates one cited passage.
//                Neighbouring lines do not count: consecutive "Key: value"
//                lines or table rows are separate facts. An entry without a parseable
//                line reference never collapses on this rule.
//   per source   at most `perSource` entries from one source file (an archive
//                chunk's `doc`, else the first evidence path) in the first
//                `limit` positions.
//
// Invariants: the result holds exactly the input entries (nothing dropped,
// nothing added); entries that no rule touches keep their relative order; a
// demoted entry keeps its place among the entries after the limit, so a later
// result takes its slot above the limit. Pure: no I/O, no mutation of input.

export const SAME_LINES_GAP = 0;
// 3, not 2: a results doc often needs its third chunk to state the number asked for
// (measured: a cap of 2 traded one right answer for another on a 35-question set).
export const DEFAULT_PER_SOURCE = 3;

const LINE_REF = /^(.+):(\d+)(?:-(\d+))?$/;

// { path, start, end } from `path:12` or `path:12-20`, else null.
export function parseLineRef(ref) {
  const match = LINE_REF.exec(String(ref ?? ''));
  if (!match) return null;
  const start = Number(match[2]);
  const end = match[3] === undefined ? start : Number(match[3]);
  return end < start ? null : { path: match[1], start, end };
}

// The cited passage of a record: an archive chunk's `ref`, else the first
// evidence entry whose ref carries lines.
function citationOf(record) {
  const own = parseLineRef(record?.ref);
  if (own) return own;
  for (const item of Array.isArray(record?.evidence) ? record.evidence : []) {
    const parsed = parseLineRef(item?.ref);
    if (parsed) return parsed;
  }
  return null;
}

// The file a record stands on: an archive chunk's `doc`, else the first
// evidence path (line suffix removed). Empty when it has none.
function sourceOf(record) {
  if (typeof record?.doc === 'string' && record.doc !== '') return record.doc;
  const first = (Array.isArray(record?.evidence) ? record.evidence : []).find((item) => typeof item?.ref === 'string' && item.ref !== '');
  if (!first) return '';
  return parseLineRef(first.ref)?.path ?? first.ref;
}

const closeOrOverlapping = (left, right) => left.start <= right.end + SAME_LINES_GAP && right.start <= left.end + SAME_LINES_GAP;

function ordinal(number) {
  const tens = number % 100;
  if (tens >= 11 && tens <= 13) return `${number}th`;
  return `${number}${{ 1: 'st', 2: 'nd', 3: 'rd' }[number % 10] ?? 'th'}`;
}

// The new order plus the reason for each demotion, `demoted`: [{ entry,
// reason }] in input order. Options: `limit` (positions the rules protect),
// `perSource`, `sameLines` (false turns that rule off), `recordOf` (the record
// inside an entry; default: the entry is the record).
export function diversifyWithReasons(ranked, { limit, perSource = DEFAULT_PER_SOURCE, sameLines = true, recordOf = (entry) => entry } = {}) {
  const entries = Array.isArray(ranked) ? ranked : [];
  const room = Math.max(0, Number.isInteger(limit) ? limit : entries.length);
  const kept = [];
  const keptCitations = [];
  const perFile = new Map();
  // Entries seen per source, kept or not, so the reason names the true rank.
  const seen = new Map();
  const rest = [];
  const demoted = [];

  for (const entry of entries) {
    if (kept.length >= room) {
      rest.push(entry);
      continue;
    }
    const record = recordOf(entry);
    const citation = citationOf(record);
    const source = sourceOf(record);
    const twin = sameLines && citation
      ? keptCitations.find((item) => item.citation.path === citation.path && closeOrOverlapping(item.citation, citation))
      : undefined;
    const count = source === '' ? 0 : perFile.get(source) ?? 0;
    const rankInSource = source === '' ? 0 : (seen.get(source) ?? 0) + 1;
    if (source !== '') seen.set(source, rankInSource);
    let reason = null;
    if (twin) reason = `same lines as ${recordOf(twin.entry)?.id}`;
    else if (count >= perSource) reason = `${ordinal(rankInSource)} from ${source}`;
    if (reason) {
      rest.push(entry);
      demoted.push({ entry, reason });
      continue;
    }
    kept.push(entry);
    if (citation) keptCitations.push({ entry, citation });
    if (source !== '') perFile.set(source, count + 1);
  }
  return { order: [...kept, ...rest], demoted };
}

export function diversify(ranked, options = {}) {
  return diversifyWithReasons(ranked, options).order;
}
